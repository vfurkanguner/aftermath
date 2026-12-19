import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/*
 * AFT-591: a project whose suite is not e2e (no `report-1` report.json) is still judged from its
 * own report. Playwright's JSON reporter and JUnit XML are read from the suite's output folder and
 * turned into the `report-1` shape the runner already reads (results, summary), so the verdict, the
 * Tests tab and main's baseline work the same as for e2e's own report.
 *
 * Only the output folder's top level is read (the board hands it to the suite: `--output`), and the
 * board points Playwright's reporters there through their env (`projectReportEnv`), which they use
 * when the project's config names the reporter without its own `outputFile`.
 */

/** Playwright's JSON reporter writes here when its config gives no `outputFile`. */
export const PLAYWRIGHT_JSON_FILE = "playwright-report.json";
/** Playwright's JUnit reporter, likewise. */
export const JUNIT_FILE = "junit.xml";
/** A report bigger than this is not read. */
const PROJECT_REPORT_MAX_BYTES = 64 * 1024 * 1024;
const MESSAGE_MAX = 2_000;

/** The env that points Playwright's JSON and JUnit reporters into the output folder. */
export const projectReportEnv = (outputDir: string): Record<string, string> => ({
  PLAYWRIGHT_JSON_OUTPUT_FILE: join(outputDir, PLAYWRIGHT_JSON_FILE),
  PLAYWRIGHT_JUNIT_OUTPUT_FILE: join(outputDir, JUNIT_FILE),
});

/** A result in the `report-1` shape (only what the runner reads). */
interface Report1Result {
  titlePath: string[];
  file?: string;
  status: string;
  durationMs?: number;
  attempts?: Array<{ error?: { message: string } }>;
  annotations?: Array<{ type: string; description?: string }>;
}

export interface Report1Document {
  schemaVersion: "report-1";
  /** Which project report it was read from (`playwright-json`, `junit`). */
  source: string;
  run: {
    durationMs?: number;
    results: Report1Result[];
    summary: { selected: number; passed: number; failed: number; flaky: number };
  };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const plain = (text: string) => {
  const s = text.replace(ANSI, "").trim();
  return s.length <= MESSAGE_MAX ? s : `${s.slice(0, MESSAGE_MAX - 1)}…`;
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const summarize = (results: Report1Result[], durationMs: number | undefined, source: string): Report1Document => {
  const count = (s: string | ReadonlyArray<string>) => results.filter((r) => (typeof s === "string" ? r.status === s : s.includes(r.status))).length;
  return {
    schemaVersion: "report-1",
    source,
    run: {
      ...(durationMs === undefined ? {} : { durationMs: Math.round(durationMs) }),
      results,
      summary: {
        selected: results.filter((r) => r.status !== "skipped").length,
        passed: count("passed"),
        failed: count(["failed", "timed-out"]),
        flaky: count("flaky"),
      },
    },
  };
};

// ---------------------------------------------------------------- Playwright JSON

/** A Playwright test's outcome (`expected` / `unexpected` / `flaky` / `skipped`) as `report-1` reads it. */
const playwrightStatus = (test: Record<string, unknown>, results: unknown[]): string => {
  const last = results.at(-1);
  const lastStatus = isObject(last) ? str(last.status) : undefined;
  switch (str(test.status)) {
    case "expected":
      return lastStatus === "skipped" ? "skipped" : "passed";
    case "flaky":
      return "flaky";
    case "skipped":
      return "skipped";
    case "unexpected":
      return lastStatus === "timedOut" ? "timed-out" : "failed";
    default:
      return "unknown";
  }
};

/**
 * Playwright's JSON reporter document (`{ config, suites, stats }`) as `report-1`; null when it is
 * not one. A file suite's title is its file; nested `describe` titles and the spec's title make the
 * title path; with more than one Playwright project, the project's name leads it (`[chromium]`).
 */
export const fromPlaywrightJson = (raw: unknown): Report1Document | null => {
  if (!isObject(raw) || !Array.isArray(raw.suites) || !isObject(raw.stats) || !isObject(raw.config)) return null;
  const projects = new Set<string>();
  const found: Array<{ file: string; titles: string[]; test: Record<string, unknown> }> = [];
  const walk = (suite: unknown, file: string | undefined, titles: string[]) => {
    if (!isObject(suite)) return;
    const suiteFile = file ?? str(suite.file) ?? str(suite.title) ?? "";
    // The top suite is the file's own (its title is the file); deeper ones are `describe` blocks.
    const path = file === undefined ? titles : [...titles, str(suite.title) ?? ""].filter((t) => t !== "");
    for (const spec of arr(suite.specs)) {
      if (!isObject(spec)) continue;
      for (const test of arr(spec.tests)) {
        if (!isObject(test)) continue;
        const project = str(test.projectName) ?? "";
        projects.add(project);
        found.push({ file: str(spec.file) ?? suiteFile, titles: [...path, str(spec.title) ?? ""], test });
      }
    }
    for (const child of arr(suite.suites)) walk(child, suiteFile, path);
  };
  for (const suite of raw.suites) walk(suite, undefined, []);
  const named = projects.size > 1;
  const results: Report1Result[] = found.map(({ file, titles, test }) => {
    const runs = arr(test.results);
    const status = playwrightStatus(test, runs);
    const attempts = runs.filter(isObject).map((r) => {
      const message = isObject(r.error) ? str(r.error.message) : undefined;
      return message === undefined ? {} : { error: { message: plain(message) } };
    });
    const durationMs = runs.reduce<number>((sum, r) => sum + (isObject(r) ? (num(r.duration) ?? 0) : 0), 0);
    const annotations = arr(test.annotations)
      .filter(isObject)
      .flatMap((a) => {
        const type = str(a.type);
        if (type === undefined) return [];
        const description = str(a.description);
        return [description === undefined ? { type } : { type, description }];
      });
    const project = str(test.projectName) ?? "";
    return {
      titlePath: named && project !== "" ? [`[${project}]`, ...titles] : titles,
      file,
      status,
      ...(runs.length > 0 ? { durationMs } : {}),
      ...(attempts.length > 0 ? { attempts } : {}),
      ...(annotations.length > 0 ? { annotations } : {}),
    };
  });
  return summarize(results, num(raw.stats.duration), "playwright-json");
};

// ---------------------------------------------------------------- JUnit XML

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? "";
  });
const attrsOf = (tag: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]!] = unescapeXml(m[3] ?? m[4] ?? "");
  return out;
};
const textOf = (body: string) => unescapeXml(body.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, ""));

/**
 * A JUnit XML document (`<testsuites>` / `<testsuite>` with `<testcase>`s) as `report-1`; null
 * when it is not one. A case with `<failure>` or `<error>` failed, one with `<skipped>` was skipped.
 */
export const fromJunitXml = (xml: string): Report1Document | null => {
  if (!/<testsuites?\b/.test(xml)) return null;
  const results: Report1Result[] = [];
  let total = 0;
  for (const suite of xml.matchAll(/<testsuite\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testsuite>)/g)) {
    const suiteAttrs = attrsOf(suite[1] ?? "");
    const body = suite[2] ?? "";
    for (const c of body.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const a = attrsOf(c[1] ?? "");
      const inner = c[2] ?? "";
      const seconds = Number.parseFloat(a.time ?? "");
      const durationMs = Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
      if (durationMs !== undefined) total += durationMs;
      const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner);
      const skipped = /<skipped\b([^>]*?)(?:\/>|>([\s\S]*?)<\/skipped>)/.exec(inner);
      const status = failure !== null ? "failed" : skipped !== null ? "skipped" : "passed";
      const message =
        failure === null ? undefined : plain(attrsOf(failure[2] ?? "").message || textOf(failure[3] ?? "") || failure[1]!);
      const skipReason = skipped === null ? undefined : attrsOf(skipped[1] ?? "").message;
      results.push({
        titlePath: [a.name ?? ""],
        file: a.file ?? a.classname ?? suiteAttrs.name ?? "",
        status,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(message === undefined ? {} : { attempts: [{ error: { message } }] }),
        ...(skipped === null ? {} : { annotations: [skipReason ? { type: "skip", description: skipReason } : { type: "skip" }] }),
      });
    }
  }
  if (results.length === 0 && !/<testsuites?\b[^>]*tests\s*=\s*["']0["']/.test(xml)) return null;
  return summarize(results, results.length > 0 ? total : undefined, "junit");
};

// ---------------------------------------------------------------- reading

/**
 * The project's own report in `outputDir` as `report-1`: Playwright's JSON first, then JUnit, the
 * board's own file names before any other `.json` / `.xml` at the folder's top level. Null: none
 * readable.
 */
export const readProjectReport = async (outputDir: string, skip: ReadonlyArray<string> = []): Promise<Report1Document | null> => {
  let names: string[];
  try {
    names = (await readdir(outputDir)).filter((n) => !skip.includes(n)).sort();
  } catch {
    return null;
  }
  const ordered = (preferred: string, ext: string) => [
    ...names.filter((n) => n === preferred),
    ...names.filter((n) => n !== preferred && n.toLowerCase().endsWith(ext)),
  ];
  const read = async (name: string): Promise<string | null> => {
    try {
      const path = join(outputDir, name);
      const s = await stat(path);
      if (!s.isFile() || s.size > PROJECT_REPORT_MAX_BYTES) return null;
      return await readFile(path, "utf8");
    } catch {
      return null;
    }
  };
  for (const name of ordered(PLAYWRIGHT_JSON_FILE, ".json")) {
    const text = await read(name);
    if (text === null) continue;
    try {
      const doc = fromPlaywrightJson(JSON.parse(text));
      if (doc !== null) return doc;
    } catch {
      // Not JSON.
    }
  }
  for (const name of ordered(JUNIT_FILE, ".xml")) {
    const text = await read(name);
    if (text === null) continue;
    const doc = fromJunitXml(text);
    if (doc !== null) return doc;
  }
  return null;
};

// ---------------------------------------------------------------- the runner's own lines

/**
 * Lines the app under test printed through the test runner (Playwright's `webServer` output is
 * `[WebServer] …`), or that look like a server's log record (a JSON object, a timestamp first):
 * never the runner's reason (AFT-591: "webhook job failed" was the API's own ERROR log).
 */
const appLogLine = (line: string) =>
  /^\[WebServer\]/i.test(line) ||
  /^\{.*\}$/.test(line) ||
  /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(line) ||
  /^\[?\d{2}:\d{2}:\d{2}/.test(line);

const ERROR_LINE_MAX = 300;
const clipLine = (line: string) => (line.length <= ERROR_LINE_MAX ? line : `${line.slice(0, ERROR_LINE_MAX - 1)}…`);

/**
 * The test runner's own error in the suite's output: an e2e code line (`ERROR …`, `CODE: message`)
 * or a runner's `Error: …` at a line's start, never a line the app under test logged. Null: none.
 */
export const runnerErrorLine = (tail: string): string | null => {
  const lines = tail
    .split("\n")
    .map((raw) => raw.replace(ANSI, "").trim())
    .filter((line) => line !== "" && !appLogLine(line));
  for (const line of lines) if (/^(ERROR\b|[A-Z][A-Z_]{3,}:)/.test(line)) return clipLine(line);
  for (const line of lines) if (/^(\w*Error|Error)(\s*\[[^\]]*\])?:\s/.test(line)) return clipLine(line);
  return null;
};

/**
 * Playwright's list/line/dot reporters end with their counts (`  12 passed (1.2m)`, `  1 flaky`):
 * how many passed, when the output says (the runner's own summary, never an app's line).
 */
export const runnerPassedCount = (tail: string): number | null => {
  let passed: number | null = null;
  let flaky = 0;
  for (const raw of tail.split("\n")) {
    const line = raw.replace(ANSI, "").trim();
    const m = /^(\d+) (passed|flaky)\b/.exec(line);
    if (m === null) continue;
    if (m[2] === "flaky") flaky = Number(m[1]);
    else passed = Number(m[1]);
  }
  return passed === null && flaky === 0 ? null : (passed ?? 0) + flaky;
};
