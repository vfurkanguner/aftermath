import { emailHtml, emailParagraph } from "../brand.js";
import { sender } from "../email.js";
import type { D1Database, Env } from "../env.js";
import { offered } from "../env.js";
import { escapeHtml, json } from "../http.js";
import { allows, permissionsIn, type Owner } from "./access.js";
import { nextHourCents, pricesFrom } from "./hours.js";
import { dayOf } from "./periods.js";

/*
 * The prepaid balance: what an owner paid in, minus the started hours and the days a disk was kept.
 * It holds hosts back only where Stripe is set up (`balanceOn`); a deployment without it runs hosts
 * free. A host is made or woken only when the balance covers its next hour, and one that is up goes
 * to sleep near the end of the last hour it can pay for. What happens to the
 * disk of a host nobody pays for is in `unpaid.ts`.
 */

/** Hosts need a balance here: prices are set and Stripe takes payments. */
export const balanceOn = (env: Env): boolean => (env.STRIPE_SECRET_KEY ?? "").trim() !== "" && Object.keys(pricesFrom(env).sizes).length > 0;

export const balanceOf = async (db: D1Database, owner: Owner): Promise<number> => {
  const row = await db
    .prepare(
      `SELECT (SELECT COALESCE(SUM(cents), 0) FROM cloud_credits WHERE owner_kind = ?1 AND owner_id = ?2)
        - (SELECT COALESCE(SUM(cents), 0) FROM cloud_hours WHERE owner_kind = ?1 AND owner_id = ?2)
        - (SELECT COALESCE(SUM(cents), 0) FROM cloud_disk_days WHERE owner_kind = ?1 AND owner_id = ?2) AS cents`,
    )
    .bind(owner.kind, owner.id)
    .first<{ cents: number }>();
  return Number(row?.cents ?? 0);
};

export const dollars = (cents: number): string => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;

/** Whether `owner` can pay the next hour of a host of `size` (`hostId`: an existing one, whose monthly cap counts). */
export const covers = async (env: Env, owner: Owner, size: string, hostId: string | null, nowS: number): Promise<boolean> => {
  if (!balanceOn(env)) return true;
  const next = await nextHourCents(env, size, hostId, nowS);
  const balance = await balanceOf(env.DB, owner);
  return balance > 0 && balance >= next;
};

/** 402: the words the apps show. */
export const balanceEmpty = (): Response =>
  json(402, { error: "balance_empty", error_description: "Your cloud balance doesn't cover an hour of this machine. Add to it, then try again." });

/** One row per host with a disk and UTC day; never more than the balance has left, so a kept disk makes no debt. */
export const countDiskDays = async (env: Env, nowS: number): Promise<void> => {
  const cents = pricesFrom(env).diskDayCents;
  if (cents === 0) return;
  const day = dayOf(nowS);
  const { results } = await env.DB
    .prepare(
      `SELECT id, name, owner_kind, owner_id FROM cloud_hosts h WHERE volume_id IS NOT NULL AND state NOT IN ('failed', 'removing')
       AND NOT EXISTS (SELECT 1 FROM cloud_disk_days d WHERE d.host_id = h.id AND d.day = ?)`,
    )
    .bind(day)
    .all<{ id: string; name: string; owner_kind: Owner["kind"]; owner_id: string }>();
  for (const h of results) {
    const owner: Owner = { kind: h.owner_kind, id: h.owner_id };
    const due = balanceOn(env) ? Math.max(0, Math.min(cents, await balanceOf(env.DB, owner))) : cents;
    await env.DB
      .prepare("INSERT OR IGNORE INTO cloud_disk_days (host_id, day, owner_kind, owner_id, host_name, cents) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(h.id, day, owner.kind, owner.id, h.name, due)
      .run();
  }
};

/* ---- Emails: a balance running low, and one that ran out. ---- */

/** With this many hours left of what is up now, the owner hears that the balance is low. */
const LOW_HOURS = 5;

const words = (kind: "low" | "empty", balance: number) =>
  kind === "low"
    ? {
        subject: "Your Aftermath cloud balance is low",
        lines: [`Your cloud balance is ${dollars(balance)}. That covers less than ${LOW_HOURS} more hours of what is running now.`, "To add to it, open Aftermath and go to Settings, then Machines."],
      }
    : {
        subject: "Your Aftermath cloud machine went to sleep",
        lines: ["Your cloud balance no longer covers another hour, so your machine went to sleep. Its files are kept for at least 30 days.", "To use it again, add to your balance: open Aftermath and go to Settings, then Machines."],
      };

const recipients = async (db: D1Database, owner: Owner): Promise<string[]> => {
  const { results } = await db
    .prepare(
      owner.kind === "account"
        ? "SELECT id, email FROM accounts WHERE id = ? AND email IS NOT NULL"
        : "SELECT a.id, a.email FROM team_members m JOIN accounts a ON a.id = m.account_id WHERE m.team_id = ? AND a.email IS NOT NULL",
    )
    .bind(owner.id)
    .all<{ id: string; email: string }>();
  const out: string[] = [];
  for (const r of results) if (allows(await permissionsIn(db, r.id, owner), "billing")) out.push(r.email);
  return out;
};

/** Sends `kind` once until the next payment. Never throws: a refused email is not tried again. */
export const notifyBalance = async (env: Env, owner: Owner, kind: "low" | "empty", balance: number, nowS: number): Promise<void> => {
  if (!offered(env, "email")) return;
  const first = await env.DB
    .prepare("INSERT OR IGNORE INTO cloud_balance_notices (owner_kind, owner_id, kind, sent_at) VALUES (?, ?, ?, ?)")
    .bind(owner.kind, owner.id, kind, nowS)
    .run();
  if (Number(first.meta?.changes ?? 0) === 0) return;
  await emailOwner(env, owner, words(kind, balance));
};

/** Emails whoever pays for `owner`; true when at least one was accepted. Never throws. */
export const emailOwner = async (env: Env, owner: Owner, { subject, lines }: { subject: string; lines: string[] }): Promise<boolean> => {
  if (!offered(env, "email")) return false;
  let sent = false;
  const html = emailHtml({ preheader: lines[0]!, heading: subject, body: lines.map((l) => emailParagraph(escapeHtml(l))).join(""), footer: "You get this because you use cloud machines on Aftermath." });
  for (const to of await recipients(env.DB, owner)) {
    await env.EMAIL!.send({ to, from: sender(env.EMAIL_FROM!), subject, text: lines.join("\n\n"), html }).then(
      () => (sent = true),
      () => undefined,
    );
  }
  return sent;
};

/** Whether `hourCents` an hour leaves fewer than `LOW_HOURS`. */
export const isLow = (balance: number, hourCents: number): boolean => hourCents > 0 && balance < hourCents * LOW_HOURS;
