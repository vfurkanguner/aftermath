import { emailHtml, emailParagraph } from "../brand.js";
import { sender } from "../email.js";
import type { D1Database, Env } from "../env.js";
import { offered } from "../env.js";
import { escapeHtml } from "../http.js";
import { allows, permissionsIn, type Owner } from "./access.js";
import type { PackageRow } from "./packages.js";

/* Emails to whoever pays for a cloud host: hours running low, used up, a package that ended, a card refused. */

const WHERE = "Open Aftermath and go to Settings, then Machines.";
const date = (s: number): string => new Date(s * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

export type Notice = "low" | "empty" | "ended" | "skipped" | "refused";

const words = (kind: Notice, p: PackageRow): { subject: string; lines: string[] } => {
  switch (kind) {
    case "low":
      return { subject: "Your cloud host has a few hours left", lines: [`Less than 5 hours are left until ${date(p.period_end)}. After that your cloud host goes to sleep.`, `To keep going, add hours. ${WHERE}`] };
    case "empty":
      return { subject: "Your cloud host went to sleep", lines: [`This month's hours are used up, so your cloud host went to sleep. Its files are kept.`, `To go on now, add hours, or wait until ${date(p.period_end)}. ${WHERE}`] };
    case "ended":
      return { subject: "Your cloud host went to sleep", lines: ["Your Aftermath Cloud package ended, so your cloud host went to sleep. Its files are kept for 30 days.", `To use it again, pick a package. ${WHERE}`] };
    case "skipped":
      return { subject: "A scheduled run on your cloud host was skipped", lines: ["Your cloud host has no hours left, so it was not woken for its schedule. Its schedules wait until it has.", `To go on now, add hours. ${WHERE}`] };
    case "refused":
      return { subject: "Your card was declined", lines: ["We could not charge your card for Aftermath Cloud, so nothing was added. When your hours run out, your cloud host goes to sleep.", `To go on, update your card. ${WHERE}`] };
  }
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

/** Emails whoever pays for `owner`; true when at least one was accepted. Never throws. */
export const emailOwner = async (env: Env, owner: Owner, { subject, lines }: { subject: string; lines: string[] }): Promise<boolean> => {
  if (!offered(env, "email")) return false;
  let sent = false;
  const html = emailHtml({ preheader: lines[0]!, heading: subject, body: lines.map((l) => emailParagraph(escapeHtml(l))).join(""), footer: "You get this because you use Aftermath Cloud." });
  for (const to of await recipients(env.DB, owner)) {
    await env.EMAIL!.send({ to, from: sender(env.EMAIL_FROM!), subject, text: lines.join("\n\n"), html }).then(
      () => (sent = true),
      () => undefined,
    );
  }
  return sent;
};

/** Sends `kind` once until hours or a new month come in. Never throws: a refused email is not tried again. */
export const notify = async (env: Env, p: PackageRow, kind: Notice, nowS: number): Promise<void> => {
  if (!offered(env, "email")) return;
  const first = await env.DB.prepare("INSERT OR IGNORE INTO cloud_notices (package_id, kind, sent_at) VALUES (?, ?, ?)").bind(p.id, kind, nowS).run();
  if (Number(first.meta?.changes ?? 0) === 0) return;
  await emailOwner(env, { kind: p.owner_kind, id: p.owner_id }, words(kind, p));
};
