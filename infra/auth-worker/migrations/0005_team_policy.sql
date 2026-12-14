-- Cloud 4d (cloud spec, UX decision 4): a team's policy. Locked settings (`locked_json`: setting key
-- → value, keys from `packages/contracts/src/team-policy.ts`), the models agents may run
-- (`allowed_models_json`: a list, or NULL for any) and the minimum app version (NULL: any). Served
-- signed (`team-policy+jwt`); `version` grows with every change so a host keeps the newest.
CREATE TABLE team_policies (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  locked_json TEXT NOT NULL DEFAULT '{}',
  allowed_models_json TEXT,
  min_app_version TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
