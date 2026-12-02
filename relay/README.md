# Earshot Anywhere relay

Paid "anywhere access" for self-hosted Earshot servers. A user pastes an access code in their
Earshot portal. This Cloudflare Worker then makes a Cloudflare Tunnel on **your** Cloudflare account
and gives their server the address `https://<name>.<your-domain>`. The user needs no Cloudflare
account, no domain and no router changes.

```
user's phone ──https──► Cloudflare (your account) ──tunnel──► user's Earshot server (cloudflared)
                                  ▲
user's server ──"code + name"──► this Worker: makes the tunnel + DNS name, returns the tunnel token
```

The Worker only makes and deletes tunnels. Audio and transcripts never pass through it.

## What it does

| | |
|---|---|
| `GET /` | Short page: what it is, the price, **Get a code**. |
| `GET /buy` | Goes to your Stripe Payment Link. |
| `GET /thanks?session_id=…` | After payment: checks the payment with Stripe and shows the access code. |
| `POST /stripe/webhook` | Subscription ended → code off, tunnel and DNS name deleted. Paid again → code works again. |
| `POST /v1/claim` | The user's server: code + name → tunnel token. Again with the same code (new computer, new name) replaces the old tunnel. |
| `GET /v1/me` | The user's server asks every 6 hours: still paid? If not, it stops the tunnel by itself. |
| `POST /v1/release` | The user turned it off. The code can be used again. |
| `POST /admin/codes` | You make a code by hand (friends, testing). |
| `POST /admin/codes/<code>/disable` | You turn a code off. Its tunnel is deleted at once. |
| `GET /admin/servers` | All connected servers and the tunnel count. |

## Set it up (about 30 minutes, once)

You need: a Cloudflare account with your domain on it, Node.js 20+ on your computer, and a Stripe account.

1. **Log in.** In this folder: `npx wrangler login`.
2. **Database.** `npx wrangler d1 create earshot-anywhere`. Copy the `database_id` it shows into
   `wrangler.toml`. Then: `npx wrangler d1 execute earshot-anywhere --remote --file schema.sql`.
3. **IDs.** In the Cloudflare dashboard, open your domain. On the right of the Overview page are the
   **Account ID** and the **Zone ID**. Put them in `wrangler.toml` (`CF_ACCOUNT_ID`, `CF_ZONE_ID`) and set `DOMAIN`.
4. **API token.** Dashboard → My Profile → API Tokens → Create Token → Custom token:
   - Account → Cloudflare Tunnel → Edit
   - Zone → DNS → Edit (Zone Resources: only your domain)

   Then `npx wrangler secret put CF_API_TOKEN` and paste it.
5. **Admin token.** `openssl rand -base64 32 | npx wrangler secret put ADMIN_TOKEN`. Keep a copy in your password manager.
6. **Address of the Worker.** In `wrangler.toml`, turn on the `routes` line with `anywhere.<your-domain>`.
7. **Deploy.** `npx wrangler deploy`. Open `https://anywhere.<your-domain>`: the page shows.
8. **Test without Stripe.** Make a code by hand:
   ```
   curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" https://anywhere.<your-domain>/admin/codes -d '{"note":"test"}'
   ```
   Paste it in an Earshot portal → Connect → Anywhere access.
9. **Stripe.**
   1. Products → Add product "Earshot Anywhere", recurring monthly price.
   2. Payment Links → New → that product. Under **After payment**: "Don't show confirmation page", redirect to
      `https://anywhere.<your-domain>/thanks?session_id={CHECKOUT_SESSION_ID}`.
      Put the link in `wrangler.toml` as `STRIPE_PAYMENT_LINK` and set `PRICE_TEXT`.
   3. Developers → API keys → Create restricted key with **Checkout Sessions: Read**.
      `npx wrangler secret put STRIPE_SECRET_KEY`.
   4. Developers → Webhooks → Add endpoint `https://anywhere.<your-domain>/stripe/webhook`,
      events `customer.subscription.updated` and `customer.subscription.deleted`.
      `npx wrangler secret put STRIPE_WEBHOOK_SECRET` with its `whsec_…` value.
   5. Settings → Billing → Customer portal: turn it on, so users can cancel by themselves.
   6. `npx wrangler deploy` again.
10. **Point the servers at it.** If your domain is not `earshot.app`, change the default `EARSHOT_RELAY`
    at the top of `server/earshot/anywhere.py` to `https://anywhere.<your-domain>`.

## Tests

`npm test` (Node 22+). Uses a fake Cloudflare API, a fake Stripe and an in-memory database.

## Costs and limits

- **Tunnels.** Each Cloudflare account has 1,000 tunnels free. After that, Cloudflare's
  "Tunnels for Platforms" costs **$4.50 per tunnel per month** (dashboard → Networking → Tunnels →
  Buy more tunnels). So set the price above $4.50 a month, or accept a loss after 1,000 users.
  `MAX_TUNNELS` (default 950) stops new sign-ups before the free limit; raise it after you buy more.
- **Worker and D1.** The free plan is enough: the Worker runs only when a server connects or checks in.
- **https certificates.** Free: Cloudflare's Universal SSL covers `*.your-domain`. Names are one level
  deep (`name.your-domain`) on purpose, because the free certificate does not cover deeper names.
- **Stripe.** About 2.9% + 30¢ per payment (US cards). You must handle sales tax yourself, or turn on Stripe Tax.

## Privacy and rules

- Cloudflare decrypts https at its edge, so Cloudflare (and in theory the owner of the account, you)
  could see the audio and transcripts that pass through. Say so on the sales page, or add end-to-end
  encryption between the app and the server (planned; see the pull request).
- Read Cloudflare's Self-Serve Subscription Agreement and Service-Specific Terms before you sell.
  Cloudflare sells "Tunnels for Platforms" for exactly this use (one tunnel per end customer).
  Earshot sends short speech chunks and text, not video streams.
- You decide who may use your domain. `/admin/codes/<code>/disable` stops a user at once.
