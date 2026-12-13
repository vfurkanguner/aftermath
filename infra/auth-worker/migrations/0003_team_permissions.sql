-- Teams, phase 4 (cloud spec, UX decision 4): permissions with meanings, roles only as presets,
-- invites by email, per-project grants. Permissions are stored space-separated in a fixed order
-- (`packages/contracts/src/team-permissions.ts`); a role is never stored: Owner, Admin, Member and
-- Viewer are presets the client expands, and a set equal to one is shown with its name.

-- Members: permissions instead of a role (the role each had expands to the same set).
ALTER TABLE team_members ADD COLUMN permissions TEXT NOT NULL DEFAULT '';
UPDATE team_members SET permissions = CASE role
  WHEN 'owner' THEN 'project.read project.write board.manage machines.manage members.manage billing'
  WHEN 'admin' THEN 'project.read project.write board.manage machines.manage members.manage'
  WHEN 'member' THEN 'project.read project.write'
  ELSE 'project.read'
END;
ALTER TABLE team_members DROP COLUMN role;

-- Invites, by email (or, as before phase 4, by account id: the account's email is copied in).
-- status: pending, accepted, declined, withdrawn. `projects_json`: the projects the invite grants,
-- `[{ hostId, projectId, name }]` (the name is for the consent screen; the host checks the ids).
-- `account_id`: who accepted or declined (or the account invited by id). Emails of invitees are
-- shown to the team's member managers only: they typed them.
CREATE TABLE team_invites_v2 (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  email TEXT NOT NULL,
  account_id TEXT,
  permissions TEXT NOT NULL,
  projects_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  invited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  sends INTEGER NOT NULL DEFAULT 0,
  decided_at INTEGER,
  -- 1: invited by the email the inviter typed (shown to them); 0: by account id (the account's
  -- email is not shown to the team before it accepts).
  by_email INTEGER NOT NULL DEFAULT 1
);
-- One pending invite per address (invites by account id are keyed by account: their email may be
-- empty or shared).
CREATE UNIQUE INDEX team_invites_pending ON team_invites_v2(team_id, email) WHERE status = 'pending' AND by_email = 1;
CREATE INDEX team_invites_email ON team_invites_v2(email, status);

INSERT INTO team_invites_v2 (id, team_id, email, account_id, permissions, projects_json, status, invited_by, created_at, by_email)
SELECT 'i-' || lower(hex(randomblob(12))), i.team_id, COALESCE(a.email, ''), i.account_id,
  CASE i.role
    WHEN 'owner' THEN 'project.read project.write board.manage machines.manage members.manage billing'
    WHEN 'admin' THEN 'project.read project.write board.manage machines.manage members.manage'
    WHEN 'member' THEN 'project.read project.write'
    ELSE 'project.read'
  END,
  '[]', 'pending', i.invited_by, i.created_at, 0
FROM team_invites i JOIN accounts a ON a.id = i.account_id;
DROP TABLE team_invites;
ALTER TABLE team_invites_v2 RENAME TO team_invites;

-- Per-project grants of a member: the projects of a team's host the member may use, with what
-- they may do there being the project part of the member's permissions. The host admits a member
-- to these projects only (its own access table, `remote_grants`, is filled from them).
CREATE TABLE team_grants (
  team_id TEXT NOT NULL REFERENCES teams(id),
  account_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, account_id, host_id, project_id)
);
CREATE INDEX team_grants_host ON team_grants(host_id);

-- Every invite email sent (new invite or resend), kept when the invite is withdrawn: invite emails
-- are limited over a day per address within one team and per sending account, per team and per
-- sending account, however invites come and go (never per address alone: a stranger's invites must
-- not block a real team's).
CREATE TABLE team_invite_emails (
  team_id TEXT NOT NULL,
  email TEXT NOT NULL,
  sent_by TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX team_invite_emails_address ON team_invite_emails(email, sent_at);
CREATE INDEX team_invite_emails_sender ON team_invite_emails(sent_by, sent_at);
CREATE INDEX team_invite_emails_team ON team_invite_emails(team_id, sent_at);
