import { Effect } from "effect";
import { type GhResult, unavailable } from "../git/gh.js";
import type { Gh } from "../automations/github.js";
import type { Issue } from "./prompt.js";

/* The issues a bot reads and changes and the pull requests it reads, with the owner's GitHub CLI: the app calls it, never the bot's agent. */

export type Answer<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly why: string };
const LIST_MAX = 50;
const BODY_MAX = 6_000;
const COMMENTS_MAX = 20;
const WHY = { "no-gh": "The GitHub CLI is not installed.", "no-auth": "GitHub is not connected.", error: "GitHub did not answer." } as const;
const whyOf = (r: Extract<GhResult, { ok: false }>): string => WHY[unavailable(r).reason];

const read = <A>(r: GhResult, parse: (value: unknown) => A): Answer<A> => {
  if (!r.ok) return { ok: false, why: whyOf(r) };
  try {
    return { ok: true, value: parse(JSON.parse(r.stdout)) };
  } catch {
    return { ok: false, why: WHY.error };
  }
};
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const loginOf = (v: unknown): string => str((v as { login?: unknown } | null)?.login);

/** The newest open issues first. */
export const openIssues = (gh: Gh, cwd: string): Effect.Effect<Answer<ReadonlyArray<Issue>>> =>
  gh(cwd, ["issue", "list", "--state", "open", "--limit", String(LIST_MAX), "--json", "number,title,body"]).pipe(
    Effect.map((r) => read(r, (rows) => (rows as Record<string, unknown>[]).map((i) => ({ number: Number(i.number), title: str(i.title), body: str(i.body).slice(0, BODY_MAX) })))),
  );

export const readIssue = (gh: Gh, cwd: string, number: number): Effect.Effect<Answer<string>> =>
  gh(cwd, ["issue", "view", String(number), "--json", "number,title,body,state,author,labels,comments"]).pipe(
    Effect.map((r) =>
      read(r, (value) => {
        const i = value as Record<string, unknown>;
        const comments = (Array.isArray(i.comments) ? (i.comments as Record<string, unknown>[]) : []).slice(-COMMENTS_MAX);
        const labels = (Array.isArray(i.labels) ? (i.labels as Record<string, unknown>[]) : []).map((l) => str(l.name));
        return [
          `#${Number(i.number)} ${str(i.title)} (${str(i.state).toLowerCase()}, by ${loginOf(i.author)}${labels.length === 0 ? "" : `, labels: ${labels.join(", ")}`})`,
          str(i.body).slice(0, BODY_MAX),
          ...comments.map((c) => `${loginOf(c.author)}: ${str(c.body).slice(0, 2_000)}`),
        ].join("\n\n");
      }),
    ),
  );

type Row = Record<string, unknown>;
const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
/** “2 checks failed: test, lint”. A check run has a conclusion, a commit status a state. */
const checksOf = (v: unknown): string => {
  const all = rowsOf(v).map((c) => ({ name: str(c.name) || str(c.context), end: (str(c.conclusion) || str(c.state)).toUpperCase() }));
  const bad = all.filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(c.end));
  if (all.length === 0) return "no checks";
  if (bad.length > 0) return `checks failed: ${bad.map((c) => c.name).join(", ")}`;
  return all.every((c) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.end)) ? "checks passed" : "checks running";
};
const REVIEW: Readonly<Record<string, string>> = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "waits for review" };
const pullLine = (p: Row): string =>
  `#${Number(p.number)} ${str(p.title)} (${[...(p.isDraft === true ? ["draft"] : []), `by ${loginOf(p.author)}`, checksOf(p.statusCheckRollup), ...(REVIEW[str(p.reviewDecision)] === undefined ? [] : [REVIEW[str(p.reviewDecision)]!])].join(", ")})`;
const PULL_FIELDS = "number,title,isDraft,author,statusCheckRollup,reviewDecision";
const DIFF_MAX = 40_000;

/** The newest open pull requests first. */
export const openPulls = (gh: Gh, cwd: string): Effect.Effect<Answer<string>> =>
  gh(cwd, ["pr", "list", "--state", "open", "--limit", String(LIST_MAX), "--json", PULL_FIELDS]).pipe(
    Effect.map((r) => read(r, (rows) => rowsOf(rows).map(pullLine).join("\n") || "No open pull requests.")),
  );

export const readPull = (gh: Gh, cwd: string, number: number): Effect.Effect<Answer<string>> =>
  Effect.all([gh(cwd, ["pr", "view", String(number), "--json", `${PULL_FIELDS},state,body,comments,reviews`]), gh(cwd, ["pr", "diff", String(number)])], { concurrency: 2 }).pipe(
    Effect.map(([r, diff]) =>
      read(r, (value) => {
        const p = value as Row;
        const said = [...rowsOf(p.reviews), ...rowsOf(p.comments)].filter((c) => str(c.body) !== "").slice(-COMMENTS_MAX);
        const changes = !diff.ok ? "(What it changes could not be read.)" : diff.stdout.length > DIFF_MAX ? `${diff.stdout.slice(0, DIFF_MAX)}\n(The rest is left out.)` : diff.stdout;
        return [`${pullLine(p)}, ${str(p.state).toLowerCase()}`, str(p.body).slice(0, BODY_MAX), ...said.map((c) => `${loginOf(c.author)}: ${str(c.body).slice(0, 2_000)}`), changes].join("\n\n");
      }),
    ),
  );

const did = (r: GhResult): Answer<null> => (r.ok ? { ok: true, value: null } : { ok: false, why: r.stderr.includes("not found") ? "That label or issue does not exist." : whyOf(r) });
export const label = (gh: Gh, cwd: string, number: number, labels: ReadonlyArray<string>) =>
  gh(cwd, ["issue", "edit", String(number), ...labels.flatMap((l) => ["--add-label", l])]).pipe(Effect.map(did));
/** A repeat is closed with a link to the first one: the only words written, and they are the app's. */
export const close = (gh: Gh, cwd: string, number: number, repeatOf: number | undefined) =>
  gh(cwd, ["issue", "close", String(number), "--reason", "not planned", ...(repeatOf === undefined ? [] : ["--comment", `Repeat of #${repeatOf}`])]).pipe(Effect.map(did));
export const comment = (gh: Gh, cwd: string, number: number, text: string) => gh(cwd, ["issue", "comment", String(number), "--body", text]).pipe(Effect.map(did));
