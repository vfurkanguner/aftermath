-- Shared boards (Goal 5, Share board): who is offered a team's board. Open to the team (the
-- default, as every board before this): every member is offered it from the repo. Closed: only
-- the member who shared it and the people named when it was shared (their emails, lower case).
ALTER TABLE shared_boards ADD COLUMN open_to_team INTEGER NOT NULL DEFAULT 1;
CREATE TABLE shared_board_people (
  board_id TEXT NOT NULL REFERENCES shared_boards(id),
  email TEXT NOT NULL,
  PRIMARY KEY (board_id, email)
);
