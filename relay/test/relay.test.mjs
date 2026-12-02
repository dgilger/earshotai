// Tests the Worker with a fake Cloudflare API, a fake Stripe and an in-memory D1 (node:sqlite).
// Run: npm test   (Node 22+)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { normalizeCode, nameProblem } from "../src/index.js";
import { verifyWebhook } from "../src/stripe.js";

// ---- D1 stand-in
function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => stmt(sql), raw: db };
}

// ---- fake Cloudflare + Stripe
let cf;
function fakeFetch() {
  cf = { tunnels: new Map(), dns: new Map(), n: 0, fail: false, sessions: new Map() };
  globalThis.fetch = async (url, opt = {}) => {
    const u = new URL(url);
    const m = opt.method || "GET";
    const ok = (result) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
    if (u.host === "api.stripe.com") {
      const s = cf.sessions.get(u.pathname.split("/").pop());
      return s ? new Response(JSON.stringify(s)) : new Response("{}", { status: 404 });
    }
    if (cf.fail) return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "boom" }] }), { status: 500 });
    let r;
    if ((r = u.pathname.match(/\/cfd_tunnel$/)) && m === "POST") {
      const id = `t${++cf.n}`;
      cf.tunnels.set(id, { name: JSON.parse(opt.body).name });
      return ok({ id, token: `eyJtok${id}` });
    }
    if ((r = u.pathname.match(/\/cfd_tunnel\/(\w+)\/configurations$/))) {
      cf.tunnels.get(r[1]).config = JSON.parse(opt.body).config;
      return ok({});
    }
    if ((r = u.pathname.match(/\/cfd_tunnel\/(\w+)\/connections$/))) return ok({});
    if ((r = u.pathname.match(/\/cfd_tunnel\/(\w+)$/)) && m === "DELETE") { cf.tunnels.delete(r[1]); return ok({}); }
    if (u.pathname.endsWith("/dns_records") && m === "GET") {
      return ok([...cf.dns.entries()].filter(([, v]) => v.name === u.searchParams.get("name")).map(([id, v]) => ({ id, ...v })));
    }
    if (u.pathname.endsWith("/dns_records") && m === "POST") {
      const id = `d${++cf.n}`; cf.dns.set(id, JSON.parse(opt.body)); return ok({ id });
    }
    if ((r = u.pathname.match(/\/dns_records\/(\w+)$/))) {
      if (m === "PUT") { cf.dns.set(r[1], JSON.parse(opt.body)); return ok({ id: r[1] }); }
      if (m === "DELETE") { cf.dns.delete(r[1]); return ok({ id: r[1] }); }
    }
    throw new Error(`unexpected ${m} ${url}`);
  };
}

let env;
beforeEach(() => {
  fakeFetch();
  env = { DB: d1(), DOMAIN: "earshot.test", MAX_TUNNELS: "3", CF_API_TOKEN: "x", CF_ACCOUNT_ID: "a", CF_ZONE_ID: "z",
          ADMIN_TOKEN: "admin-token-admin-token-123", STRIPE_SECRET_KEY: "sk", STRIPE_WEBHOOK_SECRET: "whsec_x",
          STRIPE_PAYMENT_LINK: "https://buy.stripe.com/x", PRICE_TEXT: "$6 a month" };
});

const call = async (method, path, { body, token, headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await worker.fetch(new Request(`https://anywhere.earshot.test${path}`, {
    method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env);
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
};
const adminCode = async () => (await call("POST", "/admin/codes", { token: env.ADMIN_TOKEN, body: { note: "t" } })).data.code;

test("codes and names", () => {
  assert.equal(normalizeCode("abcd efgh jkmn pqrs"), "ABCD-EFGH-JKMN-PQRS");
  assert.equal(normalizeCode("ABCD-EFGH-JKMN-PQR"), "");
  assert.equal(normalizeCode("ABCD-EFGH-JKMN-PQR0"), "");   // 0 is never in a code
  assert.equal(nameProblem("dillon"), "");
  assert.match(nameProblem("ab"), /at least 3/);
  assert.match(nameProblem("www"), /reserved/);
  assert.match(nameProblem("a_b_c"), /only a to z/);
  assert.match(nameProblem("-abc"), /dash/);
});

test("admin needs the token", async () => {
  assert.equal((await call("POST", "/admin/codes", { token: "wrong" })).status, 401);
  assert.equal((await call("POST", "/admin/codes")).status, 401);
  assert.match(await adminCode(), /^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
});

test("claim makes a tunnel, DNS and a secret; me and release work", async () => {
  const code = await adminCode();
  const r = await call("POST", "/v1/claim", { body: { code: code.toLowerCase(), name: "Dillon", port: 8000 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, "https://dillon.earshot.test");
  assert.match(r.data.tunnel_token, /^eyJ/);
  const [tid, t] = [...cf.tunnels.entries()][0];
  assert.deepEqual(t.config.ingress[0], { hostname: "dillon.earshot.test", service: "http://localhost:8000", originRequest: {} });
  assert.equal([...cf.dns.values()][0].content, `${tid}.cfargotunnel.com`);
  assert.equal([...cf.dns.values()][0].proxied, true);

  assert.equal((await call("GET", "/v1/check-name?name=dillon")).data.ok, false);
  assert.equal((await call("GET", "/v1/check-name?name=other")).data.ok, true);

  const me = await call("GET", "/v1/me", { token: r.data.server_secret });
  assert.deepEqual([me.data.active, me.data.url], [true, "https://dillon.earshot.test"]);
  assert.equal((await call("GET", "/v1/me", { token: "nope" })).data.active, false);

  await call("POST", "/v1/release", { token: r.data.server_secret });
  assert.equal(cf.tunnels.size, 0);
  assert.equal(cf.dns.size, 0);
  // the code can be used again after release
  assert.equal((await call("POST", "/v1/claim", { body: { code, name: "dillon" } })).status, 200);
});

test("claiming again replaces the old tunnel; names are protected", async () => {
  const a = await adminCode(), b = await adminCode();
  const first = await call("POST", "/v1/claim", { body: { code: a, name: "alpha" } });
  const again = await call("POST", "/v1/claim", { body: { code: a, name: "alpha2" } });
  assert.equal(again.status, 200);
  assert.equal(cf.tunnels.size, 1);
  assert.equal(cf.dns.size, 1);
  assert.equal((await call("GET", "/v1/me", { token: first.data.server_secret })).data.active, false);
  assert.equal((await call("POST", "/v1/claim", { body: { code: b, name: "alpha2" } })).status, 409);
  assert.equal((await call("POST", "/v1/claim", { body: { code: "AAAA-BBBB-CCCC-DDDD", name: "x123" } })).status, 403);
});

test("tunnel limit and Cloudflare errors", async () => {
  for (const n of ["one", "two", "three"]) {
    assert.equal((await call("POST", "/v1/claim", { body: { code: await adminCode(), name: n } })).status, 200);
  }
  const full = await call("POST", "/v1/claim", { body: { code: await adminCode(), name: "four" } });
  assert.equal(full.status, 503);
  env.MAX_TUNNELS = "10";
  cf.fail = true;
  const bad = await call("POST", "/v1/claim", { body: { code: await adminCode(), name: "five" } });
  assert.equal(bad.status, 502);
  assert.match(bad.data.error, /Try again/);
});

test("disable turns off the code and deletes the tunnel", async () => {
  const code = await adminCode();
  const r = await call("POST", "/v1/claim", { body: { code, name: "gone" } });
  await call("POST", `/admin/codes/${code}/disable`, { token: env.ADMIN_TOKEN });
  assert.equal(cf.tunnels.size, 0);
  assert.equal((await call("GET", "/v1/me", { token: r.data.server_secret })).data.active, false);
  assert.match((await call("POST", "/v1/claim", { body: { code, name: "gone" } })).data.error, /ended/);
});

async function sign(body, secret = env.STRIPE_WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000)) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${t}.${body}`))).toString("hex");
  return `t=${t},v1=${sig}`;
}

test("Stripe: thanks page shows one code per payment; webhook ends access", async () => {
  cf.sessions.set("cs_test_1", { id: "cs_test_1", status: "complete", payment_status: "paid", subscription: "sub_1" });
  cf.sessions.set("cs_test_2", { id: "cs_test_2", status: "open", payment_status: "unpaid" });
  const p1 = await call("GET", "/thanks?session_id=cs_test_1");
  const code = p1.data.match(/[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/)[0];
  assert.match((await call("GET", "/thanks?session_id=cs_test_1")).data, new RegExp(code));   // same code on reload
  assert.equal((await call("GET", "/thanks?session_id=cs_test_2")).status, 404);
  assert.equal((await call("GET", "/thanks?session_id=../../x")).status, 404);

  const r = await call("POST", "/v1/claim", { body: { code, name: "payer" } });
  assert.equal(r.status, 200);

  const body = JSON.stringify({ type: "customer.subscription.deleted", data: { object: { id: "sub_1", status: "canceled" } } });
  assert.equal((await call("POST", "/stripe/webhook", { body, headers: { "Stripe-Signature": await sign(body, "whsec_wrong") } })).status, 400);
  assert.equal((await call("POST", "/stripe/webhook", { body, headers: { "Stripe-Signature": await sign(body) } })).status, 200);
  assert.equal(cf.tunnels.size, 0);
  assert.equal((await call("GET", "/v1/me", { token: r.data.server_secret })).data.active, false);

  // paying again (subscription active again) lets the same code connect again
  const up = JSON.stringify({ type: "customer.subscription.updated", data: { object: { id: "sub_1", status: "active" } } });
  await call("POST", "/stripe/webhook", { body: up, headers: { "Stripe-Signature": await sign(up) } });
  assert.equal((await call("POST", "/v1/claim", { body: { code, name: "payer" } })).status, 200);
});

test("webhook signature: old timestamps are refused", async () => {
  const body = "{}";
  assert.equal(await verifyWebhook("whsec_x", await sign(body, "whsec_x", 1000), body, 5000), null);
  assert.deepEqual(await verifyWebhook("whsec_x", await sign(body, "whsec_x", 1000), body, 1100), {});
});

test("pages", async () => {
  const l = await call("GET", "/");
  assert.match(l.data, /Get a code/);
  assert.match(l.headers.get("content-security-policy"), /default-src 'none'/);
  const b = await call("GET", "/buy");
  assert.equal(b.status, 302);
});
