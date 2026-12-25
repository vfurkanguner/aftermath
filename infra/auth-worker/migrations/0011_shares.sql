-- Artifacts an account shares by link. The files are one R2 object (`object_key`), one after the
-- other; `files_json` says where each starts. Replacing a share writes a new object and moves the key.
CREATE TABLE shares (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  screens_json TEXT NOT NULL,
  files_json TEXT NOT NULL,
  object_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX shares_account ON shares(account_id);
