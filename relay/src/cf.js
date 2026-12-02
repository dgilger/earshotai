// Cloudflare API calls: one remotely-managed tunnel + one DNS record per user's server.
// Docs: https://developers.cloudflare.com/tunnel/get-started/ (API tab)

const API = "https://api.cloudflare.com/client/v4";

export class CfError extends Error {}

async function call(env, method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {};
  try { j = await r.json(); } catch { /* empty body */ }
  if (!r.ok || j.success === false) {
    const msg = (j.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${r.status}`;
    throw new CfError(`Cloudflare ${method} ${path.split("?")[0]}: ${msg}`);
  }
  return j.result;
}

const acct = (env) => `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel`;
const zone = (env) => `/zones/${env.CF_ZONE_ID}/dns_records`;

/** Makes a tunnel that sends https://<host> to http://localhost:<port> on the user's server. */
export async function createTunnel(env, name, host, port) {
  const t = await call(env, "POST", acct(env), { name, config_src: "cloudflare" });
  try {
    await call(env, "PUT", `${acct(env)}/${t.id}/configurations`, {
      config: { ingress: [{ hostname: host, service: `http://localhost:${port}`, originRequest: {} },
                          { service: "http_status:404" }] },
    });
    const token = t.token || await call(env, "GET", `${acct(env)}/${t.id}/token`);
    const dnsId = await pointDns(env, host, t.id);
    return { tunnelId: t.id, token, dnsId };
  } catch (e) {
    await deleteTunnel(env, t.id).catch(() => {});
    throw e;
  }
}

/** CNAME <host> -> <tunnel>.cfargotunnel.com (replaces a record left from an older tunnel). */
async function pointDns(env, host, tunnelId) {
  const rec = { type: "CNAME", name: host, content: `${tunnelId}.cfargotunnel.com`, proxied: true, ttl: 1,
                comment: "Earshot Anywhere" };
  const old = await call(env, "GET", `${zone(env)}?type=CNAME&name=${encodeURIComponent(host)}`);
  if (old && old.length) return (await call(env, "PUT", `${zone(env)}/${old[0].id}`, rec)).id;
  return (await call(env, "POST", zone(env), rec)).id;
}

export async function deleteTunnel(env, tunnelId) {
  // Drop live connections first, then the tunnel. A tunnel that is already gone is fine.
  await call(env, "DELETE", `${acct(env)}/${tunnelId}/connections`).catch(() => {});
  try {
    await call(env, "DELETE", `${acct(env)}/${tunnelId}`);
  } catch (e) {
    if (!/not found|1003|does not exist/i.test(e.message)) throw e;
  }
}

export async function deleteDns(env, dnsId) {
  if (!dnsId) return;
  try {
    await call(env, "DELETE", `${zone(env)}/${dnsId}`);
  } catch (e) {
    if (!/not found|81044|record does not exist/i.test(e.message)) throw e;
  }
}
