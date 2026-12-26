-- Automatic top-up: who asked for their card to be charged when the balance runs low. A row is "on";
-- turning it off, or a declined card, deletes it. The card itself is at Stripe: only its ids are here.
CREATE TABLE cloud_auto_topups (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  -- The account whose card it is: it is charged only while that account may pay for the owner.
  account_id TEXT NOT NULL,
  customer TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  -- The most that is added automatically in a calendar month (UTC).
  month_cents INTEGER NOT NULL,
  -- A charge whose outcome is not known yet (Stripe's idempotency key), and since when.
  attempt TEXT,
  attempt_at INTEGER,
  PRIMARY KEY (owner_kind, owner_id)
);
