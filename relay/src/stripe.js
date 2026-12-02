// Stripe: a Payment Link sells a subscription; after payment Stripe sends the buyer to
// /thanks?session_id=..., where the Worker checks the session and shows the access code.
// When the subscription ends, Stripe's webhook tells the Worker to turn the code off.

const enc = new TextEncoder();

export async function getCheckoutSession(env, id) {
  if (!/^cs_[A-Za-z0-9_]+$/.test(id || "")) return null;
  const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${id}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!r.ok) return null;
  return r.json();
}

export function sessionPaid(s) {
  return !!s && s.status === "complete" && (s.payment_status === "paid" || s.payment_status === "no_payment_required");
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Checks the Stripe-Signature header. Returns the parsed event, or null if it is not from Stripe. */
export async function verifyWebhook(secret, header, body, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret || !header) return null;
  let t = "";
  const sigs = [];
  for (const p of header.split(",")) {
    const [k, v] = p.split("=", 2);
    if (k === "t") t = v;
    if (k === "v1") sigs.push(v);
  }
  if (!t || !sigs.length || Math.abs(nowSec - Number(t)) > 300) return null;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
  if (!sigs.some((s) => sameString(s, want))) return null;
  try { return JSON.parse(body); } catch { return null; }
}

/** Subscription states that keep access on. Stripe retries failed cards for a while ("past_due") first. */
export function subscriptionActive(status) {
  return ["active", "trialing", "past_due"].includes(status);
}
