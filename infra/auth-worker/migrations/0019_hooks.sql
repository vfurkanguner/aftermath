-- What starts work from outside: a webhook address, or a Slack channel, of one account. The Mac
-- whose automation it is asks for its calls and says which it has; they are deleted then.
CREATE TABLE hooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,
  -- SHA-256 of a webhook's secret.
  secret_hash TEXT,
  slack_team TEXT,
  slack_channel TEXT,
  -- 1: every new message; 0: only those that mention the app.
  slack_every INTEGER NOT NULL DEFAULT 0,
  -- Set when too many calls came at once; nothing is taken until its owner turns it on.
  paused INTEGER NOT NULL DEFAULT 0,
  minute INTEGER NOT NULL DEFAULT 0,
  minute_calls INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX hooks_account ON hooks(account_id);
CREATE INDEX hooks_slack ON hooks(slack_team, slack_channel);

CREATE TABLE hook_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hook_id TEXT NOT NULL,
  -- The same Slack message told twice is one call.
  dedupe TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (hook_id, dedupe)
);

-- An account's Slack workspace. The bot's token is encrypted with a key derived from the app's secret.
CREATE TABLE slack_workspaces (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  team_id TEXT NOT NULL,
  team_name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  bot_token TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX slack_workspaces_team ON slack_workspaces(team_id);
