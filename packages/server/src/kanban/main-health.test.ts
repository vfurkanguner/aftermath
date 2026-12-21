import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  clearMainHealth,
  errorList,
  isStaticCheck,
  mainHealthChecks,
  mainHealthOf,
  mainRedNotice,
  noteMainHead,
  parseCheckErrors,
  recordMainHealth,
  redAt,
  startNotice,
} from "./main-health.js";
import { VP_TYPECHECK } from "./project-profile.js";

afterEach(() => clearMainHealth());

describe("AFT-593: parseCheckErrors reads tsc and eslint output", () => {
  test("tsc (plain), behind a task runner's prefix and ANSI colours", () => {
    const out = [
      "@app/server:typecheck: \u001b[96msrc/a.ts\u001b[0m(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "@app/server:typecheck: src/b.tsx(3,1): error TS2304: Cannot find name 'foo'.",
      "Found 2 errors in 2 files.",
    ].join("\n");
    expect(parseCheckErrors(out)).toEqual([
      { file: "src/a.ts", line: 12, column: 5, code: "TS2322", message: "Type 'string' is not assignable to type 'number'." },
      { file: "src/b.tsx", line: 3, column: 1, code: "TS2304", message: "Cannot find name 'foo'." },
    ]);
  });

  test("tsc (pretty)", () => {
    expect(parseCheckErrors("src/a.ts:7:9 - error TS2339: Property 'x' does not exist on type 'Y'.\n\n7   y.x\n")).toEqual([
      { file: "src/a.ts", line: 7, column: 9, code: "TS2339", message: "Property 'x' does not exist on type 'Y'." },
    ]);
  });

  test("eslint (stylish): the file header, then its errors (warnings left out)", () => {
    const out = [
      "/repo/src/a.ts",
      "  4:10  error    'x' is assigned a value but never used  no-unused-vars",
      "  5:1   warning  Unexpected console statement            no-console",
      "",
      "✖ 2 problems (1 error, 1 warning)",
    ].join("\n");
    expect(parseCheckErrors(out)).toEqual([
      { file: "/repo/src/a.ts", line: 4, column: 10, code: "no-unused-vars", message: "'x' is assigned a value but never used" },
    ]);
  });

  test("eslint (unix and compact)", () => {
    expect(parseCheckErrors("/repo/src/a.ts:4:10: 'x' is never used [Error/no-unused-vars]")).toEqual([
      { file: "/repo/src/a.ts", line: 4, column: 10, code: "no-unused-vars", message: "'x' is never used" },
    ]);
    expect(parseCheckErrors("/repo/src/a.ts: line 4, col 10, Error - 'x' is never used (no-unused-vars)")).toEqual([
      { file: "/repo/src/a.ts", line: 4, column: 10, code: "no-unused-vars", message: "'x' is never used" },
    ]);
  });

  test("oxlint (rich): the message, then where", () => {
    const out = ["  × eslint(no-unused-vars): Variable 'x' is declared but never used.", "   ╭─[src/a.ts:1:7]", " 1 │ const x = 1"].join("\n");
    expect(parseCheckErrors(out)).toEqual([
      { file: "src/a.ts", line: 1, column: 7, code: "eslint(no-unused-vars)", message: "Variable 'x' is declared but never used." },
    ]);
  });

  test("a generic `file:line:col: error: message`; each error once; test output yields none", () => {
    const out = "src/x.go:3:2: error: undefined: foo\nsrc/x.go:3:2: error: undefined: foo\n";
    expect(parseCheckErrors(out)).toEqual([{ file: "src/x.go", line: 3, column: 2, message: "undefined: foo" }]);
    expect(parseCheckErrors("FAIL src/a.test.ts > adds\nAssertionError: expected 1 to be 2\n1 test failed")).toEqual([]);
  });
});

describe("AFT-593: which merge checks judge main", () => {
  test("typechecks first, then linters; tests, builds and skipped checks left out", () => {
    const checks = [
      { label: "lint", command: "pnpm lint" },
      { label: "unit", command: "npx vp test --run" },
      { label: "tc", command: VP_TYPECHECK },
      { label: "build", command: "pnpm build" },
      { label: "skipped", command: "pnpm typecheck", skip: "no script" },
      { label: "tsc", command: "npx tsc --noEmit" },
    ];
    expect(mainHealthChecks(checks).map((c) => c.label)).toEqual(["tc", "tsc", "lint"]);
    expect(isStaticCheck("npm test")).toBe(false);
    expect(isStaticCheck("pnpm run typecheck")).toBe(true);
    expect(isStaticCheck("npx eslint .")).toBe(true);
  });
});

describe("AFT-593: the record and the notice", () => {
  const red = {
    projectId: "p1",
    sha: "abcdef0123456789",
    state: "red",
    check: VP_TYPECHECK,
    exitCode: 2,
    errors: [{ file: "src/a.ts", line: 12, column: 5, code: "TS2322", message: "Type 'string' is not assignable to type 'number'." }],
    at: 1,
  } as const;

  test("the notice names main's commit, the check and each error (file:line and message)", () => {
    expect(mainRedNotice(red)).toBe(
      `Main is red at abcdef012345: ${VP_TYPECHECK} fails on main (1 error), not this card's change:\n` +
        "- src/a.ts:12 TS2322: Type 'string' is not assignable to type 'number'.",
    );
    expect(mainRedNotice({ ...red, errors: [] })).toBe(
      `Main is red at abcdef012345: ${VP_TYPECHECK} fails on main (exit 2); no error line could be read from its output`,
    );
  });

  test("a long list is cut and counted", () => {
    const errors = Array.from({ length: 12 }, (_, i) => ({ file: "a.ts", line: i + 1, message: "bad" }));
    const list = errorList(errors);
    expect(list.split("\n")).toHaveLength(11);
    expect(list.endsWith("- … and 2 more")).toBe(true);
  });

  test("a run starting on a red main gets the notice once per card, main commit and run kind; green or unknown: none", () => {
    expect(startNotice("p1", "c1", "implement")).toBeNull();
    recordMainHealth({ projectId: "p1", sha: "1111", state: "green", at: 1 });
    expect(startNotice("p1", "c1", "implement")).toBeNull();
    recordMainHealth(red);
    expect(mainHealthOf("p1")).toEqual(red);
    expect(startNotice("p1", "c1", "implement")).toBe(mainRedNotice(red));
    expect(startNotice("p1", "c1", "implement")).toBeNull();
    // Entering Review, then Test: told again (each is a new stage).
    expect(startNotice("p1", "c1", "review")).toBe(mainRedNotice(red));
    expect(startNotice("p1", "c1", "test")).toBe(mainRedNotice(red));
    expect(startNotice("p1", "c2", "implement")).toBe(mainRedNotice(red));
    // Another project's main says nothing here.
    expect(startNotice("p2", "c3", "implement")).toBeNull();
    // Main moved and is still red: told again.
    recordMainHealth({ ...red, sha: "fedcba9876543210" });
    expect(startNotice("p1", "c1", "implement")).not.toBeNull();
  });

  test("AFT-613: main moved past the red record (its new head not judged yet, or not judgeable): no notice", () => {
    recordMainHealth(red);
    noteMainHead("p1", "2222222222222222");
    expect(startNotice("p1", "c1", "implement")).toBeNull();
    // Back on the red commit (a reset), the notice comes again.
    noteMainHead("p1", red.sha);
    expect(startNotice("p1", "c1", "implement")).toBe(mainRedNotice(red));
  });

  test("redAt: only the red record at that commit (and check, when given)", () => {
    recordMainHealth(red);
    expect(redAt("p1", red.sha)).toEqual(red);
    expect(redAt("p1", red.sha, VP_TYPECHECK)).toEqual(red);
    expect(redAt("p1", red.sha, "pnpm lint")).toBeNull();
    expect(redAt("p1", "other")).toBeNull();
  });
});
