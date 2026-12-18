-- UI v3 (P8c): an organization's logo and its invite link.
--
-- Logo: one small raster image per team (PNG, JPEG or WebP, at most 64 KiB, its bytes checked
-- against its type), stored as base64 with its type. Never SVG: a logo is drawn as an <img> from a
-- data URL, and only raster types are accepted so nothing in it can run.
ALTER TABLE teams ADD COLUMN logo_type TEXT;
ALTER TABLE teams ADD COLUMN logo_data TEXT;

-- Invite links: anyone signed in who opens one joins the team with `permissions` (a Member's or a
-- Viewer's, never more), without project grants, until `expires_at` or until it is revoked. The
-- link's secret is never stored: it is an HMAC of the link's id under a key derived from the
-- Worker's signing key, so this table cannot be used to join. One active link per team: making a
-- new one revokes the last.
CREATE TABLE team_invite_links (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  permissions TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX team_invite_links_team ON team_invite_links(team_id, revoked_at, expires_at);
