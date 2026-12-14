-- Shared boards (UI v2, Goal 5): a team's board for one repository, found by its git remote.
-- Names and a normalized remote ("github.com/acme/app") only: never code, cards' text or chats.
CREATE TABLE shared_boards (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  remote_key TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (team_id, remote_key)
);
CREATE INDEX shared_boards_remote ON shared_boards (remote_key);
