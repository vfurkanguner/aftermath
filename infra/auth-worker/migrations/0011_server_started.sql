-- When the host's current server was asked for. Hetzner bills every started hour of a server in full,
-- so an idle host is put to sleep near the end of an hour already paid for. Null (a server from
-- before this): it sleeps as soon as it is idle.
ALTER TABLE cloud_hosts ADD COLUMN server_started_at INTEGER;
