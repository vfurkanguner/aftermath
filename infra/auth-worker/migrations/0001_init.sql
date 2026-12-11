-- Aftermath auth Worker (spec 2026-12-11, "The Worker"). Everything it stores; nothing else.
-- Times are Unix seconds.

-- An Aftermath account: `id` is the `sub` of every token (random, never a provider id).
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- A provider identity (google, apple, email) maps to exactly one account. A new identity joins an
-- existing account only when both carry the same verified email.
CREATE TABLE identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_verified_email ON identities(email) WHERE email_verified = 1;

-- Refresh tokens: only the SHA-256 of the token. A family starts at an authorization code (its
-- id is the code's jti, so a code can start one family only: one use) or a native Apple sign-in,
-- and each rotation adds the next generation. Reusing a used token revokes the whole family.
CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  client_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  revoked_at INTEGER,
  UNIQUE (family_id, generation)
);
CREATE INDEX refresh_tokens_family ON refresh_tokens(family_id);
CREATE INDEX refresh_tokens_expiry ON refresh_tokens(expires_at);

-- Email magic links: only the SHA-256 of the link's token; 10 minutes, one use. The row keeps the
-- pending authorization request it finishes, and counts toward the per-address limit until it ends.
CREATE TABLE email_links (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  request_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX email_links_email ON email_links(email, created_at);

-- The account directory: one row per Mac, written only by its own account.
CREATE TABLE macs (
  host_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  noise_pub TEXT NOT NULL,
  routes_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX macs_account ON macs(account_id, updated_at);
