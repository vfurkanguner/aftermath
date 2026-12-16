-- Push through the Worker (AFT-552): each iPhone's APNs device token, under the account that
-- registered it, with the host ids it is paired to. The Worker holds the one APNs key and signs
-- sends for Macs of that account (or for a paired host owned by the sending account).
-- `token_hash` is the SHA-256 (hex) of the token: the key every lookup uses. One row per (token,
-- account): an account that registers a token it learned never evicts the phone's own account.
-- Times are Unix seconds.
CREATE TABLE push_devices (
  token_hash TEXT NOT NULL,
  token TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  host_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- Proof that this account's phone holds the token: the Worker pushes a one-time code (silent) to
  -- the token, and the row counts only once the same account posts the code back. Until then no
  -- Mac can push through it. Only the code's SHA-256 is kept.
  verified_at INTEGER,
  challenge_hash TEXT,
  challenge_sent_at INTEGER,
  PRIMARY KEY (token_hash, account_id)
);
CREATE INDEX push_devices_account ON push_devices(account_id);
CREATE INDEX push_devices_updated ON push_devices(updated_at);
