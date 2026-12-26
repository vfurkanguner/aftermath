-- A sleeping host whose owner's balance is used up: since when, and when each of the two warnings went
-- out. Its disk is deleted 30 days on, never without both (`src/cloud/unpaid.ts`). Cleared by money.
ALTER TABLE cloud_hosts ADD COLUMN unpaid_since INTEGER;
ALTER TABLE cloud_hosts ADD COLUMN unpaid_warned_at INTEGER;
ALTER TABLE cloud_hosts ADD COLUMN unpaid_last_warned_at INTEGER;
