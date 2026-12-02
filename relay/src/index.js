// Earshot Anywhere relay (Cloudflare Worker).
//
// A user's own Earshot server asks this Worker for an address. The Worker makes a Cloudflare
// Tunnel on Dillon's account, points https://<name>.<DOMAIN> at it and gives the server the
// tunnel token. The server runs cloudflared with that token. No audio or transcript ever goes
// through this Worker: it only makes and deletes tunnels.
//
// Server API (JSON):
//   GET  /v1/check-name?name=x       is the name free and allowed?
//   POST /v1/claim {code,name,port}  -> {url, name, tunnel_token, server_secret}
//   GET  /v1/me        (Bearer server_secret) -> {active, url, name}
//   POST /v1/release   (Bearer server_secret) -> deletes the tunnel; the code can be used again
// People:
//   GET  /             what it is, price, "Get a code"
//   GET  /buy          -> Stripe Payment Link
//   GET  /thanks?session_id=cs_...   shows the access code after payment
//   POST /stripe/webhook             subscription ended -> tunnel deleted
// Dillon (Bearer ADMIN_TOKEN):
//   POST /admin/codes {note}         make a code by hand (friends, testing, no payment)
//   POST /admin/codes/<code>/disable turn a code off and delete its tunnel
//   GET  /admin/servers              all connected servers and the tunnel count

import { createTunnel, deleteDns, deleteTunnel, CfError } from "./cf.js";
import { getCheckoutSession, sessionPaid, subscriptionActive, verifyWebhook } from "./stripe.js";

const RESERVED = new Set(("www api app admin anywhere relay mail email smtp imap pop ftp ssh vpn dns ns ns1 ns2 " +
  "status help support docs blog shop store pay billing account login auth oauth static cdn assets dev test " +
  "staging demo earshot portal mcp server servers root abuse security postmaster hostmaster webmaster").split(" "));

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";   // no 0/O, 1/I/L

// ---------------------------------------------------------------- helpers

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const fail = (status, error) => json({ ok: false, error }, status);
const now = () => Date.now();

function randomCode() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (let i = 0; i < 16; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s.match(/.{4}/g).join("-");     // 16 chars from 31 = 79 bits
}

/** What the user typed -> XXXX-XXXX-XXXX-XXXX (spaces, dashes and case forgiven). "" if it can't be a code. */
export function normalizeCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length !== 16 || [...s].some((ch) => !CODE_ALPHABET.includes(ch))) return "";
  return s.match(/.{4}/g).join("-");
}

function sameString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function randomSecret() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Returns "" when the name is fine, else the reason in plain words. */
export function nameProblem(name) {
  if (!name) return "Type a name.";
  if (name.length < 3) return "The name must have at least 3 letters or numbers.";
  if (name.length > 30) return "The name can have at most 30 letters or numbers.";
  if (!/^[a-z0-9-]+$/.test(name)) return "Use only a to z, 0 to 9 and dashes.";
  if (name.startsWith("-") || name.endsWith("-") || name.includes("--")) return "A dash cannot be first, last or double.";
  if (RESERVED.has(name)) return "That name is reserved. Try another one.";
  return "";
}

const cleanName = (n) => String(n || "").trim().toLowerCase();
const hostFor = (env, name) => `${name}.${env.DOMAIN}`;

function bearer(req) {
  const h = req.headers.get("Authorization") || "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

async function serverFromSecret(env, req) {
  const s = bearer(req);
  if (!s) return null;
  return env.DB.prepare("SELECT s.*, c.active FROM servers s JOIN codes c ON c.code = s.code WHERE s.secret_hash = ?")
    .bind(await sha256(s)).first();
}

async function teardown(env, server) {
  await deleteTunnel(env, server.tunnel_id);
  await deleteDns(env, server.dns_id);
  await env.DB.prepare("DELETE FROM servers WHERE name = ?").bind(server.name).run();
}

async function newCode(env, source, extra = {}) {
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    const r = await env.DB.prepare(
      "INSERT OR IGNORE INTO codes (code, created, source, stripe_session, stripe_sub, note) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(code, now(), source, extra.session || null, extra.sub || null, extra.note || "").run();
    if (r.meta.changes) return code;
  }
  throw new Error("Could not make a unique code");
}

// ---------------------------------------------------------------- server API

async function checkName(env, url) {
  const name = cleanName(url.searchParams.get("name"));
  const problem = nameProblem(name);
  if (problem) return json({ ok: false, error: problem });
  const taken = await env.DB.prepare("SELECT 1 FROM servers WHERE name = ?").bind(name).first();
  return json(taken ? { ok: false, error: "That name is taken. Try another one." } : { ok: true, url: `https://${hostFor(env, name)}` });
}

async function claim(env, req) {
  let body;
  try { body = await req.json(); } catch { return fail(400, "Bad request."); }
  const code = normalizeCode(body.code);
  const name = cleanName(body.name);
  const port = Number(body.port) || 8000;
  if (!code) return fail(400, "That code is not complete. It has 16 letters and numbers, like ABCD-EFGH-JKMN-PQRS.");
  const problem = nameProblem(name);
  if (problem) return fail(400, problem);
  if (port < 1 || port > 65535) return fail(400, "Bad port.");

  const c = await env.DB.prepare("SELECT * FROM codes WHERE code = ?").bind(code).first();
  if (!c) return fail(403, "That code is not right. Check it and try again.");
  if (!c.active) return fail(403, "The subscription for this code has ended.");

  const owner = await env.DB.prepare("SELECT code FROM servers WHERE name = ?").bind(name).first();
  if (owner && owner.code !== code) return fail(409, "That name is taken. Try another one.");
  const old = await env.DB.prepare("SELECT * FROM servers WHERE code = ?").bind(code).first();
  if (!old) {
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM servers").first();
    if (n >= Number(env.MAX_TUNNELS || 950)) {
      return fail(503, "Earshot Anywhere is full right now. Your code still works: try again in a day or two.");
    }
  }

  // A code connects one server. Connecting again (new computer, reinstall, new name) replaces the old tunnel,
  // so the old computer stops being reachable at once.
  if (old) await teardown(env, old);

  const host = hostFor(env, name);
  let t;
  try {
    t = await createTunnel(env, `earshot-${name}-${now().toString(36)}`, host, port);
  } catch (e) {
    console.error(e.message);
    return fail(502, "Could not make the address just now. Try again in a minute.");
  }
  const secret = randomSecret();
  await env.DB.prepare(
    "INSERT INTO servers (name, code, secret_hash, tunnel_id, dns_id, created, seen) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(name, code, await sha256(secret), t.tunnelId, t.dnsId, now(), now()).run();
  return json({ ok: true, url: `https://${host}`, name, tunnel_token: t.token, server_secret: secret });
}

async function me(env, req) {
  const s = await serverFromSecret(env, req);
  if (!s) return json({ ok: true, active: false, reason: "gone" });
  await env.DB.prepare("UPDATE servers SET seen = ? WHERE name = ?").bind(now(), s.name).run();
  return json({ ok: true, active: !!s.active, reason: s.active ? "" : "ended", name: s.name, url: `https://${hostFor(env, s.name)}` });
}

async function release(env, req) {
  const s = await serverFromSecret(env, req);
  if (!s) return json({ ok: true });
  await teardown(env, s);
  return json({ ok: true });
}

// ---------------------------------------------------------------- payments

async function thanks(env, url) {
  if (!env.STRIPE_SECRET_KEY) return page(env, "Not ready", "<p>Payments are not set up yet.</p>", 503);
  const sid = url.searchParams.get("session_id") || "";
  const s = await getCheckoutSession(env, sid);
  if (!sessionPaid(s)) {
    return page(env, "Payment not found", `<p>We could not find a finished payment for this page.</p>
      <p class="muted">If you paid, open the link in your Stripe receipt email again, or write to us.</p>`, 404);
  }
  let row = await env.DB.prepare("SELECT code FROM codes WHERE stripe_session = ?").bind(s.id).first();
  const code = row ? row.code : await newCode(env, "stripe", { session: s.id, sub: s.subscription || null });
  return page(env, "Your access code", `
    <p>Thank you. This is your Earshot Anywhere code:</p>
    <div class="code" id="code">${code}</div>
    <p class="muted small">Keep it. It works for as long as your subscription runs. Bookmark this page to see it again.</p>
    <h2>Turn it on</h2>
    <ol>
      <li>Open your Earshot portal (on your home Wi-Fi).</li>
      <li>Go to <b>Connect</b> → <b>Anywhere access</b>.</li>
      <li>Paste the code, pick a name, and click <b>Turn on</b>.</li>
      <li>Scan the new QR code with your phone. Done.</li>
    </ol>
    <p class="muted small">No portal? On the server, run <code>sudo earshot anywhere</code>.</p>`);
}

async function webhook(env, req) {
  const body = await req.text();
  const ev = await verifyWebhook(env.STRIPE_WEBHOOK_SECRET, req.headers.get("Stripe-Signature"), body);
  if (!ev) return fail(400, "bad signature");
  if (ev.type === "customer.subscription.deleted" || ev.type === "customer.subscription.updated") {
    const sub = ev.data.object;
    const on = ev.type === "customer.subscription.updated" && subscriptionActive(sub.status);
    await setSubscription(env, sub.id, on);
  }
  return json({ ok: true });
}

async function setSubscription(env, subId, on) {
  const { results } = await env.DB.prepare("SELECT code FROM codes WHERE stripe_sub = ?").bind(subId).all();
  for (const { code } of results) {
    await env.DB.prepare("UPDATE codes SET active = ? WHERE code = ?").bind(on ? 1 : 0, code).run();
    if (!on) {
      const s = await env.DB.prepare("SELECT * FROM servers WHERE code = ?").bind(code).first();
      if (s) await teardown(env, s);
    }
  }
}

// ---------------------------------------------------------------- admin

async function admin(env, req, url) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 24 || !sameString(bearer(req), env.ADMIN_TOKEN)) return fail(401, "no");
  const p = url.pathname;
  if (req.method === "POST" && p === "/admin/codes") {
    const body = await req.json().catch(() => ({}));
    return json({ ok: true, code: await newCode(env, "admin", { note: String(body.note || "").slice(0, 200) }) });
  }
  const m = p.match(/^\/admin\/codes\/([A-Za-z0-9-]+)\/disable$/);
  if (req.method === "POST" && m) {
    const code = normalizeCode(m[1]);
    await env.DB.prepare("UPDATE codes SET active = 0 WHERE code = ?").bind(code).run();
    const s = await env.DB.prepare("SELECT * FROM servers WHERE code = ?").bind(code).first();
    if (s) await teardown(env, s);
    return json({ ok: true });
  }
  if (req.method === "GET" && p === "/admin/servers") {
    const { results } = await env.DB.prepare(
      "SELECT s.name, s.code, s.created, s.seen, c.source, c.note, c.active FROM servers s JOIN codes c ON c.code = s.code ORDER BY s.created DESC").all();
    return json({ ok: true, tunnels: results.length, max: Number(env.MAX_TUNNELS || 950), servers: results });
  }
  return fail(404, "not found");
}

// ---------------------------------------------------------------- pages

const CSS = `:root{--bg:#000;--text:#ededed;--muted:#7a7f8a;--line:#1f2229;--accent:#6ee7b7}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text)}
body{font:14px/1.7 "Space Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;-webkit-font-smoothing:antialiased}
main{max-width:560px;margin:0 auto;padding:64px 16px 80px}a{color:var(--accent)}
.brand{font-weight:700;font-size:22px;letter-spacing:.02em}.cap{color:var(--muted);font-size:11px;margin-bottom:40px}
h1{font-size:20px;margin:0 0 16px}h2{font-size:14px;margin:32px 0 8px}.muted{color:var(--muted)}.small{font-size:12px}
ol,ul{padding-left:20px}li{margin:4px 0}code{border:1px solid var(--line);padding:1px 6px;border-radius:4px}
.code{font-size:22px;letter-spacing:.08em;border:1px solid var(--line);border-radius:6px;padding:16px;text-align:center;margin:16px 0;user-select:all}
.btn{display:inline-block;border:1px solid var(--accent);color:var(--bg);background:var(--accent);padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:700}
.row{display:grid;grid-template-columns:120px 1fr;gap:8px;border-top:1px solid var(--line);padding:10px 0}.row:last-child{border-bottom:1px solid var(--line)}`;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function page(env, title, body, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Earshot Anywhere</title>
<style>${CSS}</style></head><body><main><div class="brand">Earshot</div><div class="cap">Anywhere access</div>
<h1>${esc(title)}</h1>${body}</main></body></html>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
               "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" },
  });
}

function landing(env) {
  const buy = env.STRIPE_PAYMENT_LINK
    ? `<p><a class="btn" href="/buy">Get a code · ${esc(env.PRICE_TEXT || "")}</a></p>`
    : `<p class="muted">Not for sale yet.</p>`;
  return page(env, "Your Earshot server, from anywhere", `
    <p>At home, the Earshot app sends recordings to your server over Wi-Fi. With Anywhere access it can
    reach your server from any place: mobile data, work, travel.</p>
    <div class="row"><span class="muted">Address</span><span>https://<i>your-name</i>.${esc(env.DOMAIN)}</span></div>
    <div class="row"><span class="muted">Setup</span><span>Paste a code in your portal. No account, no router changes, no VPN.</span></div>
    <div class="row"><span class="muted">Your data</span><span>Stays on your server. We only make the address. Traffic is encrypted with https.</span></div>
    <div class="row"><span class="muted">Cancel</span><span>Any time. The address stops; your server keeps working at home.</span></div>
    <p></p>${buy}
    <p class="muted small">Do not want to pay? The free ways (Tailscale Funnel or your own Cloudflare account) still work: <code>sudo earshot remote</code>.</p>`);
}

// ---------------------------------------------------------------- router

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/v1/check-name" && req.method === "GET") return await checkName(env, url);
      if (p === "/v1/claim" && req.method === "POST") return await claim(env, req);
      if (p === "/v1/me" && req.method === "GET") return await me(env, req);
      if (p === "/v1/release" && req.method === "POST") return await release(env, req);
      if (p === "/stripe/webhook" && req.method === "POST") return await webhook(env, req);
      if (p.startsWith("/admin/")) return await admin(env, req, url);
      if (p === "/buy") {
        return env.STRIPE_PAYMENT_LINK ? Response.redirect(env.STRIPE_PAYMENT_LINK, 302) : landing(env);
      }
      if (p === "/thanks") return await thanks(env, url);
      if (p === "/" && req.method === "GET") return landing(env);
      return fail(404, "Not found");
    } catch (e) {
      console.error(e && e.stack || e);
      return fail(e instanceof CfError ? 502 : 500, "Something went wrong. Try again in a minute.");
    }
  },
};
