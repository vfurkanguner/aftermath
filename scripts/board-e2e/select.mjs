// Test selection for the board's Test column (`scripts/board-e2e.mjs`): which e2e tests a card's
// change can affect. Pure: the caller reads git and the files; this only decides.
//
// The unit is a test (`test("…", …)` block), not a spec file:
// - a changed spec (`e2e/<name>.spec.ts`) runs the tests whose lines changed; a change outside
//   every test (imports, helpers, hooks), or a spec with no diff (new, untracked), runs it whole;
// - a changed e2e helper (`e2e/helpers/<x>.ts`) runs the specs that import it, whole;
// - a changed e2e fixture runs the tests that name its file;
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
// The runnable specs are ranked (changed spec, then helpers, then the most names) and capped at
// `max`; the rest are listed as dropped. Specs the dev build cannot run (packaged app, devices,
// perf budgets, the live Claude spec, the capture browser when absent) are never run: each is
// listed with its reason. Nothing mapped: the smoke set, whole.
//
// The whole suite runs only for a stated reason (`wholeSuiteReasons`): the change touches the e2e
// harness itself (`e2e/run.mjs`, the Playwright config, global setup and teardown, the launch
// helpers), a helper most specs import, or the app's boot path (the desktop main process and
// preload, the server's entry and boot). Then every runnable spec runs whole, with no cap, and
// the reasons are the report's first note. Specs the dev build cannot run stay skipped.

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
/** A helper imported by at least this many specs is shared by the suite: a change to it runs all. */
export const SHARED_HELPER_SPECS = 20;
/** The e2e harness itself: every test runs through these. */
const HARNESS_FILES = new Map([
  ["e2e/run.mjs", "the e2e runner (e2e/run.mjs)"],
  ["e2e/playwright.config.ts", "the Playwright config"],
  ["e2e/helpers/global-setup.ts", "the suite's global setup"],
  ["e2e/helpers/global-teardown.ts", "the suite's global teardown"],
  ["e2e/helpers/launch.ts", "the app launch helper every spec uses"],
  ["e2e/helpers/target.ts", "the launch target helper every spec uses"],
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
 */
export function wholeSuiteReasons(changed, specs) {
  const reasons = [];
  for (const { path } of changed) {
    const harness = HARNESS_FILES.get(path);
    if (harness !== undefined) {
      reasons.push(`${path} changed: ${harness}`);
      continue;
    }
    const boot = BOOT_FILES.get(path);
    if (boot !== undefined) {
      reasons.push(`${path} changed: ${boot}, the app's boot path`);
      continue;
    }
    const helper = HELPER_FILE.exec(path);
    if (helper !== null) {
      const re = new RegExp(`helpers/${escapeRegExp(helper[1])}["'.]`);
      const importers = specs.filter((s) => re.test(s.source)).length;
      if (importers >= SHARED_HELPER_SPECS)
        reasons.push(`${path} changed: a helper ${importers} specs import`);
    }
  }
  return reasons;
}

/** When nothing maps: one quick spec that launches the dev app and checks it connects. */
export const SMOKE_SPECS = ["phase-1.spec.ts"];

const SOURCE_FILE = /^(apps|packages)\/.+\.(tsx?|mts|mjs|js|css)$/;
const UNIT_TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SPEC_FILE = /^e2e\/([^/]+\.spec\.ts)$/;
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
  SPEC_FILE.test(path) || HELPER_FILE.test(path) || FIXTURE_FILE.test(path) || isSourcePath(path);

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
 * @param {Array<{name: string, source: string}>} [input.helpers] the shared e2e helpers
 * @param {boolean} input.captureBrowserInstalled
 * @param {number} [input.max]
 */
export function selectSpecs({
  changed,
  specs,
  helpers = [],
  captureBrowserInstalled,
  max = MAX_SPECS,
}) {
  const known = new Map(specs.map((s) => [s.name, s]));
  const whole = wholeSuiteReasons(changed, specs);
  const parsed = new Map();
  const blocksOf = (name) => {
    if (!parsed.has(name)) parsed.set(name, testBlocksOf(known.get(name)?.source ?? ""));
    return parsed.get(name);
  };
  /** spec name → { score, reasons, whole, tests: Map<title, reasons> } */
  const hits = new Map();
  const entry = (name) => {
    const h = hits.get(name) ?? { score: 0, reasons: [], whole: false, tests: new Map() };
    hits.set(name, h);
    return h;
  };
  const addReason = (list, reason) => {
    if (!list.includes(reason)) list.push(reason);
  };
  /** The whole spec runs. */
  const hitWhole = (name, score, reason) => {
    const h = entry(name);
    h.score += score;
    h.whole = true;
    addReason(h.reasons, reason);
  };
  /** These tests of the spec run. */
  const hitTests = (name, score, titles, reason) => {
    const h = entry(name);
    h.score += score;
    addReason(h.reasons, reason);
    for (const t of titles) {
      const why = h.tests.get(t) ?? [];
      addReason(why, reason);
      h.tests.set(t, why);
    }
  };
  const ignored = [];
  const generic = [];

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
  const selectByToken = (token, score, label) => {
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
        hitWhole(name, score, serial ? `${reason} (serial spec)` : reason);
      else hitTests(name, score, titles, reason);
    }
  };

  for (const file of changed) {
    const spec = SPEC_FILE.exec(file.path);
    if (spec !== null) {
      const name = spec[1];
      if (!known.has(name)) continue;
      const { blocks, serial } = blocksOf(name);
      const lines = file.patch === null ? null : changedLineNumbers(file.patch);
      if (lines === null || lines.size === 0 || serial) {
        hitWhole(name, 1000, "spec changed");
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
        hitWhole(name, 1000, "spec changed outside its tests");
        continue;
      }
      if (titles.size > 0) hitTests(name, 1000, titles, "test changed");
      for (const d of declared) {
        const { titles: users } = testsUsing(blocksOf(name), [d]);
        if (users.size > 0) hitTests(name, 1000, users, `uses changed ${d}`);
      }
      if (!hits.has(name)) hitWhole(name, 1000, "spec changed outside its tests");
      continue;
    }
    const helper = HELPER_FILE.exec(file.path);
    if (helper !== null) {
      const re = new RegExp(`helpers/${escapeRegExp(helper[1])}["'.]`);
      for (const s of specs) if (re.test(s.source)) hitWhole(s.name, 100, `imports helpers/${helper[1]}`);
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
    });
    const tests = h.whole
      ? null
      : [...h.tests.entries()].map(([title, why]) => ({ title, why }));
    if (reason !== null) skipped.push({ name, reason, why: h.reasons });
    else if (run.length < cap) run.push({ name, why: h.reasons, tests, count: countOf(name, tests) });
    else dropped.push({ name, why: h.reasons });
  }
  const smoke = run.length === 0;
  if (smoke) {
    for (const name of SMOKE_SPECS)
      if (known.has(name))
        run.push({
          name,
          why: ["smoke set (nothing else to run)"],
          tests: null,
          count: countOf(name, null),
        });
  }
  return { run, skipped, dropped, smoke, generic, ignored, max, whole };

  function countOf(name, tests) {
    return tests === null ? blocksOf(name).blocks.length : tests.length;
  }
}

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

/** Human notes for the report: what runs and why, what was not run, and why. */
export function selectionNotes(selection) {
  const notes = [];
  if ((selection.whole ?? []).length > 0) {
    notes.push(`Ran the whole suite: ${selection.whole.join("; ")}.`);
  } else if (!selection.smoke) {
    notes.push(
      `Ran only the tests this change affects (${selection.run.length} spec(s), at most ${selection.max}).`,
    );
  }
  if (selection.smoke) {
    notes.push(
      selection.skipped.length > 0
        ? "Every affected spec needs something the dev build cannot give here; ran the smoke set instead."
        : "No test maps to this change; ran the smoke set.",
    );
  }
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
    notes.push(
      `Too common to select by: ${selection.generic.map((g) => `${g.token} (${g.why})`).join(", ")}.`,
    );
  }
  return notes;
}
