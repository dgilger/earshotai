-- Earshot Anywhere relay database (Cloudflare D1).
-- npx wrangler d1 execute earshot-anywhere --remote --file schema.sql

-- One access code per subscription (or per code made by hand with /admin/codes).
CREATE TABLE IF NOT EXISTS codes (
  code TEXT PRIMARY KEY,              -- what the user types: XXXX-XXXX-XXXX-XXXX
  created INTEGER NOT NULL,
  source TEXT NOT NULL,               -- stripe | admin
  stripe_session TEXT UNIQUE,         -- Checkout Session that paid for it
  stripe_sub TEXT,                    -- Stripe subscription id; its end deactivates the code
  note TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS codes_sub ON codes(stripe_sub);

-- At most one connected server per code.
CREATE TABLE IF NOT EXISTS servers (
  name TEXT PRIMARY KEY,              -- subdomain: <name>.<DOMAIN>
  code TEXT NOT NULL UNIQUE REFERENCES codes(code),
  secret_hash TEXT NOT NULL,          -- SHA-256 of the secret the user's server keeps
  tunnel_id TEXT NOT NULL,
  dns_id TEXT,
  created INTEGER NOT NULL,
  seen INTEGER
);
