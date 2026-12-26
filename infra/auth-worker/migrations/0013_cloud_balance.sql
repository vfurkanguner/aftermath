-- Prepaid balance of cloud hosts: what an owner (an account or a team) paid in, gave back or was
-- given, in US cents. The balance is this minus `cloud_hours` and `cloud_disk_days`; it is never
-- stored. The id says where a row came from (`stripe:<payment>`), so a repeated webhook changes nothing.
CREATE TABLE cloud_credits (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  -- `topup`, `welcome`, `refund` or `dispute` (the last two negative).
  kind TEXT NOT NULL,
  cents INTEGER NOT NULL,
  -- A top-up: what was paid in all, tax included (a refund gives back the same share of `cents`).
  paid_cents INTEGER,
  -- The account that paid, as named when it started the payment.
  account_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX cloud_credits_owner ON cloud_credits(owner_kind, owner_id, at);

-- Refunds and disputes as Stripe said them, by payment: one may come before its payment does. What
-- they take from the balance is worked out from these whenever either arrives.
CREATE TABLE cloud_takebacks (
  id TEXT PRIMARY KEY,
  payment TEXT NOT NULL,
  -- `refund` or `dispute`.
  kind TEXT NOT NULL,
  -- Of what was paid, tax included; 0: a dispute that was won.
  cents INTEGER NOT NULL
);
CREATE INDEX cloud_takebacks_payment ON cloud_takebacks(payment);

-- What keeping a host's disk and address costs: one row per host and UTC day it has a disk.
CREATE TABLE cloud_disk_days (
  host_id TEXT NOT NULL,
  day TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  cents INTEGER NOT NULL,
  -- 1: taken from a prepaid balance. 0: counted while hosts ran free (no Stripe key), never owed.
  prepaid INTEGER NOT NULL,
  PRIMARY KEY (host_id, day)
);
CREATE INDEX cloud_disk_days_owner ON cloud_disk_days(owner_kind, owner_id, day);

-- The balance emails sent (`low`, `empty`, `skipped`); cleared when money comes in, so each is sent once until then.
CREATE TABLE cloud_balance_notices (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (owner_kind, owner_id, kind)
);
