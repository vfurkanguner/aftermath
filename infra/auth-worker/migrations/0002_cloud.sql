-- Aftermath Cloud control plane (spec 2026-12-11-aftermath-cloud-design.md, phase 3). Host lifecycle,
-- teams, usage and spend limits. Nothing here is a user's code, chat or secret: names, states,
-- counters. Times are Unix seconds; money is integer micro-USD.

-- A team: several accounts sharing cloud hosts. Roles: owner, admin, member, viewer.
CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE team_members (
  team_id TEXT NOT NULL REFERENCES teams(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, account_id)
);
CREATE INDEX team_members_account ON team_members(account_id);

-- An account invited to a team, not yet a member: it joins only by accepting (`/join`).
CREATE TABLE team_invites (
  team_id TEXT NOT NULL REFERENCES teams(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL,
  invited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, account_id)
);
CREATE INDEX team_invites_account ON team_invites(account_id);

-- A cloud host: one VM and its volume at the provider, owned by an account or a team.
-- state: waking (created or being started), running, asleep (stopped, disk kept), wake_failed,
-- failed (creation failed), removing. `control_hash` is the SHA-256 of the host's control token
-- (the host reports health and usage with it); the token itself is never stored.
CREATE TABLE cloud_hosts (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  size TEXT NOT NULL,
  machine_id TEXT,
  volume_id TEXT,
  public_host TEXT,
  state TEXT NOT NULL,
  state_detail TEXT,
  state_at INTEGER NOT NULL,
  image TEXT NOT NULL,
  idle_minutes INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  wake_at INTEGER,
  control_hash TEXT NOT NULL,
  -- The `seq` of the last heartbeat whose spend was counted (a resent one is not counted again).
  spend_seq INTEGER NOT NULL DEFAULT 0,
  -- The auth Worker's URL the host was made with (a server made at wake gets it again).
  auth_url TEXT NOT NULL DEFAULT '',
  -- Until when its asleep (storage-only) time has been counted.
  asleep_counted_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX cloud_hosts_owner ON cloud_hosts(owner_kind, owner_id);
CREATE INDEX cloud_hosts_state ON cloud_hosts(state);
CREATE UNIQUE INDEX cloud_hosts_control ON cloud_hosts(control_hash);

-- Servers of this deployment whose host no row knows, and when a tick first saw each: the sweep
-- stops one only when a later tick sees it again (never a volume, an address or a snapshot).
CREATE TABLE cloud_orphans (
  host_id TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL
);

-- Volume snapshots taken through the provider.
CREATE TABLE cloud_snapshots (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX cloud_snapshots_host ON cloud_snapshots(host_id, created_at);

-- Host time, per host and UTC day (`YYYY-MM-DD`): `seconds` running (a server exists and reports),
-- counted from the host's own heartbeats; `asleep_seconds` asleep (only its volume is kept and
-- billed), counted by the tick. The owner is copied in, so a removed host's time still counts
-- toward its owner's usage.
CREATE TABLE cloud_host_time (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  day TEXT NOT NULL,
  seconds INTEGER NOT NULL,
  asleep_seconds INTEGER NOT NULL DEFAULT 0,
  -- The data volume's size, for storage GB-hours.
  disk_gb INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (host_id, day)
);
CREATE INDEX cloud_host_time_owner ON cloud_host_time(owner_kind, owner_id, day);

-- Model spend the host reports (the agent's own cost figures, billed to the user's own API key),
-- per host, member, model and day.
CREATE TABLE cloud_spend (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  model TEXT NOT NULL,
  day TEXT NOT NULL,
  micro_usd INTEGER NOT NULL,
  PRIMARY KEY (host_id, account_id, model, day)
);
CREATE INDEX cloud_spend_owner ON cloud_spend(owner_kind, owner_id, day);

-- Spend limits: for an owner (account or team) as a whole (`account_id` = ''), or for one member
-- of a team. period: daily, weekly, monthly (UTC).
CREATE TABLE cloud_limits (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  period TEXT NOT NULL,
  micro_usd INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, account_id, period)
);
