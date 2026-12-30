-- Ready servers (`src/cloud/warm.ts`): made ahead of time, never booted, each used by one host once.
-- Its secret is worth nothing two minutes after its server first fetched its host's boot script.
CREATE TABLE cloud_warm (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  size TEXT NOT NULL,
  os_image TEXT NOT NULL,
  made_at INTEGER NOT NULL,
  -- Null while it is being made.
  server_id TEXT,
  -- Taken out of the pool; the row goes once its server is gone.
  retired_at INTEGER,
  -- The host it was given to, when, and what that host's boot script is made of (nothing secret).
  host_id TEXT UNIQUE,
  claimed_at INTEGER,
  -- When its server first fetched that script: from then on it is the host's own.
  fetched_at INTEGER,
  boot TEXT,
  first_boot INTEGER NOT NULL DEFAULT 0
);
