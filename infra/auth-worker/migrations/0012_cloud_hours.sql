-- How long cloud hosts were up: one row per started hour, which is what a package's hours are counted
-- in. The key makes counting an hour again a no-op. Kept when the host is removed.
CREATE TABLE cloud_hours (
  host_id TEXT NOT NULL,
  -- When the hour started: whole hours from when the host came up.
  hour_at INTEGER NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  size TEXT NOT NULL,
  -- The package that paid for it (null: hosts ran free then), and the start of its month it fell in.
  package_id TEXT,
  period INTEGER,
  -- `included`: of the month's own hours; `added`: of the hours added to it; `free`: past the most a month costs.
  bucket TEXT,
  PRIMARY KEY (host_id, hour_at)
);
CREATE INDEX cloud_hours_owner ON cloud_hours(owner_kind, owner_id, hour_at);
CREATE INDEX cloud_hours_package ON cloud_hours(package_id, bucket, period);

-- Since when the host has been up, from its first report after a creation or a wake (an image update
-- goes on counting); null: not up, or its last stretch is counted in full.
ALTER TABLE cloud_hosts ADD COLUMN up_since INTEGER;
-- The size of the server it has now: `size` is what its package gives, and the next server gets it.
ALTER TABLE cloud_hosts ADD COLUMN server_size TEXT;
