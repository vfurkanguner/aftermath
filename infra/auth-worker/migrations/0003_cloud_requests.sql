-- When someone asked a host to sleep and that sleep has not finished yet: the cron retries a sleep
-- cut off after its answer (a powered-off server that was not deleted is still billed in full).
ALTER TABLE cloud_hosts ADD COLUMN sleep_requested_at INTEGER;
-- While an image update replaces the host's server: heartbeats then come from the old server and
-- do not mark the host running.
ALTER TABLE cloud_hosts ADD COLUMN updating_at INTEGER;
