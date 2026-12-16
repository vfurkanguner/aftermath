-- Relay (AFT-546): the accounts a Mac admits through its relay room besides its own: the verified
-- accounts of devices paired with it and of guests it shared a board with (account ids only, as a
-- JSON list the Mac writes with its directory row).
ALTER TABLE macs ADD COLUMN relay_access_json TEXT NOT NULL DEFAULT '[]';
