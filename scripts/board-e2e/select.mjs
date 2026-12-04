// Spec selection for the board's Test column (`scripts/board-e2e.mjs`): which e2e specs a card's
// change can affect. Pure: the caller reads git and the files; this only decides.
//
// - a changed spec (`e2e/<name>.spec.ts`) runs;
// - a changed e2e helper (`e2e/helpers/<x>.ts`) runs the specs that import it;
// - a changed e2e fixture runs the specs that name its file;
// - a changed source file (apps/*, packages/*) runs the specs that name one of its test ids
//   (`data-testid="…"`, `testId="…"`) or exported names (components, copy constants). For CSS
//   only the changed lines count: a stylesheet names every test id of the app.
// A token that more than `GENERIC_MAX` specs name says nothing about this change and is ignored.
// The runnable specs are ranked (changed spec, then helpers, then the most tokens) and capped at
// `max`; the rest are listed as dropped. Specs the dev build cannot run (packaged app, devices,
// perf budgets, the live Claude spec, the capture browser when absent) are never run: each is
// listed with its reason. Nothing mapped: the smoke set. Never the whole suite.

/** At most this many specs run for one card. */
export const MAX_SPECS = 8;
/** A token named by more specs than this is too common to point at a change. */
export const GENERIC_MAX = 10;
/** Shorter tokens are ignored (`id`, `row`, …). */
const TOKEN_MIN = 4;
/** Exported names shorter than this are ignored (`App`, `run`, …). */
const EXPORT_MIN = 6;
/** When nothing maps: one quick spec that launches the dev app and checks it connects. */
export const SMOKE_SPECS = ["phase-1.spec.ts"];

const SOURCE_FILE = /^(apps|packages)\/.+\.(tsx?|mts|mjs|js|css)$/;
const UNIT_TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SPEC_FILE = /^e2e\/([^/]+\.spec\.ts)$/;
const HELPER_FILE = /^e2e\/helpers\/(.+)\.(ts|mts|mjs|js)$/;
const FIXTURE_FILE = /^e2e\/fixtures\/(?:.+\/)?([^/]+?)(\.[^./]+)?$/;

/** A source file whose test ids and exports can point at specs (not a unit test, not build output). */
const isSourcePath = (path) =>
  SOURCE_FILE.test(path) && !UNIT_TEST.test(path) && !path.includes("/dist/");

/**
 * Whether a changed path can select anything: the caller reads (or diffs) only these, so a large
 * untracked tree or a pile of deleted artifacts costs nothing.
 */
export const isRelevantPath = (path) =>
  SPEC_FILE.test(path) || HELPER_FILE.test(path) || FIXTURE_FILE.test(path) || isSourcePath(path);

const TEST_ID = /\btest[Ii]d\s*[=:]\s*\{?\s*["'`]([A-Za-z][\w:.-]*)["'`]/g;
const EXPORTED =
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g;

/** Specs that launch the packaged app or its probe (as global-setup reads them), or `setupP10`. */
const PACKAGED_USE = /target:\s*"packaged"|PROBE_BINARY|launchProbe|setupP10/;
const CAPTURE_BROWSER_USE = /helpers\/auth-browser/;
const DEVICE_SPEC = /^(phase-12-.*|phase-14-owner-only)\.spec\.ts$/;

export const SKIP_REASONS = {
  live: "spends real money on the owner's Claude login (opt-in only)",
  packaged: "needs the packaged app (node scripts/package.mjs on a clean tree)",
  device: "boots real simulators or emulators (the device lane)",
  perf: "perf budgets need a quiet machine (the perf lane)",
  captureBrowser: "needs the capture browser in e2e/.browsers",
};

/** Why the dev build cannot run this spec here, or null when it can. */
export function unrunnableReason(name, source, { captureBrowserInstalled }) {
  if (name.startsWith("live-")) return SKIP_REASONS.live;
  if (/-perf\.spec\.ts$/.test(name)) return SKIP_REASONS.perf;
  if (DEVICE_SPEC.test(name)) return SKIP_REASONS.device;
  if (name.includes("packaged") || PACKAGED_USE.test(source)) return SKIP_REASONS.packaged;
  if (!captureBrowserInstalled && CAPTURE_BROWSER_USE.test(source))
    return SKIP_REASONS.captureBrowser;
  return null;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The token as a whole word of a spec (a test id is never part of a longer one). */
const wordOf = (token) => new RegExp(`(?<![\\w$-])${escapeRegExp(token)}(?![\\w$-])`);

const matchAll = (re, text) => [...text.matchAll(re)].map((m) => m[1]);

/** The changed lines of a unified diff (added and removed), without the `+++`/`---` headers. */
export function changedLines(patch) {
  return patch
    .split("\n")
    .filter(
      (l) =>
        (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"),
    )
    .map((l) => l.slice(1))
    .join("\n");
}

/**
 * The tokens a changed source file is known by in the specs: its test ids and exported names.
 * `source`: the file now (null when deleted); `patch`: its diff against the base.
 */
export function tokensOf(path, source, patch) {
  const css = path.endsWith(".css");
  const text = css || source === null ? changedLines(patch ?? "") : source;
  const ids = matchAll(TEST_ID, text).filter((t) => t.length >= TOKEN_MIN);
  const names = css ? [] : matchAll(EXPORTED, text).filter((t) => t.length >= EXPORT_MIN);
  return [...new Set([...ids, ...names])];
}

/**
 * @param {object} input
 * @param {Array<{path: string, source: string|null, patch: string|null}>} input.changed
 * @param {Array<{name: string, source: string}>} input.specs every `e2e/*.spec.ts`, by file name
 * @param {boolean} input.captureBrowserInstalled
 * @param {number} [input.max]
 */
export function selectSpecs({ changed, specs, captureBrowserInstalled, max = MAX_SPECS }) {
  const known = new Map(specs.map((s) => [s.name, s]));
  /** spec name → { score, reasons } */
  const hits = new Map();
  const hit = (name, score, reason) => {
    const h = hits.get(name) ?? { score: 0, reasons: [] };
    h.score += score;
    if (!h.reasons.includes(reason)) h.reasons.push(reason);
    hits.set(name, h);
  };
  const ignored = [];
  const generic = [];

  /** The specs naming `token` (as a whole word), unless too many do. */
  const specsNaming = (token) => {
    const re = wordOf(token);
    const named = specs.filter((s) => re.test(s.source)).map((s) => s.name);
    if (named.length > GENERIC_MAX) {
      if (!generic.includes(token)) generic.push(token);
      return [];
    }
    return named;
  };

  for (const file of changed) {
    const spec = SPEC_FILE.exec(file.path);
    if (spec !== null) {
      if (known.has(spec[1])) hit(spec[1], 1000, "spec changed");
      continue;
    }
    const helper = HELPER_FILE.exec(file.path);
    if (helper !== null) {
      const re = new RegExp(`helpers/${escapeRegExp(helper[1])}["'.]`);
      for (const s of specs)
        if (re.test(s.source)) hit(s.name, 100, `imports helpers/${helper[1]}`);
      continue;
    }
    const fixture = FIXTURE_FILE.exec(file.path);
    if (fixture !== null) {
      const token = fixture[1];
      if (token.length >= EXPORT_MIN)
        for (const name of specsNaming(token)) hit(name, 10, `names fixture ${token}`);
      continue;
    }
    if (!isSourcePath(file.path)) {
      ignored.push(file.path);
      continue;
    }
    for (const token of tokensOf(file.path, file.source, file.patch)) {
      for (const name of specsNaming(token)) hit(name, 1, `names ${token}`);
    }
  }

  const ranked = [...hits.entries()].sort(
    (a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]),
  );
  const run = [];
  const skipped = [];
  const dropped = [];
  for (const [name, h] of ranked) {
    const reason = unrunnableReason(name, known.get(name)?.source ?? "", {
      captureBrowserInstalled,
    });
    if (reason !== null) skipped.push({ name, reason, why: h.reasons });
    else if (run.length < max) run.push({ name, why: h.reasons });
    else dropped.push({ name, why: h.reasons });
  }
  const smoke = run.length === 0;
  if (smoke) {
    for (const name of SMOKE_SPECS)
      if (known.has(name)) run.push({ name, why: ["smoke set (nothing else to run)"] });
  }
  return { run, skipped, dropped, smoke, generic, ignored, max };
}

/** Human notes for the report: what was not run, and why. */
export function selectionNotes(selection) {
  const notes = [];
  if (selection.smoke) {
    notes.push(
      selection.skipped.length > 0
        ? "Every affected spec needs something the dev build cannot give here; ran the smoke set instead."
        : "No spec maps to this change; ran the smoke set.",
    );
  }
  for (const s of selection.skipped) notes.push(`Not run: ${s.name}: ${s.reason}.`);
  if (selection.dropped.length > 0) {
    notes.push(
      `Not run (over the ${selection.max}-spec cap): ${selection.dropped.map((d) => d.name).join(", ")}.`,
    );
  }
  return notes;
}
