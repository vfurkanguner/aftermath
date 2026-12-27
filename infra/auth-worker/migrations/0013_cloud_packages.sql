-- Aftermath Cloud packages: a monthly Stripe subscription that runs one host. The id is the
-- subscription's; what it says (status, period, card) is read from Stripe again at every event.
CREATE TABLE cloud_packages (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  -- The account whose card it is.
  account_id TEXT NOT NULL,
  size TEXT NOT NULL,
  -- A smaller package, from the next month on.
  next_size TEXT,
  -- The size Stripe's price is for (it differs from the wanted one until Stripe was told).
  priced_size TEXT NOT NULL,
  -- The host it runs; null: none yet, or it was removed.
  host_id TEXT,
  -- The name of a host still to be made for it (bought, but not created yet).
  wants_host TEXT,
  -- What the app that started the purchase knows it by.
  purchase TEXT NOT NULL,
  -- Stripe's word for it: `active`, `past_due`, `canceled`…
  status TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  -- 1: it ends at `period_end` and is not renewed.
  cancels INTEGER NOT NULL DEFAULT 0,
  -- 1: a payment for it is disputed: it runs nothing until that is won.
  disputed INTEGER NOT NULL DEFAULT 0,
  customer TEXT NOT NULL,
  payment_method TEXT,
  card_last4 TEXT,
  -- Hours are added by themselves when they run out.
  auto_add INTEGER NOT NULL DEFAULT 1,
  -- When the card was last refused: nothing is charged by itself until it is replaced or a payment goes through.
  card_refused_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX cloud_packages_owner ON cloud_packages(owner_kind, owner_id);
CREATE UNIQUE INDEX cloud_packages_host ON cloud_packages(host_id) WHERE host_id IS NOT NULL;

-- One-off payments next to the subscription: added hours, and the difference to a larger package.
CREATE TABLE cloud_charges (
  -- Also Stripe's idempotency key.
  id TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  -- `hours` (someone added them), `auto` (added by themselves) or `change`.
  kind TEXT NOT NULL,
  hours INTEGER NOT NULL,
  -- A `change`: the size it is to.
  size TEXT,
  cents INTEGER NOT NULL,
  -- The month (its start) it counts towards the most a month costs.
  period INTEGER NOT NULL,
  -- `pending`: Stripe was asked, no answer known; `action`: to be finished in the browser at `url`; `paid`; `failed`.
  status TEXT NOT NULL,
  url TEXT,
  -- Stripe's id of that page.
  page TEXT,
  payment TEXT,
  -- What was paid in all, tax included.
  paid_cents INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX cloud_charges_package ON cloud_charges(package_id, status);
CREATE UNIQUE INDEX cloud_charges_one ON cloud_charges(package_id) WHERE status = 'pending';

-- Refunds and disputes as Stripe said them, by payment: one may come before its payment is here.
CREATE TABLE cloud_takebacks (
  id TEXT PRIMARY KEY,
  payment TEXT NOT NULL,
  -- `refund` or `dispute`.
  kind TEXT NOT NULL,
  -- Of what was paid, tax included; 0: a dispute that was won, or a bank that only asks.
  cents INTEGER NOT NULL
);
CREATE INDEX cloud_takebacks_payment ON cloud_takebacks(payment);

-- The emails sent about a package (`low`, `empty`, `ended`, `skipped`): each once until hours or a month come in.
CREATE TABLE cloud_notices (
  package_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (package_id, kind)
);
