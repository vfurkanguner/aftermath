// Test selection for the board's Test column (`scripts/board-e2e.mjs`): which e2e tests a card's
// change can affect. Pure: the caller reads git and the files; this only decides.
//
// The unit is a test (`test("…", …)` block), not a spec file:
// - a changed spec (`e2e/<name>.spec.ts`) runs the tests whose lines changed; a change outside
//   every test (imports, helpers, hooks), or a spec with no diff (new, untracked), runs it whole;
// - a changed e2e helper (`e2e/helpers/<x>.ts`) runs the tests that use what changed in it
//   (`changedNamesOf`), through the helpers that wrap it (`helperUsers`); a hook using it runs the
//   spec whole. Unknown what changed (no diff, a changed top-level call): its importers, whole.
//   A changed declaration more than `SHARED_HELPER_SPECS` specs reach (launch, seed, a fake
//   issuer) does not run them all: the smoke set runs, and the tests naming what its changed lines
//   name (`changedPartTokens`: an env variable, an option, a test id);
// - a changed e2e fixture runs the tests that name its file;
// - a changed shared UI component (`apps/web/src/components/ui/**`) runs the tests of the screens
//   that render what changed in it: every file of the web app that imports it (or a ui component
//   wrapping it) renders `<Name …>` somewhere, and the test ids on those elements select the tests
//   that name them (`renderSites`); plus the UI audit spec (`AUDIT_SPEC`), whole. Entries added to
//   a literal table only looked up (a new icon name and glyph), imports and comments change no
//   component; variants only added to its `cva(…)` table (`addedVariants`) select only the
//   elements asking for one (`size="row"`). Entries, imports and comments alone: then
//   only the UI audit. A changed design token (a `--name:` line of the web app's CSS) runs the UI
//   audit;
// - a change to the iPhone app (`apps/ios/**`) runs its simulator e2e (`IOS_APP_SPEC`) whole, in
//   the device lane; the `e2e/ios/*` specs are selected only that way or by their own change;
// - a changed source file (apps/*, packages/*) runs the tests that name one of its test ids
//   (`data-testid="…"`, `testId="…"`), exported names (components, copy constants) or, on its
//   changed lines, copy strings. For CSS only the changed lines count: a stylesheet names every
//   test id of the app.
// A name is mapped to tests like this: a test naming it is selected; a function of the spec's own
// (outside every test) naming it selects the tests that call that function; a hook or another
// top-level statement naming it (`beforeAll`, …) runs the spec whole. A serial spec always runs
// whole (its tests build on each other).
// A name that more than `GENERIC_SPECS` specs name, or that a shared helper names, is generic: it
// says nothing about this change and never selects on its own.
// The runnable specs are ranked (changed spec, then helpers, then shared components, then the
// most names). A spec the change pins by structure (a changed spec, a helper it imports, a shared
// component it renders, the UI audit) always runs; the ones picked by name only fill the run up to
// `max` specs, and the rest are listed as dropped. Specs the dev build cannot run (packaged app,
// devices, perf budgets, the live Claude spec, the capture browser when absent) are never run: each
// is listed with its reason. Nothing mapped: the smoke set, whole. The report says how many tests
// of the suite run (`suite`), and when that is over `OVER_SHARE` (60 %) of it, says so.
//
// Two tiers (owner 2026-12-15): a card passes on its affected tests within about 15 min
// (`CARD_TEST_BUDGET` tests). Over it, the run is capped (`capToBudget`): the specs pinned by
// structure (those that import the changed modules) first, then the ones picked by name, then the
// smoke set, always; the report says what was cut (`budget`, `budgetNote`). A card's run never
// takes the whole-suite slot (`wholeSuiteSlotReasons`): the whole suite runs on main after merges.
//
// The whole suite runs only for a stated reason (`wholeSuiteReasons`): a true global input, which
// every test runs through: the e2e runner (`e2e/run.mjs`), the Playwright config, the global setup
// and teardown, or the app's boot path (the desktop main process and preload, the server's entry
// and boot) when lines of it are removed or rewritten; a boot file changed by additions only (a new
// route, a new IPC handler) is not, and the report says so (`narrowed`). Then every runnable spec
// runs whole, with no cap, and the reasons are the report's first note; the board shows them on
// the card (`wholeSuiteSlotReasons`); only the nightly and main's batch do. A selection over
// `OVER_SHARE` names the changed files that bring the most tests in (`triggers`). Specs the dev
// build cannot run stay skipped. A helper, however many specs import it, runs its importers' tests
// that use what changed, up to the budget (owner 2026-12-09: affected tests only).
// A change to e2e/quarantine.json runs the tests it puts on or takes off the list.

import { OS_NAMES, platformSkipReason, specPlatform } from "../../e2e/helpers/platforms.mjs";
import { QUARANTINE_FILE } from "./quarantine.mjs";

/** At most this many specs run for one card. */
export const MAX_SPECS = 8;
/** A name that more specs than this name is too common to point at a change. */
export const GENERIC_SPECS = 3;
/** Shorter tokens are ignored (`id`, `row`, …). */
const TOKEN_MIN = 4;
/** Exported names shorter than this are ignored (`App`, `run`, …). */
const EXPORT_MIN = 6;
/** A copy string on a changed line: at least this long, with a space (a sentence, not a key). */
const COPY_MIN = 12;
/** How many levels of a spec's own helpers a name is followed through to its tests. */
const NAME_DEPTH = 3;
/** A selection over this share of the suite's tests runs, and the report says so. */
export const OVER_SHARE = 0.6;
/**
 * Two tiers (2026-12-15, owner): a card's Test stage runs only its affected tests, within about
 * `CARD_BUDGET_MS`; the whole suite runs on main after merges (the main batch). The budget in tests
 * comes from the board's measured pace: the auth URL card's 933 affected tests were about 3 h of a
 * run, some `CARD_TEST_MS` each. A run's install and build come on top, within the board's own limit.
 */
export const CARD_BUDGET_MS = 15 * 60_000;
export const CARD_TEST_MS = 12_000;
export const CARD_TEST_BUDGET = Math.floor(CARD_BUDGET_MS / CARD_TEST_MS);
/** The env that overrides the card's budget in tests (a positive integer; else `CARD_TEST_BUDGET`). */
export const CARD_TEST_BUDGET_ENV = "E2E_CARD_TEST_BUDGET";

/** The card's budget in tests: the env's when it is a positive integer, else `CARD_TEST_BUDGET`. */
export function cardTestBudgetOf(env) {
  const raw = env?.[CARD_TEST_BUDGET_ENV];
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isInteger(n) && n > 0 ? n : CARD_TEST_BUDGET;
}
/** The UI audit: every screen at three sizes, against the accepted findings. */
export const AUDIT_SPEC = "phase-10-audit.spec.ts";
/** The web app's sources, the shared UI components among them. */
const WEB_SRC = "apps/web/src/";
const UI_DIR = `${WEB_SRC}components/ui/`;
const UI_COMPONENT = /^apps\/web\/src\/components\/ui\/.+\.(tsx?|mts)$/;
const WEB_CSS = /^apps\/web\/src\/.+\.css$/;
/** A design token's declaration (`--color-x: …`) on a changed line of the web app's CSS. */
const TOKEN_LINE = /^\s*(--[A-Za-z][\w-]*)\s*:/;
/** The e2e harness itself: every test runs through these. */
const HARNESS_FILES = new Map([
  ["e2e/run.mjs", "the e2e runner (e2e/run.mjs)"],
  ["e2e/playwright.config.ts", "the Playwright config"],
  ["e2e/helpers/global-setup.ts", "the suite's global setup"],
  ["e2e/helpers/global-teardown.ts", "the suite's global teardown"],
]);
/** The app's boot path: every test starts the app through it. */
const BOOT_FILES = new Map([
  ["apps/desktop/src/main.ts", "the desktop main process"],
  ["apps/desktop/src/preload.ts", "the desktop preload"],
  ["apps/desktop/src/server-process.ts", "the desktop's server start"],
  ["apps/desktop/src/window.ts", "the desktop window"],
  ["packages/server/src/main.ts", "the server entry"],
  ["packages/server/src/boot.ts", "the server boot"],
  ["packages/server/src/http.ts", "the server's HTTP entry"],
]);

/**
 * Why the change needs the whole suite (empty: it does not). Each reason names the file and what
 * it is; the caller puts them in the report.
 *
 * A boot file changed by additions only (`isAdditiveChange`: a new handler layer, a new IPC
 * handler, its import; no line of the boot path removed or rewritten) is no reason (2026-12-13:
 * a UI card registering its one new route queued 70 min behind other whole-suite runs): the
 * existing boot path runs as before, and every test the change selects boots through it, so a boot
 * that breaks still fails the run. Those files are listed by `additiveBootNotes`.
 */
export function wholeSuiteReasons(changed) {
  const reasons = [];
  for (const { path, patch, source } of changed) {
    const harness = HARNESS_FILES.get(path);
    if (harness !== undefined) {
      reasons.push(`${path} changed: ${harness}, a global input of every test`);
      continue;
    }
    const boot = BOOT_FILES.get(path);
    if (boot !== undefined && !isAdditiveChange(patch, source))
      reasons.push(
        `${path} changed: ${boot}, the app's boot path (more than a new import, registration or new function)`,
      );
  }
  return reasons;
}

/** The report's notes on the boot files changed by registrations only (not a whole-suite reason). */
export function additiveBootNotes(changed) {
  const notes = [];
  for (const { path, patch, source } of changed) {
    const boot = BOOT_FILES.get(path);
    if (boot !== undefined && isAdditiveChange(patch, source))
      notes.push(
        `${path} (${boot}) changed by additions only (new imports, registrations or new functions; no line of the boot path removed or rewritten): not a whole-suite reason; every selected test boots through it`,
      );
  }
  return notes;
}

const BLANK_OR_COMMENT = /^\s*(?:$|\/\/|\/\*|\*)/;
/** A whole import statement on one line (`import { a, b } from "x";`, `import "x";`). */
const IMPORT_LINE = /^\s*import\b.*["'][^"']+["'];?\s*$/;
/**
 * A removed line that held no code: blank, a `//` comment, or a block comment closed on the same
 * line with nothing after it (review of 2026-12-13: ` * scale` or `/* x *\/ doThing();` may be code).
 */
const NO_CODE_LINE = /^\s*(?:$|\/\/.*$|\/\*(?:(?!\*\/).)*\*\/\s*$)/;
/**
 * The registrations a boot file may gain without a whole-suite run (review of 2026-12-13: any other
 * added statement, such as a global middleware or an early return, may change the boot of every
 * screen): a handler layer in the server's list (`xHandlersLayer.pipe(…),`, `makeXHandlers().pipe(…),`),
 * an IPC install call in the desktop main process (`installXIpc(win);`), a preload bridge entry
 * that only forwards to the main process (`name: (…) => ipcRenderer.invoke(…),`).
 */
const REGISTRATION_LINES = [
  /^\s*(?:[a-z][\w$]*HandlersLayer|make[A-Z][\w$]*Handlers\(\))(?:\.pipe\(.*\))?,\s*$/,
  /^\s*install[A-Z][\w$]*Ipc\(\s*[\w$]*\s*\);\s*$/,
  /^\s*[A-Za-z_$][\w$]*\s*:\s*\([^)]*\)(?:\s*:\s*[^=]+?)?\s*=>\s*ipcRenderer\.(?:invoke|send)\([^;]*\),?\s*$/,
];
/** A new top-level declaration that runs nothing when the module loads: a function, or a literal constant. */
const INERT_DECLARATION = [
  /^(?:export\s+)?(?:async\s+)?function\b/,
  /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*(?:\s*:[^=]+)?\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>/,
  /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*=\s*(?:"[^"]*"|'[^']*'|-?\d+(?:\.\d+)?|true|false);\s*$/,
];

/**
 * Whether a boot file's diff only adds what cannot change its existing boot path: every removed
 * line holds no code or is a one-line import (an import rewritten to name one more binding), and
 * every added line is blank, a comment, part of an import, a registration (`REGISTRATION_LINES`), or
 * part of a wholly new function or literal constant (`INERT_DECLARATION`, reached only through a
 * registration). `source`: the file now, to place the added lines (null: only the line kinds count).
 * Unknown (no diff: a new or deleted file) is not additive.
 */
export function isAdditiveChange(patch, source = null) {
  if (patch === null || patch === undefined) return false;
  const hunks = hunksOf(patch);
  if (!hunks.some((h) => h.added.length > 0 || h.removed.length > 0)) return false;
  if (!hunks.every((h) => h.removed.every((l) => NO_CODE_LINE.test(l) || IMPORT_LINE.test(l)))) return false;
  const statements = typeof source === "string" && source !== "" ? topStatementsOf(source) : [];
  const addedAt = new Set();
  for (const h of hunks) for (let i = 0; i < h.added.length; i++) addedAt.add(h.start + i);
  const at = (line) => statements.find((s) => line >= s.first && line <= s.last) ?? null;
  /** A top-level statement every line of which this diff added, and that runs nothing on load. */
  const newInert = (s) => {
    if (s.kind !== "declaration" || !INERT_DECLARATION.some((re) => re.test(s.text.split("\n")[0]))) return false;
    for (let n = s.first; n <= s.last; n++) if (!addedAt.has(n)) return false;
    return true;
  };
  return hunks.every((h) =>
    h.added.every((l, i) => {
      if (BLANK_OR_COMMENT.test(l) || IMPORT_LINE.test(l) || REGISTRATION_LINES.some((re) => re.test(l))) return true;
      const s = at(h.start + i);
      return s !== null && (s.kind === "import" || newInert(s));
    }),
  );
}

// ---------------------------------------------------------------- what a module's diff changes

/** A top-level declaration: `export default function X`, `const X =`, `class X`, `type X`, … */
const TOP_DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)|(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)|(?:type|interface|enum)\s+([A-Za-z_$][\w$]*))/;
/** A top-level `const` holding a literal table (`const X: T = {` / `= [`): data, not code. */
const TABLE_START = /^(?:export\s+)?const\s+[A-Za-z_$][\w$]*\b[^=]*=\s*[[{]\s*$/;
/** One entry of a literal table: `key: Value,`, `"key": a.b,` or `"value",`. */
const TABLE_ENTRY = /^\s*(?:(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*')\s*:\s*[A-Za-z_$][\w$.]*|"[^"]*"|'[^']*')\s*,?\s*$/;

/**
 * The top-level statements of a module: `{ name, exported, first, last, text }` (lines 1-based,
 * inclusive); `name` null for one that declares nothing (an import, a call), `kind` "import" for an
 * import, `table` when it is a `const` holding a literal table.
 */
export function topStatementsOf(source) {
  const lines = source.split("\n");
  const out = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const starts = /^\S/.test(line) && !/^[)}\];]/.test(line) && !BLANK_OR_COMMENT.test(line);
    if (starts) {
      const d = TOP_DECLARATION.exec(line);
      current = {
        name: d === null ? null : (d[1] ?? d[2] ?? d[3] ?? d[4]),
        exported: /^export\b/.test(line),
        kind: /^import\b/.test(line) ? "import" : d === null ? "statement" : "declaration",
        table: TABLE_START.test(line),
        first: i + 1,
        last: i + 1,
        text: "",
      };
      out.push(current);
    }
    if (current !== null) {
      current.text += `${line}\n`;
      if (!BLANK_OR_COMMENT.test(line)) current.last = i + 1;
    }
  }
  return out;
}

/** The hunks of a unified diff: `{ start, count, added: string[], removed: string[] }` (new side). */
function hunksOf(patch) {
  const hunks = [];
  let current = null;
  for (const line of patch.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m !== null) {
      current = { start: Number(m[1]), count: m[2] === undefined ? 1 : Number(m[2]), added: [], removed: [] };
      hunks.push(current);
    } else if (current !== null && line.startsWith("+") && !line.startsWith("+++")) current.added.push(line.slice(1));
    else if (current !== null && line.startsWith("-") && !line.startsWith("---")) current.removed.push(line.slice(1));
  }
  return hunks;
}

/**
 * The names a module's diff changes: the top-level declarations whose lines it touches, and every
 * declaration of the module using one of those (followed to a fixpoint: a component calling a
 * changed function is changed), and the names declared on removed lines (an export renamed or
 * deleted: its callers still name it). Not changed: added imports, comments, and entries added to a
 * literal table the module only looks up (a new icon name, a new glyph; `onlyLookedUp`): what used
 * the module before never looks them up, and what does is in the change itself. A table that is
 * iterated renders its new entry: changed. Null: unknown, treat every name as changed (no diff, a
 * deleted file, or a changed statement that declares nothing, such as a top-level call).
 */
export function changedNamesOf(source, patch, { follow = true } = {}) {
  if (source === null || source === undefined || patch === null || patch === undefined) return null;
  const statements = topStatementsOf(source);
  const at = (line) => statements.find((s) => line >= s.first && line <= s.last) ?? null;
  const changed = new Set();
  for (const h of hunksOf(patch)) {
    // Review of 2026-12-13: a declaration on a removed line (an export renamed or deleted) is
    // changed too, under its old name, so the callers that still use it are selected.
    for (const l of h.removed) {
      const d = TOP_DECLARATION.exec(l);
      if (d !== null) changed.add(d[1] ?? d[2] ?? d[3] ?? d[4]);
      for (const m of l.matchAll(/\bexport\s*\{([^}]*)\}/g))
        for (const part of m[1].split(","))
          for (const n of part.trim().split(/\s+as\s+/)) if (/^[A-Za-z_$][\w$]*$/.test(n)) changed.add(n);
    }
    const lines = h.count === 0 ? [Math.max(1, h.start)] : Array.from({ length: h.count }, (_, i) => h.start + i);
    const owners = lines.map(at);
    // Only added: imports, comments, or entries of a literal table it does not otherwise touch and
    // that the module only looks up.
    const inert =
      h.removed.length === 0 &&
      h.added.every(
        (l, i) =>
          BLANK_OR_COMMENT.test(l) ||
          IMPORT_LINE.test(l) ||
          (TABLE_ENTRY.test(l) &&
            owners[i] !== null &&
            owners[i].table &&
            lines[i] !== owners[i].first &&
            onlyLookedUp(owners[i], statements)),
      );
    if (inert) continue;
    for (let i = 0; i < lines.length; i++) {
      const s = owners[i];
      // Between statements (a blank or comment line), or an import: changes no code.
      if (s === null || s.kind === "import") {
        const text = h.count === 0 ? (h.removed.find((l) => !BLANK_OR_COMMENT.test(l)) ?? "") : h.added[i] ?? "";
        if (BLANK_OR_COMMENT.test(text) || IMPORT_LINE.test(text) || s?.kind === "import") continue;
        // Whole top-level declarations deleted: their names (added above) are what changed.
        if (h.count === 0 && removedWholeDeclarations(h.removed)) continue;
        return null;
      }
      if (s.name === null) return null;
      changed.add(s.name);
    }
  }
  // `follow: false`: only the declarations the diff touches itself.
  if (!follow) return [...changed];
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of statements) {
      if (s.name === null || changed.has(s.name)) continue;
      if ([...changed].some((n) => wordOf(n).test(s.text))) {
        changed.add(s.name);
        grew = true;
      }
    }
  }
  return [...changed];
}

/**
 * Whether a literal table is only looked up in its module (`X[key]`, `X?.[key]`, a membership test
 * such as `X.includes(key)`) or named as a type (`typeof X`), and is used there at least once: then a new entry changes nothing that used
 * it before. A table that is iterated (`X.map`, `Object.keys(X)`, `...X`, `for (… of X)`) or passed
 * on renders its new entry, so the entry changes it (review of 2026-12-14: a new tab added to
 * `TABS` changed no name, and the screens rendering the tab bar were skipped). One used nowhere
 * in its module is used elsewhere, unseen here: changed.
 */
function onlyLookedUp(table, statements) {
  if (table.name === null) return false;
  const name = escapeRegExp(table.name);
  // Not a property of something else (`a.X`), but a spread (`...X`) is a use.
  const use = new RegExp(`(?<![\\w$])(?<!(?<!\\.\\.)\\.)${name}(?![\\w$])`, "g");
  // A key lookup (`X[k]`, `X?.[k]`), or a membership test, also through a cast
  // (`X.includes(k)`, `(X as readonly string[]).includes(k)`, `.has`, `.indexOf`): main red
  // 2026-12-15, `isIconName`'s `.includes` made a new icon name select every screen with an icon.
  // The cast counts only when it closes a paren opened right before the name, and its type has no
  // comma: `pick(X as any, other).includes(k)` passes X on, it is no lookup of X.
  const access = `\\s*(?:\\?\\.\\s*\\[|\\[|(?:\\?\\.|\\.)\\s*(?:includes|has|indexOf)\\s*\\()`;
  const lookup = new RegExp(`^${name}${access}`);
  const castLookup = new RegExp(`^${name}\\s+(?:as|satisfies)\\s+[^(),]*?\\)${access}`);
  // A grouping paren, not a call's: `toList(X as Foo).has(k)` passes X to toList.
  const opensParen = (before) => {
    if (!/\(\s*$/.test(before)) return false;
    const callee = before.match(/([\w$]+|[)\]])\s*\(\s*$/);
    return callee === null || /^(?:return|typeof|void|await|yield|in|of|case|else|do)$/.test(callee[1]);
  };
  const typeOf = /\btypeof\s+$/;
  let uses = 0;
  for (const s of statements) {
    if (s === table || s.kind === "import") continue;
    const code = s.text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
    for (const m of code.matchAll(use)) {
      uses++;
      const after = code.slice(m.index);
      const before = code.slice(0, m.index);
      const looked = lookup.test(after) || (castLookup.test(after) && opensParen(before));
      if (!looked && !typeOf.test(before)) return false;
    }
  }
  return uses > 0;
}

/**
 * Whether removed lines are whole top-level declarations (and blanks, comments, imports): each
 * statement starts at column 0 with a declaration or an `export { … }` list, and any other line is
 * indented (its body) or closes it.
 */
function removedWholeDeclarations(removed) {
  const code = removed.filter((l) => !BLANK_OR_COMMENT.test(l));
  if (code.length === 0 || !/^\S/.test(code[0])) return false;
  return code.every(
    (l) => !/^\S/.test(l) || /^[)}\];]/.test(l) || TOP_DECLARATION.test(l) || IMPORT_LINE.test(l) || /^export\s*\{/.test(l),
  );
}

/** The top-level declarations of a module that use one of `seeds`, followed to a fixpoint. */
export function declarationsUsing(source, seeds) {
  const statements = topStatementsOf(source);
  const names = new Set(seeds);
  const out = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of statements) {
      if (s.name === null || names.has(s.name)) continue;
      if ([...names].some((n) => wordOf(n).test(s.text))) {
        names.add(s.name);
        out.add(s.name);
        grew = true;
      }
    }
  }
  return [...out];
}

/**
 * A changed helper name more specs than this use is shared plumbing (launching the app, seeding,
 * a fake issuer): its users are not all re-run, only the smoke set and the specs naming what the
 * changed lines name (`changedPartTokens`).
 */
export const SHARED_HELPER_SPECS = MAX_SPECS;
/** How many users of a shared declaration the smoke set does not reach run it (the cheapest, direct callers first). */
export const SHARED_SAMPLE_SPECS = 3;
/** A token of a shared helper's changed lines that more than this share of its users name is too common to select by. */
const CHANGED_PART_SHARE = 0.25;
const JS_WORDS = new Set(
  "await async break case catch class const continue default delete else export extends false finally function import return static super switch this throw true try typeof undefined void while with yield null process page expect test".split(" "),
);

/**
 * What a helper's diff touches, as the specs would name it: the identifiers, keys and string
 * values (an env variable, an option, a test id) on its changed lines, comments left out, and not
 * the changed declarations' own names (`exclude`: every user names those).
 */
export function changedPartTokens(patch, exclude = []) {
  const out = [];
  const add = (t) => {
    if (t.length >= TOKEN_MIN && !JS_WORDS.has(t) && !exclude.includes(t) && !out.includes(t)) out.push(t);
  };
  for (const raw of changedLines(patch ?? "").split("\n")) {
    if (BLANK_OR_COMMENT.test(raw)) continue;
    const line = raw.replace(/\/\/.*$|\/\*.*?\*\//g, "");
    for (const m of line.matchAll(STRING_LITERAL)) {
      const s = m[1] ?? m[2];
      if (/^[A-Za-z][\w:.-]*$/.test(s)) add(s);
    }
    // Not a method or property (`.click`, `.env`): an identifier or a key.
    for (const m of line.replace(STRING_LITERAL, " ").matchAll(/(?<![\w$.-])[A-Za-z_$][\w$]*(?![\w$-])/g)) add(m[0]);
  }
  return out;
}

const HELPER_EXT = /\.(ts|mts|mjs|js|cjs)$/;

/**
 * The e2e helper modules whose names changed: the changed helper (`module`, its path under
 * `e2e/helpers/` without extension) with `changedNames`, and every helper that imports one of them
 * (`./module`) and uses a changed name, with its declarations that do. Module → names.
 */
export function helperUsers(module, changedNames, helpers) {
  const affected = new Map([[module, new Set(changedNames)]]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const h of helpers) {
      const own = h.name.replace(HELPER_EXT, "");
      for (const [m, names] of [...affected]) {
        if (m === own || names.size === 0) continue;
        const base = m.slice(m.lastIndexOf("/") + 1);
        if (!new RegExp(`["']\\./${escapeRegExp(base)}(?:\\.[cm]?[jt]s)?["']`).test(h.source)) continue;
        const using = declarationsUsing(h.source, [...names]).filter((n) => !names.has(n));
        const set = affected.get(own) ?? new Set();
        const before = set.size;
        for (const n of using) set.add(n);
        if (set.size > before) {
          affected.set(own, set);
          grew = true;
        }
      }
    }
  }
  return affected;
}

// ---------------------------------------------------------------- shared UI components

const IMPORT_FROM = /\b(?:import|export)\s[^;'"]*?\bfrom\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
const MODULE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"];

/** `a/b/../c` → `a/c` (posix, no leading slash). */
function normalizePath(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** The web app file an import names (`@/…` is `apps/web/src/…`), or null for a package. */
function resolveImport(from, spec, paths) {
  let base;
  if (spec.startsWith("@/")) base = `${WEB_SRC}${spec.slice(2)}`;
  else if (spec.startsWith("./") || spec.startsWith("../"))
    base = normalizePath(`${from.slice(0, from.lastIndexOf("/") + 1)}${spec}`);
  else return null;
  for (const ext of MODULE_EXTENSIONS) if (paths.has(base + ext)) return base + ext;
  return null;
}

/** The component names a module exports (capitalised): `export function X`, `export { X, Y as Z }`. */
function componentNamesOf(source) {
  const names = matchAll(EXPORTED, source);
  for (const m of source.matchAll(/\bexport\s*\{([^}]*)\}/g))
    for (const part of m[1].split(",")) names.push(part.trim().split(/\s+as\s+/).pop() ?? "");
  return [...new Set(names.filter((n) => /^[A-Z]\w*$/.test(n)))];
}

/** The opening tag (`<Name …>`, attributes included) that starts at `at`. */
function openingTagAt(source, at) {
  const limit = Math.min(source.length, at + 4000);
  let depth = 0;
  for (let i = at + 1; i < limit; i++) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") i = skipString(source, i, c) - 1;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return source.slice(at, i + 1);
  }
  return source.slice(at, limit);
}

/**
 * Where the web app renders a shared UI component: `{ id, name, file }` for each test id on a
 * `<Name …>` element (`name` one of its exports) in a file that imports it. A ui component that
 * wraps it (another file of `components/ui/` importing it) counts as it: its render sites too.
 * `sources`: the web app's files (`apps/web/src/**`); `path`/`source`: the changed component.
 * `changedNames` (`changedNamesOf`): only these of its names changed, so only their render sites
 * count, and only a ui component using one of them wraps it; null: every name.
 */
export function renderSites(path, source, sources, changedNames = null) {
  const byPath = new Map(sources.map((s) => [s.path, s.source]));
  if (source !== null) byPath.set(path, source);
  const paths = new Set(byPath.keys());
  const importsOf = new Map();
  for (const [p, src] of byPath) {
    const set = new Set();
    for (const m of src.matchAll(IMPORT_FROM)) {
      const to = resolveImport(p, m[1] ?? m[2], paths);
      if (to !== null) set.add(to);
    }
    importsOf.set(p, set);
  }
  /** The names of a component (in the set) that count: the changed component's changed ones only. */
  const namesOf = (p) => {
    const all = componentNamesOf(byPath.get(p) ?? "");
    return p === path && changedNames !== null ? all.filter((n) => changedNames.includes(n)) : all;
  };
  /** Whether `src` uses one of the names of `p` that count (any, when all count). */
  const usesNamesOf = (p, src) =>
    p !== path || changedNames === null || changedNames.some((n) => wordOf(n).test(src));
  // The component and the ui components wrapping it, however deep.
  const components = new Set([path]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [p, imports] of importsOf) {
      if (components.has(p) || !p.startsWith(UI_DIR)) continue;
      if ([...imports].some((i) => components.has(i) && usesNamesOf(i, byPath.get(p) ?? ""))) {
        components.add(p);
        grew = true;
      }
    }
  }
  const sites = [];
  const seen = new Set();
  for (const [p, src] of byPath) {
    const used = [...importsOf.get(p)].filter((i) => components.has(i));
    if (used.length === 0) continue;
    const names = new Set(used.flatMap((i) => namesOf(i)));
    for (const name of names) {
      for (const m of src.matchAll(new RegExp(`<${escapeRegExp(name)}(?![\\w$.-])`, "g"))) {
        for (const id of matchAll(TEST_ID, openingTagAt(src, m.index))) {
          if (id.length < TOKEN_MIN || seen.has(id)) continue;
          seen.add(id);
          sites.push({ id, name, file: p, tag: openingTagAt(src, m.index) });
        }
      }
    }
  }
  return sites;
}

/** One variant of a `cva(…)` table: `row: "h-7 …",` (its key, its class string). */
const VARIANT_ENTRY = /^\s*(?:([A-Za-z_$][\w$-]*)|"([^"]+)"|'([^']+)')\s*:\s*(?:"[^"]*"|'[^']*'|`[^`$]*`)\s*,?\s*$/;

/**
 * The variants a shared UI component's diff only adds to its `cva(…)` table (`size: { row: "…" }`),
 * or null when it changes anything else. A new variant renders only where an element asks for it
 * (`<Button size="row">`): what rendered before is unchanged (2026-12-15: a new Button size
 * selected 187 tests, every screen with a button).
 */
export function addedVariants(source, patch) {
  if (source === null || source === undefined || patch === null || patch === undefined) return null;
  const statements = topStatementsOf(source);
  const keys = [];
  const hunks = hunksOf(patch);
  if (hunks.length === 0) return null;
  for (const h of hunks) {
    if (h.removed.some((l) => !BLANK_OR_COMMENT.test(l))) return null;
    for (let i = 0; i < h.added.length; i++) {
      const l = h.added[i];
      if (BLANK_OR_COMMENT.test(l)) continue;
      const m = VARIANT_ENTRY.exec(l);
      const line = h.start + i;
      const owner = statements.find((s) => line > s.first && line <= s.last);
      if (m === null || owner === undefined || !/\bcva\s*\(/.test(owner.text)) return null;
      // Review of 2026-12-15: only an entry of `variants: { <dimension>: { … } }` is a new
      // variant. One added to `defaultVariants` (a new default size) or `compoundVariants`, or
      // anywhere else, changes every render that does not pass that prop: a full change.
      const path = objectPathAt(owner.text.split("\n").slice(0, line - owner.first));
      if (path.length < 2 || path[path.length - 2] !== "variants" || path[path.length - 1] === null) return null;
      if (path.some((k) => k === "defaultVariants" || k === "compoundVariants")) return null;
      keys.push(m[1] ?? m[2] ?? m[3]);
    }
  }
  return keys.length === 0 ? null : keys;
}

/**
 * The keys of the objects still open after `lines` (outermost first): `variants: {` pushes
 * "variants", a `{` with no key before it (an array item, a call's argument) pushes null, and a
 * bracket closes the innermost. Strings and comments are skipped.
 */
function objectPathAt(lines) {
  const stack = [];
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, "");
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (c === '"' || c === "'" || c === "`") {
        const end = line.indexOf(c, i + 1);
        i = end === -1 ? line.length : end + 1;
        continue;
      }
      if (c === "{" || c === "[" || c === "(") {
        const key = c === "{" ? /(?:^|[{,\s])([A-Za-z_$][\w$]*|"[^"]+"|'[^']+')\s*:\s*$/.exec(line.slice(0, i)) : null;
        stack.push(key === null ? null : key[1].replace(/^["']|["']$/g, ""));
      } else if (c === "}" || c === "]" || c === ")") stack.pop();
      i++;
    }
  }
  return stack;
}

/** The design tokens (`--name`) a CSS diff declares on its changed lines. */
export function changedTokens(patch) {
  const out = [];
  for (const line of changedLines(patch ?? "").split("\n")) {
    const m = TOKEN_LINE.exec(line);
    if (m !== null && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** Whether a changed path is a shared UI component (its screens are found by `renderSites`). */
export const isUiComponentPath = (path) => UI_COMPONENT.test(path) && !UNIT_TEST.test(path);

/** When nothing maps: one quick spec that launches the dev app and checks it connects. */
export const SMOKE_SPECS = ["phase-1.spec.ts"];
/** The smoke set on a machine that cannot run `SMOKE_SPECS` (Linux: no Electron app; AFT-631). */
export const LINUX_SMOKE_SPECS = ["e2e-artifacts-untracked.spec.ts"];

/**
 * Harness 2026-12-23: the app's life cycle (boot, a restart or a kill mid-turn, a clean quit). A
 * card's selection rarely names these, so only main's whole suite checked them; when main has no
 * recent whole-suite result (`core`: why), every run adds them, so main is never left unchecked on
 * what every user hits. `tests` null: the whole spec.
 */
export const CORE_TESTS = [
  { spec: "phase-1.spec.ts", tests: null },
  { spec: "phase-2.spec.ts", tests: ["restart-mid-turn", "restart-mid-approval", "server-sigkill-mid-turn"] },
  { spec: "phase-14-hygiene.spec.ts", tests: null },
];

const SOURCE_FILE = /^(apps|packages)\/.+\.(tsx?|mts|mjs|js|css)$/;
const UNIT_TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** A spec of the suite (`e2e/<name>`) or of the iPhone app (`e2e/ios/<name>`, named `ios/<name>`). */
const SPEC_FILE = /^e2e\/((?:ios\/)?[^/]+\.spec\.ts)$/;
/**
 * Harness 2026-12-16: the iPhone app's e2e on the simulator. A change to the app (`apps/ios/**`:
 * its views, design system, AftermathKit, the extension, the project) selected nothing, so the Test
 * stage and board_run_e2e ran the smoke set and the card's simulator test and snapshots never ran.
 * Such a change runs this spec whole (it is serial), in the device lane (e2e/run.mjs).
 */
export const IOS_APP_SPEC = "ios/iphone-sim.spec.ts";
const IOS_APP_FILE = /^apps\/ios\/(?!.*\.md$)/;
/** Whether a changed path is part of the iPhone app (`IOS_APP_SPEC` drives it). */
export const isIosAppPath = (path) => IOS_APP_FILE.test(path);
/**
 * Review of AFT-544: the other `e2e/ios` specs, each written for a part of the app, run when that
 * part changes (besides `IOS_APP_SPEC`): AftermathKit's file-copy tests for AftermathKit; the
 * account tests and the Worker-URL builds for AftermathKit, the app's config and project, and its
 * sign-in screens. [spec, the paths that select it, why].
 */
export const IOS_PART_SPECS = [
  ["ios/aftermathkit-anyfile.spec.ts", /^apps\/ios\/AftermathKit\/(?!.*\.md$)/, "AftermathKit changed"],
  [
    "ios/iphone-account-sign-in.spec.ts",
    /^apps\/ios\/(?:(?:AftermathKit|Config|Aftermath\.xcodeproj)\/(?!.*\.md$)|App\/.*(?:Account|SignIn)[^/]*\.swift$)/,
    "the iPhone app's account code, config or project changed",
  ],
];
const HELPER_FILE = /^e2e\/helpers\/(.+)\.(ts|mts|mjs|js)$/;
const FIXTURE_FILE = /^e2e\/fixtures\/(?:.+\/)?([^/]+?)(\.[^./]+)?$/;

/** A source file whose test ids and exports can point at tests (not a unit test, not build output). */
const isSourcePath = (path) =>
  SOURCE_FILE.test(path) && !UNIT_TEST.test(path) && !path.includes("/dist/");

/**
 * Whether a changed path can select anything: the caller reads (or diffs) only these, so a large
 * untracked tree or a pile of deleted artifacts costs nothing.
 */
export const isRelevantPath = (path) =>
  path === QUARANTINE_FILE || SPEC_FILE.test(path) || HELPER_FILE.test(path) || FIXTURE_FILE.test(path) || isSourcePath(path);

const ENTRY_SPEC = /"spec"\s*:\s*("(?:[^"\\]|\\.)*")/;
const ENTRY_TITLE = /"title"\s*:\s*("(?:[^"\\]|\\.)*")/;

/** The quarantine entries (spec › title) on these lines of e2e/quarantine.json (one entry per line). */
function entriesOn(lines) {
  const keys = new Map();
  for (const line of lines) {
    const spec = ENTRY_SPEC.exec(line);
    const title = ENTRY_TITLE.exec(line);
    if (spec === null || title === null) continue;
    try {
      const e = { spec: JSON.parse(spec[1]), title: JSON.parse(title[1]) };
      keys.set(`${e.spec} › ${e.title}`, e);
    } catch {
      // Not a JSON string after all: not an entry.
    }
  }
  return keys;
}

/**
 * The tests a change to e2e/quarantine.json adds to or removes from the list (review of
 * 2026-12-10: such a change selected nothing, so a test taken off the list by hand went back into
 * card runs unchecked). From its diff: an entry on a removed line and not on an added one (or the
 * other way); an entry only edited (its reason, its link) is neither. No diff (a new file): every
 * entry of the file now.
 */
export function quarantineChanges(patch, source) {
  if (patch === null) return [...entriesOn(String(source ?? "").split("\n")).values()];
  const lines = patch.split("\n").filter((l) => !l.startsWith("+++") && !l.startsWith("---"));
  const added = entriesOn(lines.filter((l) => l.startsWith("+")));
  const removed = entriesOn(lines.filter((l) => l.startsWith("-")));
  return [
    ...[...added].filter(([k]) => !removed.has(k)).map(([, e]) => e),
    ...[...removed].filter(([k]) => !added.has(k)).map(([, e]) => e),
  ];
}

const TEST_ID = /\btest[Ii]d\s*[=:]\s*\{?\s*["'`]([A-Za-z][\w:.-]*)["'`]/g;
const EXPORTED =
  /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g;
/** A double- or single-quoted string on one line (no template: its text is not fixed). */
const STRING_LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;

/** Specs that launch the packaged app or its probe (as global-setup reads them), or `setupP10`. */
const PACKAGED_USE = /target:\s*"packaged"|PROBE_BINARY|launchProbe|setupP10/;
const CAPTURE_BROWSER_USE = /helpers\/auth-browser/;
const DEVICE_SPEC = /^(phase-12-.*|phase-14-owner-only)\.spec\.ts$/;
/** A spec whose tests run in order and build on each other: never a subset. */
const SERIAL_SPEC = /test\.describe\.serial\s*\(|mode:\s*["']serial["']/;
/** Whether a spec's tests run in order and build on each other (`SERIAL_SPEC`): run whole, never a subset. */
export const isSerialSpec = (source) => SERIAL_SPEC.test(source);

export const SKIP_REASONS = {
  live: "spends real money on the owner's Claude login (opt-in only)",
  packaged: "needs the packaged app (node scripts/package.mjs on a clean tree)",
  device: "boots real simulators or emulators (the device lane)",
  perf: "perf budgets need a quiet machine (the perf lane)",
  captureBrowser: "needs the capture browser in e2e/.browsers",
};

/**
 * Why the dev build cannot run this spec here, or null when it can. `os`: the machine's
 * (`process.platform`); a spec that needs another OS (`e2e/helpers/platforms.mjs`, AFT-631: on a
 * Linux runner, every Electron app spec and every Mac tool's) is never run there.
 */
export function unrunnableReason(name, source, { captureBrowserInstalled, os = process.platform }) {
  const platform = platformSkipReason(name, os);
  if (platform !== null) return platform;
  if (name.startsWith("live-")) return SKIP_REASONS.live;
  if (/-perf\.spec\.ts$/.test(name)) return SKIP_REASONS.perf;
  if (DEVICE_SPEC.test(name)) return SKIP_REASONS.device;
  if (name.includes("packaged") || PACKAGED_USE.test(source)) return SKIP_REASONS.packaged;
  if (!captureBrowserInstalled && CAPTURE_BROWSER_USE.test(source))
    return SKIP_REASONS.captureBrowser;
  return null;
}

/**
 * The report's result when this machine skipped work only another OS can prove (AFT-631 review): a
 * selected spec its OS cannot run (`skipped[].wrongOs`) or an outside check for another OS. A Linux
 * run of a Mac-only path proves nothing about the Mac app, so such a run never passes: this result
 * fails it, naming what needs a Mac, until the Test column runs on a machine that can. Null when
 * nothing was skipped for its OS (always on macOS today).
 */
export function wrongOsResult(selection, wrongOsChecks, os) {
  const specs = selection.skipped.filter((s) => s.wrongOs === true).map((s) => s.name);
  if (specs.length === 0 && wrongOsChecks.length === 0) return null;
  const osName = OS_NAMES[os] ?? os;
  const words = (oses) => oses.map((o) => OS_NAMES[o] ?? o).join(" or ");
  // Where the run must go instead: every OS a skipped spec or check names (review: never assume macOS).
  const wanted = [...new Set([...specs.flatMap((name) => specPlatform(name).os), ...wrongOsChecks.flatMap((c) => c.os)])].filter((o) => o !== os);
  const lines = [
    `This change needs tests this ${osName} machine cannot run, so this run cannot pass: run the Test column on a ${words(wanted)} machine (Board settings → Runner machines).`,
    ...specs.map((name) => `- ${name}: ${platformSkipReason(name, os)}`),
    ...wrongOsChecks.map((c) => `- ${c.title}: needs ${words(c.os)}`),
  ];
  return {
    titlePath: [`Needs another OS than ${osName}`],
    file: "e2e/helpers/platforms.mjs",
    check: true,
    status: "failed",
    attempts: [{ error: { message: lines.join("\n") } }],
  };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The token as a whole word of a text (a test id is never part of a longer one). */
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
 * The lines of the file now (1-based) a unified diff touches: each hunk's added lines, and for a
 * pure deletion the line the removed ones stood before.
 */
export function changedLineNumbers(patch) {
  const lines = new Set();
  for (const m of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) lines.add(Math.max(1, start));
    for (let i = 0; i < count; i++) lines.add(start + i);
  }
  return lines;
}

/**
 * The tokens a changed source file is known by in the specs: its test ids and exported names, and
 * the copy strings on its changed lines. `source`: the file now (null when deleted); `patch`: its
 * diff against the base (null when unknown).
 */
export function tokensOf(path, source, patch) {
  const css = path.endsWith(".css");
  const text = css || source === null ? changedLines(patch ?? "") : source;
  const ids = matchAll(TEST_ID, text).filter((t) => t.length >= TOKEN_MIN);
  const names = css
    ? []
    : changedExports(text, source === null ? null : patch).filter((t) => t.length >= EXPORT_MIN);
  const copy = css ? [] : copyStringsOf(changedLines(patch ?? ""));
  return [...new Set([...ids, ...names, ...copy])];
}

/**
 * The exported names whose own declaration the diff touches (from its `export` line to the next
 * top-level statement): a change to one constant of a large module is not a change to the error
 * classes beside it. No diff (a new file, or the changed lines themselves): every export.
 */
function changedExports(source, patch) {
  if (patch === null) return matchAll(EXPORTED, source);
  const changed = changedLineNumbers(patch);
  const lines = source.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = new RegExp(EXPORTED.source).exec(lines[i]);
    if (m === null || !/^export\b/.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !/^\S/.test(lines[end])) end++;
    // The declaration's closing line (`}`, `);`) still belongs to it.
    if (end < lines.length && /^[)}\]]/.test(lines[end])) end++;
    for (let n = i + 1; n <= end; n++) {
      if (changed.has(n)) {
        out.push(m[1]);
        break;
      }
    }
  }
  return out;
}

/** The copy strings of a text: quoted, a sentence (a space and a letter), no markup or path. */
function copyStringsOf(text) {
  const out = [];
  for (const m of text.matchAll(STRING_LITERAL)) {
    const s = (m[1] ?? m[2]).replace(/\\(.)/g, "$1");
    if (s.length >= COPY_MIN && / /.test(s) && /[A-Za-z]{3}/.test(s) && !/[<>{}/\\]/.test(s))
      out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------- test blocks

const TEST_START = /^[ \t]*test(?:\.(?:only|fail|fixme|slow))?\(\s*(["'`])/gm;
const DECLARATION =
  /^(?:export\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)/;

/** The end (exclusive) of the string literal opened by `quote` at `i` (the quote itself). */
function skipString(src, i, quote) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === quote) return j + 1;
    else if (quote === "`" && c === "$" && src[j + 1] === "{") {
      j = skipCode(src, j + 2, "}");
      // An expression that never closes: the string runs to the end (never a rescan from 0).
      if (j === -1) return src.length;
    }
    else if (c === "\n" && quote !== "`") return j;
    else j += 1;
  }
  return src.length;
}

/** Whether a `/` at `i` starts a regex literal (after an operator or bracket, not a value). */
function regexStartsAt(src, i) {
  let k = i - 1;
  while (k >= 0 && /\s/.test(src[k])) k--;
  return k < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(src[k]) || /\breturn$/.test(src.slice(0, k + 1));
}

/**
 * From `i`, inside code, the index just past the bracket `close` that ends it (strings, template
 * literals, comments and regex literals skipped); -1 when the code never closes.
 */
function skipCode(src, i, close) {
  const stack = [close];
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === '"' || c === "'" || c === "`") j = skipString(src, j, c);
    else if (c === "/" && src[j + 1] === "/") j = src.indexOf("\n", j) === -1 ? src.length : src.indexOf("\n", j);
    else if (c === "/" && src[j + 1] === "*") j = src.indexOf("*/", j + 2) === -1 ? src.length : src.indexOf("*/", j + 2) + 2;
    else if (c === "/" && regexStartsAt(src, j)) {
      let k = j + 1;
      let inClass = false;
      while (k < src.length && src[k] !== "\n") {
        if (src[k] === "\\") k += 1;
        else if (src[k] === "[") inClass = true;
        else if (src[k] === "]") inClass = false;
        else if (src[k] === "/" && !inClass) break;
        k += 1;
      }
      j = k + 1;
    } else if (c === "(" || c === "[" || c === "{") {
      stack.push(c === "(" ? ")" : c === "[" ? "]" : "}");
      j += 1;
    } else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      j += 1;
      if (stack.length === 0) return j;
    } else j += 1;
  }
  return -1;
}

/** A JS string literal's text (its quotes stripped, escapes resolved); a template's fixed prefix. */
function literalText(raw, quote) {
  let body = raw.slice(1, raw.endsWith(quote) ? -1 : undefined);
  if (quote === "`") {
    const at = body.indexOf("${");
    if (at !== -1) body = body.slice(0, at);
  }
  return body.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/g, (_, cp, u, x, c) =>
    cp !== undefined || u !== undefined || x !== undefined
      ? String.fromCodePoint(Number.parseInt(cp ?? u ?? x, 16))
      : c === "n"
        ? "\n"
        : c,
  );
}

/** The 1-based line of an index, from the offsets of the source's newlines. */
const lineAt = (newlines, index) => {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (newlines[mid] < index) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
};

/**
 * The tests of a spec: each `test("title", …)` call with its text and lines (1-based, inclusive),
 * and the spec's other text (`outside`: imports, functions, hooks), split into top-level chunks.
 * `serial`: the spec's tests build on each other. A call whose end cannot be found ends where the
 * next test starts.
 */
export function testBlocksOf(source) {
  const starts = [...source.matchAll(TEST_START)];
  const newlines = [];
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) newlines.push(i);
  const blocks = [];
  for (let n = 0; n < starts.length; n++) {
    const m = starts[n];
    const quoteAt = m.index + m[0].length - 1;
    const titleEnd = skipString(source, quoteAt, m[1]);
    const title = literalText(source.slice(quoteAt, titleEnd), m[1]);
    const open = source.indexOf("(", m.index);
    const nextStart = n + 1 < starts.length ? starts[n + 1].index : source.length;
    const closed = skipCode(source, open + 1, ")");
    const end = closed === -1 || closed > nextStart ? nextStart : closed;
    blocks.push({
      title,
      start: m.index,
      end,
      text: source.slice(m.index, end),
      firstLine: lineAt(newlines, m.index),
      lastLine: lineAt(newlines, Math.max(m.index, end - 1)),
    });
  }
  let outside = "";
  let at = 0;
  for (const b of blocks) {
    outside += `${source.slice(at, b.start)}\n`;
    at = b.end;
  }
  outside += source.slice(at);
  return { blocks, outside: topLevelChunks(outside), serial: SERIAL_SPEC.test(source) };
}

/** The spec's text outside its tests, split where a top-level statement starts: `{ name, text }`. */
function topLevelChunks(text) {
  const chunks = [];
  let current = null;
  for (const line of text.split("\n")) {
    // Comment lines (a doc comment naming a constant) use nothing: never part of a chunk.
    if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    // A closing bracket, or the `;` left after a test's call, continues the chunk before it.
    if (current === null || (/^\S/.test(line) && !/^[)}\];]/.test(line))) {
      const d = DECLARATION.exec(line);
      current = {
        name: d === null ? null : (d[1] ?? d[2]),
        imports: /^import\b/.test(line),
        text: "",
      };
      chunks.push(current);
    }
    current.text += `${line}\n`;
  }
  return chunks.filter((c) => c.text.trim() !== "");
}

// ---------------------------------------------------------------- selection

const isBlankOrComment = (line) => /^\s*(?:$|\/\/|\/\*|\*)/.test(line);

/**
 * The name the top-level declaration holding `line` (1-based) declares, or null when that
 * statement is not a declaration (an import, a hook, `test.describe(…)`, any other statement).
 */
function declarationAt(lines, line) {
  for (let i = line - 1; i >= 0; i--) {
    const text = lines[i];
    if (!/^\S/.test(text) || /^[)}\];]/.test(text) || isBlankOrComment(text)) continue;
    const d = DECLARATION.exec(text);
    return d === null ? null : (d[1] ?? d[2]);
  }
  return null;
}

/**
 * The tests of a parsed spec that use one of `seeds`: directly, or through the spec's own
 * functions and constants that use one of them (followed a few levels: a helper calling a
 * helper). `whole`: a hook or another top-level statement (not an import, not a declaration)
 * uses one of them, so it runs for every test.
 */
function testsUsing({ blocks, outside }, seeds) {
  const names = new Set(seeds);
  for (let depth = 0; depth < NAME_DEPTH; depth++) {
    const before = names.size;
    for (const chunk of outside)
      if (chunk.name !== null && [...names].some((n) => wordOf(n).test(chunk.text))) names.add(chunk.name);
    if (names.size === before) break;
  }
  const res = [...names].map(wordOf);
  const uses = (text) => res.some((r) => r.test(text));
  return {
    titles: new Set(blocks.filter((b) => uses(b.text)).map((b) => b.title)),
    whole: outside.some((c) => !c.imports && c.name === null && uses(c.text)),
  };
}

/**
 * @param {object} input
 * @param {Array<{path: string, source: string|null, patch: string|null}>} input.changed
 *   `patch`: the diff against the base (with `-U0`, or any context) when the caller has one
 * @param {Array<{name: string, source: string}>} input.specs every `e2e/*.spec.ts`, by file name
 * @param {Array<{name: string, source: string}>} [input.iosSpecs] every `e2e/ios/*.spec.ts`, named
 *   `ios/<file>`: selected only by structure (their own change, an iPhone app change), never by a
 *   name or a helper (each boots a simulator), and not part of the suite's size
 * @param {Array<{name: string, source: string}>} [input.helpers] the shared e2e helpers
 * @param {Array<{path: string, source: string}>} [input.sources] the web app's files
 *   (`apps/web/src/**`), where a changed shared UI component's render sites are looked up; the
 *   caller reads them only when a ui component changed
 * @param {boolean} input.captureBrowserInstalled
 * @param {number} [input.max]
 * @param {number} [input.budget] the card's budget in tests (`CARD_TEST_BUDGET`): a selection over
 *   it runs a capped, prioritized subset (`capToBudget`); never applied to the nightly
 * @param {boolean} [input.nightly] the nightly run: the whole suite, whatever changed
 * @param {string|null} [input.core] main has no recent whole-suite result (why): the life-cycle tests (`CORE_TESTS`) run too
 */
export function selectSpecs({
  changed,
  specs,
  iosSpecs = [],
  helpers = [],
  sources = [],
  captureBrowserInstalled,
  max = MAX_SPECS,
  budget = CARD_TEST_BUDGET,
  nightly = false,
  os = process.platform,
  core = null,
}) {
  const known = new Map([...specs, ...iosSpecs].map((s) => [s.name, s]));
  // 2026-12-13 (owner): a card's run never runs the whole suite. A change to a global input (the
  // harness, the boot path) runs its affected tests like any other; the whole suite runs on main,
  // once per batch of merges (the board's main batch), and the report says so (`deferred`).
  const whole = nightly ? ["the nightly run: every runnable test, the quarantined ones too"] : [];
  const deferred = nightly ? [] : wholeSuiteReasons(changed);
  const parsed = new Map();
  const blocksOf = (name) => {
    if (!parsed.has(name)) parsed.set(name, testBlocksOf(known.get(name)?.source ?? ""));
    return parsed.get(name);
  };
  /**
   * spec name → { score, reasons, whole, pinned, tests: Map<title, reasons> }. `pinned`: the change
   * points at it by structure (a changed spec, a helper, a shared component), never dropped by `max`.
   */
  const hits = new Map();
  const entry = (name) => {
    const h = hits.get(name) ?? { score: 0, reasons: [], whole: false, pinned: false, tests: new Map() };
    hits.set(name, h);
    return h;
  };
  const addReason = (list, reason) => {
    if (!list.includes(reason)) list.push(reason);
  };
  /** The changed file being mapped, and what each changed file selected (spec → titles; null: whole). */
  let currentPath = null;
  const byFile = new Map();
  const record = (name, titles) => {
    if (currentPath === null) return;
    const specsOf = byFile.get(currentPath) ?? new Map();
    byFile.set(currentPath, specsOf);
    if (titles === null || specsOf.get(name) === null) specsOf.set(name, null);
    else specsOf.set(name, new Set([...(specsOf.get(name) ?? []), ...titles]));
  };
  /** The whole spec runs. */
  const hitWhole = (name, score, reason, pinned = false) => {
    const h = entry(name);
    h.score += score;
    h.whole = true;
    h.pinned ||= pinned;
    addReason(h.reasons, reason);
    record(name, null);
  };
  /** These tests of the spec run. */
  const hitTests = (name, score, titles, reason, pinned = false) => {
    const h = entry(name);
    h.score += score;
    h.pinned ||= pinned;
    addReason(h.reasons, reason);
    for (const t of titles) {
      const why = h.tests.get(t) ?? [];
      addReason(why, reason);
      h.tests.set(t, why);
    }
    record(name, titles);
  };
  // Harness 2026-12-23: main has no recent whole-suite result: the life-cycle tests run too (pinned,
  // never cut by the budget).
  if (core !== null && !nightly)
    for (const { spec, tests } of CORE_TESTS) {
      if (!known.has(spec)) continue;
      const reason = `core set (${core})`;
      if (tests === null) hitWhole(spec, 100, reason, true);
      else hitTests(spec, 100, tests, reason, true);
    }
  const ignored = [];
  const generic = [];
  /** What the selection narrowed and why (a boot file changed by additions only, …): the report's notes. */
  const narrowed = nightly ? [] : additiveBootNotes(changed);

  /** Generic: named by more than `GENERIC_SPECS` specs, or by a shared helper. */
  const genericReason = (token, named) => {
    if (named.length > GENERIC_SPECS) return `named by ${named.length} specs`;
    const re = wordOf(token);
    const helper = helpers.find((h) => re.test(h.source));
    return helper === undefined ? null : `named by helpers/${helper.name}`;
  };

  /**
   * Selects the tests of every spec that name `token`: directly, or through a function of the
   * spec's own; a hook or other top-level statement naming it runs the spec whole. A token too
   * common to point at a change selects nothing.
   */
  const selectByToken = (token, score, label, pinned = false) => {
    const re = wordOf(token);
    const named = specs.filter((s) => re.test(s.source)).map((s) => s.name);
    const tooCommon = genericReason(token, named);
    if (tooCommon !== null) {
      if (!generic.some((g) => g.token === token)) generic.push({ token, why: tooCommon });
      return;
    }
    const reason = `${label} ${token}`;
    for (const name of named) {
      const { titles, whole } = testsUsing(blocksOf(name), [token]);
      const serial = blocksOf(name).serial;
      // Named only where nothing runs it (a comment, a function no test or hook calls).
      if (!whole && titles.size === 0) continue;
      if (whole || serial)
        hitWhole(name, score, serial ? `${reason} (serial spec)` : reason, pinned);
      else hitTests(name, score, titles, reason, pinned);
    }
  };
  /** The UI audit, whole: a shared component or a design token changed. */
  const hitAudit = (reason) => {
    if (known.has(AUDIT_SPEC)) hitWhole(AUDIT_SPEC, 50, reason, true);
  };

  for (const file of changed) {
    currentPath = file.path;
    if (file.path === QUARANTINE_FILE) {
      // The tests it puts on or takes off the list (one put on is then listed as quarantined).
      for (const e of quarantineChanges(file.patch, file.source)) {
        if (!known.has(e.spec)) continue;
        const block = blocksOf(e.spec);
        if (!block.blocks.some((b) => b.title === e.title)) continue;
        if (block.serial) hitWhole(e.spec, 1000, "quarantine list changed (serial spec)", true);
        else hitTests(e.spec, 1000, [e.title], "quarantine list changed", true);
      }
      continue;
    }
    const spec = SPEC_FILE.exec(file.path);
    if (spec !== null) {
      const name = spec[1];
      if (!known.has(name)) continue;
      const { blocks, serial } = blocksOf(name);
      const lines = file.patch === null ? null : changedLineNumbers(file.patch);
      if (lines === null || lines.size === 0 || serial) {
        hitWhole(name, 1000, "spec changed", true);
        continue;
      }
      const titles = new Set();
      /** The spec's own top-level declarations the diff changed (outside every test). */
      const declared = new Set();
      let outsideTests = false;
      const sourceLines = (file.source ?? "").split("\n");
      for (const line of lines) {
        // Inside a test, any line counts (a deletion is reported at the line before it, which
        // may be blank or a comment).
        const b = blocks.find((x) => line >= x.firstLine && line <= x.lastLine);
        if (b !== undefined) {
          titles.add(b.title);
          continue;
        }
        // A blank or comment line between tests (added with a new test and its doc comment)
        // changes nothing outside them.
        if (isBlankOrComment(sourceLines[line - 1] ?? "")) continue;
        const declaration = declarationAt(sourceLines, line);
        if (declaration === null) outsideTests = true;
        else declared.add(declaration);
      }
      // A changed constant or function of the spec runs the tests that use it (or the spec whole
      // when a hook does); one no test uses changes nothing that runs.
      const using = declared.size === 0 ? null : testsUsing(blocksOf(name), [...declared]);
      if (outsideTests || using?.whole === true) {
        hitWhole(name, 1000, "spec changed outside its tests", true);
        continue;
      }
      if (titles.size > 0) hitTests(name, 1000, titles, "test changed", true);
      for (const d of declared) {
        const { titles: users } = testsUsing(blocksOf(name), [d]);
        if (users.size > 0) hitTests(name, 1000, users, `uses changed ${d}`, true);
      }
      if (!hits.has(name)) hitWhole(name, 1000, "spec changed outside its tests", true);
      continue;
    }
    const helper = HELPER_FILE.exec(file.path);
    if (helper !== null) {
      const importsHelper = (n) => new RegExp(`helpers/${escapeRegExp(n)}["'.]`);
      const changedNames = changedNamesOf(file.source, file.patch);
      if (changedNames === null) {
        // Unknown what changed (a new or deleted helper, a changed top-level statement): its importers, whole.
        for (const s of specs) if (importsHelper(helper[1]).test(s.source)) hitWhole(s.name, 100, `imports helpers/${helper[1]}`, true);
        continue;
      }
      // Narrowed (2026-12-13: one card's edits to five helpers ran 80 % of the suite): the tests
      // that use what changed, through the helpers that wrap it.
      let selected = false;
      /** The tests using `seeds` (names of the changed helper), through its own and other helpers' wrappers: [module, names, spec, titles, whole]. */
      const usesOf = (seeds) => {
        const out = [];
        for (const [module, names] of helperUsers(helper[1], seeds, helpers)) {
          if (names.size === 0) continue;
          for (const s of specs) {
            if (!importsHelper(module).test(s.source)) continue;
            const { titles, whole } = testsUsing(blocksOf(s.name), [...names]);
            if (whole || titles.size > 0) out.push({ module, names, spec: s.name, titles, whole });
          }
        }
        return out;
      };
      // 2026-12-15: one line added to launchApp's env selected 933 of 993 tests. A declaration the
      // diff touches that more than `SHARED_HELPER_SPECS` specs reach (launch, seed, a fake issuer)
      // says nothing about which of them this change affects: its users are not all re-run, only
      // the smoke set and the specs naming what its changed lines name (below). Judged on the
      // declarations the diff touches, with every spec their wrappers reach.
      const closureOf = (d) => [d, ...declarationsUsing(file.source, [d])];
      const shared = new Map();
      const narrowRoots = [];
      /** Shared root → its uses (`usesOf`), to sample from when the smoke set does not reach it. */
      const sharedUses = new Map();
      for (const d of changedNamesOf(file.source, file.patch, { follow: false }) ?? []) {
        const uses = usesOf(closureOf(d));
        const reached = new Set(uses.map((u) => u.spec));
        if (reached.size > SHARED_HELPER_SPECS) {
          shared.set(d, reached);
          sharedUses.set(d, uses);
        } else narrowRoots.push(d);
      }
      const narrowNames = [...new Set(narrowRoots.flatMap(closureOf))];
      for (const { module, names, spec: name, titles, whole } of narrowNames.length === 0 ? [] : usesOf(narrowNames)) {
        const listed = [...names].slice(0, 4).join(", ") + (names.size > 4 ? ", …" : "");
        const reason = `uses ${listed} (helpers/${helper[1]} changed${module === helper[1] ? "" : `, through helpers/${module}`})`;
        selected = true;
        if (whole || blocksOf(name).serial)
          hitWhole(name, 100, blocksOf(name).serial && !whole ? `${reason} (serial spec)` : reason, true);
        else hitTests(name, 100, titles, reason, true);
      }
      if (shared.size > 0) {
        const wide = [...shared.keys()];
        const listed = wide.slice(0, 4).join(", ") + (wide.length > 4 ? ", …" : "");
        const users = new Set(wide.flatMap((n) => [...shared.get(n)]));
        const what = `helpers/${helper[1]} changed in ${listed}, which ${users.size} specs use`;
        // The smoke set: a break in a shared path it runs through (launchApp) fails it too.
        for (const name of SMOKE_SPECS)
          if (known.has(name)) {
            hitWhole(name, 100, `smoke set (${what})`, true);
            selected = true;
          }
        // Review of 2026-12-15: a shared declaration the smoke set never reaches (openBoardViaKey:
        // 59 specs, none of them phase-1) would have no test running it. Then a sample of its
        // users runs it: the cheapest `SHARED_SAMPLE_SPECS` specs, direct callers first, each with
        // only its tests that use it.
        const sampledFor = [];
        for (const [d, uses] of sharedUses) {
          if (SMOKE_SPECS.some((s) => known.has(s) && shared.get(d).has(s))) continue;
          const cost = (u) => (u.whole || blocksOf(u.spec).serial ? blocksOf(u.spec).blocks.length : u.titles.size);
          const bySpec = new Map();
          for (const u of uses) {
            // Only specs the dev build runs here: a sampled spec that is skipped runs nothing.
            if (unrunnableReason(u.spec, known.get(u.spec)?.source ?? "", { captureBrowserInstalled, os }) !== null) continue;
            const seen = bySpec.get(u.spec);
            if (seen === undefined || (u.module === helper[1] && seen.module !== helper[1]) || cost(u) < cost(seen)) bySpec.set(u.spec, u);
          }
          const sample = [...bySpec.values()]
            .sort((a, b) => (a.module === helper[1] ? 0 : 1) - (b.module === helper[1] ? 0 : 1) || cost(a) - cost(b) || a.spec.localeCompare(b.spec))
            .slice(0, SHARED_SAMPLE_SPECS);
          for (const u of sample) {
            const reason = `a sample of ${d}'s users (helpers/${helper[1]} changed${u.module === helper[1] ? "" : `, through helpers/${u.module}`}; the smoke set does not run it)`;
            if (u.whole || blocksOf(u.spec).serial) hitWhole(u.spec, 100, reason, true);
            else hitTests(u.spec, 100, u.titles, reason, true);
            selected = true;
          }
          if (sample.length > 0) sampledFor.push(`${d}: ${sample.map((u) => u.spec).join(", ")}`);
        }
        // The specs that use the changed part: those naming an identifier or key of the changed
        // lines (an env variable, an option, a test id), among the specs using the changed name.
        // A name a helper declares (a timeout constant, another helper) is the helpers' own
        // plumbing: what uses it is no user of this change.
        const declared = helpers.flatMap((h) => topStatementsOf(h.source).map((st) => st.name).filter((n) => n !== null));
        const tokens = changedPartTokens(file.patch, [...wide, ...declared]);
        const picked = [];
        for (const token of tokens) {
          const re = wordOf(token);
          const named = specs.filter((s) => re.test(s.source)).map((s) => s.name);
          // Too common: a word a good share of the users name (`none`, `env`), not one a few
          // specs set to point the shared path elsewhere (an env variable, an option).
          if (named.length > Math.max(GENERIC_SPECS, users.size * CHANGED_PART_SHARE)) {
            if (!generic.some((g) => g.token === token)) generic.push({ token, why: `named by ${named.length} specs` });
            continue;
          }
          for (const name of named) {
            if (!users.has(name)) continue;
            const { titles, whole } = testsUsing(blocksOf(name), [token]);
            if (!whole && titles.size === 0) continue;
            const reason = `names ${token}, on the changed lines of helpers/${helper[1]} (${listed})`;
            if (whole || blocksOf(name).serial) hitWhole(name, 100, blocksOf(name).serial && !whole ? `${reason} (serial spec)` : reason, true);
            else hitTests(name, 100, titles, reason, true);
            if (!picked.includes(token)) picked.push(token);
            selected = true;
          }
        }
        narrowed.push(
          `${what}: not every user re-runs; the smoke set runs, and the specs naming what the changed lines name${picked.length === 0 ? " (none)" : ` (${picked.slice(0, 6).join(", ")})`}${sampledFor.length === 0 ? "" : `; the smoke set does not run ${sampledFor.length === 1 ? "it" : "them"}, so a sample of the users does (${sampledFor.join("; ")})`}`,
        );
      }
      if (!selected)
        narrowed.push(
          `${file.path} changed, but no test uses what changed in it (${changedNames.length === 0 ? "only additions, imports or comments" : changedNames.slice(0, 4).join(", ")}): its importers are not re-run`,
        );
      continue;
    }
    if (isUiComponentPath(file.path)) {
      // The screens that render what changed in it (by the test ids on its elements there), and
      // the UI audit.
      const short = file.path.slice(WEB_SRC.length);
      const variants = addedVariants(file.source, file.patch);
      const changedNames = changedNamesOf(file.source, file.patch);
      // Only new variants: the elements asking for one of them (`size="row"`), not every render.
      const asks = (tag) => variants.some((k) => new RegExp(`["'\`]${escapeRegExp(k)}["'\`]`).test(tag));
      const sites =
        variants === null
          ? renderSites(file.path, file.source, sources, changedNames)
          : renderSites(file.path, file.source, sources, null).filter((s) => asks(s.tag));
      const variantNote = variants === null ? "" : ` with variant ${variants.join(", ")}`;
      for (const site of sites)
        selectByToken(site.id, 50, `renders <${site.name}>${variantNote} (${short} changed) in ${site.file.slice(WEB_SRC.length)} as`, true);
      if (variants !== null)
        narrowed.push(
          `${file.path} only adds variant(s) ${variants.join(", ")}: the screens rendering it with ${variants.length === 1 ? "that variant" : "one of them"} re-run (${sites.length} element(s)), not every screen using it; the UI audit runs`,
        );
      else if (changedNames !== null && sites.length === 0)
        narrowed.push(
          `${file.path} changed, but no component it renders did (${changedNames.length === 0 ? "only new table entries, imports or comments" : `changed: ${changedNames.slice(0, 4).join(", ")}`}): the screens using it are not re-run; the UI audit runs`,
        );
      hitAudit(`the UI audit: shared UI component ${short} changed`);
    }
    if (WEB_CSS.test(file.path)) {
      const tokens = changedTokens(file.patch);
      if (tokens.length > 0)
        hitAudit(`the UI audit: design token(s) ${tokens.slice(0, 6).join(", ")}${tokens.length > 6 ? ", …" : ""} changed in ${file.path.slice(WEB_SRC.length)}`);
    }
    if (isIosAppPath(file.path)) {
      let hit = false;
      if (known.has(IOS_APP_SPEC)) {
        hitWhole(IOS_APP_SPEC, 1000, "the iPhone app changed (apps/ios)", true);
        hit = true;
      }
      for (const [name, re, why] of IOS_PART_SPECS)
        if (re.test(file.path) && known.has(name)) {
          hitWhole(name, 1000, why, true);
          hit = true;
        }
      if (!hit) ignored.push(file.path);
      continue;
    }
    const fixture = FIXTURE_FILE.exec(file.path);
    if (fixture !== null) {
      const token = fixture[1];
      if (token.length >= EXPORT_MIN) selectByToken(token, 10, "names fixture");
      continue;
    }
    if (!isSourcePath(file.path)) {
      ignored.push(file.path);
      continue;
    }
    for (const token of tokensOf(file.path, file.source, file.patch)) selectByToken(token, 1, "names");
  }

  currentPath = null;
  // The whole suite: every spec runs whole (those the change maps to first), never capped.
  if (whole.length > 0) {
    for (const s of specs) if (!hits.has(s.name)) hitWhole(s.name, 0, "whole suite");
    for (const h of hits.values()) {
      h.whole = true;
      if (!h.reasons.includes("whole suite")) h.reasons.push("whole suite");
    }
  }
  const cap = whole.length > 0 ? Number.POSITIVE_INFINITY : max;
  const ranked = [...hits.entries()].sort(
    (a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]),
  );
  const run = [];
  const skipped = [];
  const dropped = [];
  for (const [name, h] of ranked) {
    const reason = unrunnableReason(name, known.get(name)?.source ?? "", {
      captureBrowserInstalled,
      os,
    });
    const tests = h.whole
      ? null
      : [...h.tests.entries()].map(([title, why]) => ({ title, why }));
    // `wrongOs`: skipped only because this machine's OS cannot prove it (AFT-631): the run must not
    // pass on that (`wrongOsResult`).
    if (reason !== null)
      skipped.push({ name, reason, why: h.reasons, ...(platformSkipReason(name, os) !== null ? { wrongOs: true } : {}) });
    // A spec the change pins by structure always runs; one picked by name fills up to the cap.
    else if (h.pinned || run.length < cap) run.push({ name, why: h.reasons, tests, count: countOf(name, tests) });
    else dropped.push({ name, why: h.reasons });
  }
  /** Every test the dev build can run here: what the selection's share is measured against. */
  const runnable = specs.filter((s) => unrunnableReason(s.name, s.source, { captureBrowserInstalled, os }) === null);
  /**
   * The smoke set this machine can run (review: on Linux `phase-1` is an Electron spec, never run
   * there, so a Linux machine smokes with `LINUX_SMOKE_SPECS` instead).
   */
  const runsHere = (name) => known.has(name) && unrunnableReason(name, known.get(name).source, { captureBrowserInstalled, os }) === null;
  const macSmoke = SMOKE_SPECS.filter(runsHere);
  const smokeHere = macSmoke.length > 0 ? macSmoke : LINUX_SMOKE_SPECS.filter(runsHere);
  const suite = { specs: runnable.length, tests: runnable.reduce((n, s) => n + blocksOf(s.name).blocks.length, 0) };
  // Two tiers (2026-12-15): a card's run over its budget runs a capped, prioritized subset.
  let overBudget = null;
  if (whole.length === 0 && run.reduce((n, r) => n + r.count, 0) > budget) {
    const capped = capToBudget(run, budget, {
      hitOf: (name) => hits.get(name),
      smoke: smokeHere.map((name) => ({ name, count: countOf(name, null) })),
      titlesOf: (name) => (blocksOf(name).serial ? null : blocksOf(name).blocks.map((b) => b.title)),
    });
    run.splice(0, run.length, ...capped.run);
    overBudget = capped.budget;
  }
  const smoke = run.length === 0;
  if (smoke) {
    for (const name of smokeHere)
        run.push({
          name,
          why: ["smoke set (nothing else to run)"],
          tests: null,
          count: countOf(name, null),
        });
  }
  // What each changed file brings into the run (its own selection, in specs that run), most first:
  // what the report names when a run is over `OVER_SHARE` of the suite.
  const running = new Set(run.map((r) => r.name));
  const triggers = [...byFile.entries()]
    .map(([path, specsOf]) => ({
      path,
      tests: [...specsOf.entries()]
        .filter(([name]) => running.has(name))
        .reduce((n, [name, titles]) => n + (titles === null ? blocksOf(name).blocks.length : titles.size), 0),
    }))
    .filter((t) => t.tests > 0)
    .sort((a, b) => b.tests - a.tests || a.path.localeCompare(b.path));
  return { run, skipped, dropped, smoke, generic, ignored, max, whole, deferred, suite, narrowed, triggers, budget: overBudget };

  function countOf(name, tests) {
    return tests === null ? blocksOf(name).blocks.length : tests.length;
  }
}

/** Why a smoke spec runs in a capped run. */
const SMOKE_BUDGET_WHY = "smoke set (the affected tests are over the card's budget)";

/**
 * A run over the card's budget (`budget` tests), capped and prioritized (2026-12-15, two tiers):
 * the specs the change pins by structure (a changed spec, the users of a changed helper or shared
 * component: the specs that import the changed modules) first, those with the most evidence
 * (score) first, then smaller ones (more of them fit); then specs picked by name only; and the
 * smoke set (`smoke`), whole, always, its tests reserved up front. A spec that does not fit whole
 * runs the first of its selected tests that fit (a serial spec, `titlesOf` null, only whole). What
 * was left out is listed in `budget.cut`: the whole suite on main covers it after the merge.
 *
 * @param {Array<{name: string, why: string[], tests: Array<{title: string, why: string[]}> | null, count: number}>} run
 * @param {number} budget
 * @param {{ hitOf: (name: string) => ({score: number, pinned: boolean} | undefined), smoke: Array<{name: string, count: number}>, titlesOf: (name: string) => string[] | null }} ctx
 */
export function capToBudget(run, budget, { hitOf, smoke, titlesOf }) {
  const affected = run.reduce((n, r) => n + r.count, 0);
  const smokeRuns = smoke.map((s) => ({ name: s.name, why: [SMOKE_BUDGET_WHY], tests: null, count: s.count }));
  const smokeNames = new Set(smokeRuns.map((s) => s.name));
  let left = Math.max(0, budget - smokeRuns.reduce((n, s) => n + s.count, 0));
  const rank = (r) => hitOf(r.name) ?? { score: 0, pinned: false };
  const ordered = run
    .filter((r) => !smokeNames.has(r.name))
    .sort(
      (a, b) =>
        Number(rank(b).pinned) - Number(rank(a).pinned) ||
        rank(b).score - rank(a).score ||
        a.count - b.count ||
        a.name.localeCompare(b.name),
    );
  const kept = [];
  const cut = [];
  for (const r of ordered) {
    if (r.count <= left) {
      kept.push(r);
      left -= r.count;
      continue;
    }
    // Part of it: the first selected tests that fit (a spec run whole: its first tests, unless serial).
    const titles =
      r.tests !== null
        ? r.tests
        : (titlesOf(r.name) ?? []).filter((t) => t !== "").map((title) => ({ title, why: [...r.why] }));
    const part = left > 0 && titles.length === r.count ? titles.slice(0, left) : [];
    if (part.length > 0) {
      kept.push({ ...r, why: [...r.why, `cut to ${part.length} of its ${r.count} tests (the card's budget)`], tests: part, count: part.length });
      left -= part.length;
    }
    cut.push({ name: r.name, notRun: r.count - part.length, of: r.count });
  }
  // The smoke specs the change selected run whole, with their own reasons first.
  const smokeOwn = smokeRuns.map((s) => {
    const own = run.find((r) => r.name === s.name);
    return own === undefined ? s : { ...s, why: [...own.why, SMOKE_BUDGET_WHY] };
  });
  const capped = [...kept, ...smokeOwn];
  return {
    run: capped,
    budget: {
      tests: budget,
      affected,
      ran: capped.reduce((n, r) => n + r.count, 0),
      smoke: smokeRuns.map((s) => s.name),
      cut,
    },
  };
}

/** How many cut specs the budget note names before "and N more". */
const CUT_LISTED = 8;
const minutesOf = (tests) => Math.max(1, Math.round((tests * CARD_TEST_MS) / 60_000));

/** The report's note on a run cut to the card's budget (`selection.budget`), or null. */
export function budgetNote(selection) {
  const b = selection.budget;
  if (b === null || b === undefined) return null;
  const listed = b.cut.slice(0, CUT_LISTED).map((c) => (c.notRun === c.of ? c.name : `${c.name} (${c.notRun} of ${c.of})`));
  const more = b.cut.length - listed.length;
  return (
    `Over the card's test budget: the affected tests are ${b.affected} (about ${minutesOf(b.affected)} min), over its ${b.tests} (about ${minutesOf(b.tests)} min). ` +
    `Ran ${b.ran}: the specs that use the changed modules first, then the smoke set (${b.smoke.join(", ") || "none"}). ` +
    `Not run here${listed.length === 0 ? "" : ` (${listed.join(", ")}${more > 0 ? `, and ${more} more` : ""})`}: the whole suite runs on main in the next batch after the merge.`
  );
}

/**
 * The note of a card run whose change touches a global input: its affected tests ran, and the
 * whole suite is left to main's next batch (2026-12-13, owner: never the whole suite on a card).
 */
export const deferredNote = (reasons) =>
  `Not the whole suite on this card (${reasons.join("; ")}): the whole suite runs on main in the next batch after the merge.`;

/** How many tests the selection runs (a whole spec counts its `test(…)` calls). */
export const testCount = (selection) => selection.run.reduce((n, r) => n + r.count, 0);

/**
 * The `--grep` that runs only the selected tests, or null when every selected spec runs whole.
 * Playwright matches it against "<project> <file> <describe titles…> <title> <tags>", so each
 * test is pinned to its own spec: `<file> .*<title>`; a spec that runs whole is `<file> `.
 */
export function grepOf(selection) {
  if (selection.run.every((r) => r.tests === null)) return null;
  const parts = [];
  for (const r of selection.run) {
    const file = `(?:^| )${escapeRegExp(r.name)} `;
    if (r.tests === null || r.tests.some((t) => t.title === "")) parts.push(file);
    else for (const t of r.tests) parts.push(`${file}(?:.* )?${escapeRegExp(t.title)}`);
  }
  return parts.join("|");
}

/** The selection's share of the suite's runnable tests (0–1), or null when the suite is unknown. */
export function suiteShare(selection) {
  const total = selection.suite?.tests ?? 0;
  return total > 0 ? testCount(selection) / total : null;
}

/** Whether an affected-tests selection is over `OVER_SHARE` of the suite (it runs; the report says so). */
export const overShare = (selection) =>
  (selection.whole ?? []).length === 0 && (suiteShare(selection) ?? 0) > OVER_SHARE;

const percent = (share) => `${Math.round(share * 100)} %`;
/** How many generic names the notes list before "and N more". */
const GENERIC_LISTED = 20;
/** How many changed files an over-share note names. */
const TRIGGERS_LISTED = 5;

/** The changed files that bring the most tests in: `a (N tests), b (M tests)`. */
const heaviest = (selection) =>
  (selection.triggers ?? [])
    .slice(0, TRIGGERS_LISTED)
    .map((t) => `${t.path} (${t.tests} tests)`)
    .join(", ");

/**
 * Why this run takes the whole-suite slot (empty: it does not). The board shows them on the card
 * (`board-plan.json`). Two tiers (2026-12-15): only the whole suite does (the nightly and main's
 * batch); a card's run never does, however much of the suite it affects: it is capped to its
 * budget (`capToBudget`) and runs in a test slot.
 */
export function wholeSuiteSlotReasons(selection) {
  return [...(selection.whole ?? [])];
}

/** Human notes for the report: what runs and why (selected vs the suite), what was not run, and why. */
export function selectionNotes(selection) {
  const notes = [];
  const share = suiteShare(selection);
  const ofSuite =
    share === null ? "" : `: ${testCount(selection)} of the suite's ${selection.suite.tests} tests (${percent(share)})`;
  if ((selection.whole ?? []).length > 0) {
    notes.push(`Ran the whole suite${share === null ? "" : ` (${testCount(selection)} tests)`}: ${selection.whole.join("; ")}.`);
  } else if (!selection.smoke) {
    notes.push(
      `Ran only the tests this change affects${ofSuite}, in ${selection.run.length} spec(s); specs picked by name only: at most ${selection.max}.`,
    );
    const cutNote = budgetNote(selection);
    if (cutNote !== null) notes.push(cutNote);
    if (overShare(selection)) {
      const top = heaviest(selection);
      notes.push(
        `This selection is over ${percent(OVER_SHARE)} of the suite (${percent(share)}): it runs as selected, in a test slot (a card never takes the whole-suite slot)${top === "" ? "" : `. Most of it comes from: ${top}`}.`,
      );
    }
  }
  for (const n of selection.narrowed ?? []) notes.push(`Narrowed: ${n}.`);
  if (selection.smoke) {
    notes.push(
      selection.skipped.length > 0
        ? "Every affected spec needs something the dev build cannot give here; ran the smoke set instead."
        : "No test maps to this change; ran the smoke set.",
    );
  }
  if ((selection.deferred ?? []).length > 0) notes.push(deferredNote(selection.deferred));
  for (const r of selection.run) {
    if (r.tests === null) notes.push(`Ran ${r.name} whole (${r.count} tests): ${r.why.join("; ")}.`);
    else
      for (const t of r.tests) notes.push(`Ran ${r.name} › ${t.title}: ${t.why.join("; ")}.`);
  }
  for (const s of selection.skipped) notes.push(`Not run: ${s.name}: ${s.reason}.`);
  if (selection.dropped.length > 0) {
    notes.push(
      `Not run (over the ${selection.max}-spec cap): ${selection.dropped.map((d) => d.name).join(", ")}.`,
    );
  }
  if (selection.generic.length > 0) {
    const listed = selection.generic.slice(0, GENERIC_LISTED);
    const more = selection.generic.length - listed.length;
    notes.push(
      `Too common to select by: ${listed.map((g) => `${g.token} (${g.why})`).join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
    );
  }
  return notes;
}
