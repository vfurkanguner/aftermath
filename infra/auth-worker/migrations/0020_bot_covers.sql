-- Bots that go on in their owner's cloud host while a Mac is off (`cloud/cover.ts`). `bundle` is what
-- the host needs, sealed by the Mac to the host's own key; results come back sealed to the Mac's.
CREATE TABLE bot_covers (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  mac_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  mac_pub TEXT NOT NULL,
  bundle TEXT,
  -- Grows with every bundle.
  version INTEGER NOT NULL DEFAULT 0,
  -- The Mac was there; it is off once this is old, or when it said so.
  seen_at INTEGER NOT NULL,
  off INTEGER NOT NULL DEFAULT 0,
  -- The next time one of the bots starts at.
  due_at INTEGER,
  -- 1: one waits for something on GitHub, which is looked at from the host.
  watches INTEGER NOT NULL DEFAULT 0,
  -- JSON: the hooks (`hooks`) whose calls start one.
  hooks TEXT NOT NULL DEFAULT '[]',
  -- Since when the host does the bots' work.
  taken_at INTEGER,
  PRIMARY KEY (account_id, mac_id)
);
CREATE INDEX bot_covers_host ON bot_covers(host_id);

CREATE TABLE bot_cover_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  mac_id TEXT NOT NULL,
  -- The host's own name for it: one sent twice is kept once.
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (account_id, mac_id, key)
);
