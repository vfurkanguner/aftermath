import { normalizeEmail } from "./accounts.js";
import { emailHtml, emailParagraph } from "./brand.js";
import { badRequest, readBody } from "./cloud/access.js";
import type { Ctx } from "./context.js";
import { EMAIL_MAX, EMAIL_SHAPE, sender } from "./email.js";
import { offered } from "./env.js";
import { escapeHtml, json } from "./http.js";
import type { ShareRow } from "./shares.js";

/*
 * Who a share's link opens for.
 *
 * - `GET /shares/<id>`: `{ access, teamId, people, teams }`; `teams` are the owner's, to pick from.
 * - `PATCH /shares/<id>` `{ access?, teamId?, add?: [email], remove?: [email] }`: changes it and
 *   answers the same, with `unsent`: the people added whom no email went to.
 *
 * The owner always gets in, and so do the people invited, whatever `access` is. An invitation is for
 * an address: it opens for the account that signed in with it, verified.
 */

export const SHARE_ACCESS = ["invited", "team", "account", "anyone"] as const;
export type ShareAccess = (typeof SHARE_ACCESS)[number];
export const isShareAccess = (v: unknown): v is ShareAccess => (SHARE_ACCESS as readonly unknown[]).includes(v);

export const PEOPLE_PER_SHARE = 100;
/** Emails about shares, per sending account and day; to one address, and altogether. */
export const SHARE_EMAILS_PER_ADDRESS = 5;
export const SHARE_EMAILS_PER_SENDER = 100;
export const SHARE_EMAIL_WINDOW_S = 24 * 60 * 60;

/** Whether the account `sub` may open the share. */
export const mayOpen = async (ctx: Ctx, row: ShareRow, sub: string): Promise<boolean> => {
  if (row.account_id === sub || row.access === "account" || row.access === "anyone") return true;
  const db = ctx.env.DB;
  if (row.access === "team" && row.team_id !== null) {
    const member = await db.prepare("SELECT 1 AS n FROM team_members WHERE team_id = ? AND account_id = ?").bind(row.team_id, sub).first();
    if (member !== null) return true;
  }
  const invited = await db
    .prepare("SELECT 1 AS n FROM share_people p JOIN identities i ON i.email = p.email AND i.email_verified = 1 WHERE p.share_id = ? AND i.account_id = ? LIMIT 1")
    .bind(row.id, sub)
    .first();
  return invited !== null;
};

const teamsOf = async (ctx: Ctx, sub: string): Promise<{ id: string; name: string }[]> =>
  (await ctx.env.DB.prepare("SELECT t.id, t.name FROM teams t JOIN team_members m ON m.team_id = t.id WHERE m.account_id = ? ORDER BY t.name, t.id").bind(sub).all<{ id: string; name: string }>()).results;

const peopleOf = async (ctx: Ctx, id: string): Promise<string[]> =>
  (await ctx.env.DB.prepare("SELECT email FROM share_people WHERE share_id = ? ORDER BY created_at, rowid").bind(id).all<{ email: string }>()).results.map((p) => p.email);

export const accessView = async (ctx: Ctx, row: Pick<ShareRow, "id" | "access" | "team_id" | "account_id">, unsent: string[] = []): Promise<Response> =>
  json(200, { access: row.access, teamId: row.team_id, people: await peopleOf(ctx, row.id), teams: await teamsOf(ctx, row.account_id), unsent });

/** An invitation's email. False when none went out: no email here, a limit, or it failed. */
const tell = async (ctx: Ctx, row: ShareRow, to: string, url: string): Promise<boolean> => {
  if (!offered(ctx.env, "email")) return false;
  const db = ctx.env.DB;
  const sent = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(email = ?), 0) AS here FROM share_emails WHERE sent_by = ? AND sent_at > ?")
    .bind(to, row.account_id, ctx.nowS - SHARE_EMAIL_WINDOW_S)
    .first<{ n: number; here: number }>();
  if ((sent?.n ?? 0) >= SHARE_EMAILS_PER_SENDER || (sent?.here ?? 0) >= SHARE_EMAILS_PER_ADDRESS) return false;
  const from = (await db.prepare("SELECT email FROM accounts WHERE id = ?").bind(row.account_id).first<{ email: string | null }>())?.email ?? "Someone";
  const title = row.title.replace(/[\u0000-\u001f\u007f]+/g, " ");
  const how = `Sign in with ${to} to open it.`;
  const footer = `If you do not know ${from}, ignore this email.`;
  // Counted first: a failed email counts too, so a failing address cannot be tried without end.
  await db.prepare("INSERT INTO share_emails (email, sent_by, sent_at) VALUES (?, ?, ?)").bind(to, row.account_id, ctx.nowS).run();
  try {
    await ctx.env.EMAIL!.send({
      to,
      from: sender(ctx.env.EMAIL_FROM!),
      subject: `${from} shared “${title}” with you`,
      text: `${from} shared “${title}” with you on Aftermath.\n\n${url}\n\n${how}\n\n${footer}\n`,
      html: emailHtml({
        preheader: how,
        heading: title,
        body: emailParagraph(`${escapeHtml(from)} shared this with you on Aftermath.`) + emailParagraph(escapeHtml(how), true),
        button: { href: url, label: "Open" },
        footer: escapeHtml(footer),
      }),
    });
    return true;
  } catch {
    return false;
  }
};

/** A list of addresses as they are stored, or null when one is not an address. */
const addresses = (value: unknown): string[] | null => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > PEOPLE_PER_SHARE) return null;
  const all = value.map((v) => (typeof v === "string" ? normalizeEmail(v) : ""));
  return all.every((e) => e.length <= EMAIL_MAX && EMAIL_SHAPE.test(e)) ? [...new Set(all)] : null;
};

export const changeAccess = async (ctx: Ctx, row: ShareRow, url: string): Promise<Response> => {
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const add = addresses(body.add);
  const remove = addresses(body.remove);
  if (add === null || remove === null) return badRequest("add and remove are lists of email addresses");
  if (body.access !== undefined && !isShareAccess(body.access)) return badRequest("access is invited, team, account or anyone");
  const access = body.access === undefined ? row.access : body.access;
  let teamId = access === "team" ? row.team_id : null;
  if (body.access === "team") {
    const team = (await teamsOf(ctx, row.account_id)).find((t) => t.id === body.teamId);
    if (team === undefined) return badRequest("teamId is not an organization of yours");
    teamId = team.id;
  }
  const had = await peopleOf(ctx, row.id);
  const left = had.filter((e) => !remove.includes(e));
  const added = add.filter((e) => !left.includes(e));
  if (left.length + added.length > PEOPLE_PER_SHARE) return json(409, { error: "full", error_description: `a link is for ${PEOPLE_PER_SHARE} people at most` });
  const less = left.length < had.length || access !== row.access || teamId !== row.team_id;
  const db = ctx.env.DB;
  await db.batch([
    db.prepare("UPDATE shares SET access = ?, team_id = ?, access_rev = access_rev + ? WHERE id = ?").bind(access, teamId, less ? 1 : 0, row.id),
    ...remove.map((e) => db.prepare("DELETE FROM share_people WHERE share_id = ? AND email = ?").bind(row.id, e)),
    ...added.map((e) => db.prepare("INSERT OR IGNORE INTO share_people (share_id, email, created_at) VALUES (?, ?, ?)").bind(row.id, e, ctx.nowS)),
  ]);
  const unsent: string[] = [];
  for (const email of added) if (!(await tell(ctx, row, email, url))) unsent.push(email);
  return accessView(ctx, { ...row, access, team_id: teamId }, unsent);
};
