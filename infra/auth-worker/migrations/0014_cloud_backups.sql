-- The daily backup of a host's disk (`src/cloud/backups.ts`): when the last one was taken, and, while
-- a host whose disk was lost comes back from it, since when. The first report after that clears it.
ALTER TABLE cloud_hosts ADD COLUMN backup_at INTEGER;
ALTER TABLE cloud_hosts ADD COLUMN restoring_at INTEGER;
