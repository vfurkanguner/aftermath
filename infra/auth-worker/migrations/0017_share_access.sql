-- Who a shared artifact's link opens for: invited (its owner and the people in `share_people`),
-- team (also the members of `team_id`), account (anyone signed in: what every link made before
-- this one is), anyone (no sign-in). `access_rev` grows whenever somebody may have lost access, and
-- ends the file URLs of pages already open.
ALTER TABLE shares ADD COLUMN access TEXT NOT NULL DEFAULT 'account';
ALTER TABLE shares ADD COLUMN team_id TEXT;
ALTER TABLE shares ADD COLUMN access_rev INTEGER NOT NULL DEFAULT 0;

-- People invited by email: whoever signs in with that address, verified.
CREATE TABLE share_people (
  share_id TEXT NOT NULL REFERENCES shares(id),
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (share_id, email)
);

-- Every email sent about a share, kept a day whatever becomes of the share: the sending limits.
CREATE TABLE share_emails (
  email TEXT NOT NULL,
  sent_by TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX share_emails_sender ON share_emails(sent_by, sent_at);
