-- What cloud hosts cost their owners: one row per started hour of a host being up, with the price it
-- was sold at then. The key makes counting an hour again a no-op. Kept when the host is removed.
CREATE TABLE cloud_hours (
  host_id TEXT NOT NULL,
  -- When the hour started: whole hours from when the host came up.
  hour_at INTEGER NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  size TEXT NOT NULL,
  -- `YYYY-MM` (UTC) of `hour_at`: a host's monthly cap counts within it.
  month TEXT NOT NULL,
  cents INTEGER NOT NULL,
  -- 1: taken from a prepaid balance. 0: counted while hosts ran free (no Stripe key), never owed.
  prepaid INTEGER NOT NULL,
  PRIMARY KEY (host_id, hour_at)
);
CREATE INDEX cloud_hours_owner ON cloud_hours(owner_kind, owner_id, hour_at);

-- Since when the host has been up, from its first report after a creation or a wake (an image update
-- goes on counting); null: not up, or its last stretch is counted in full.
ALTER TABLE cloud_hosts ADD COLUMN up_since INTEGER;
