import { type BoardSetup, boardColumnsInvalid, defaultBoardColumns } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  BOARD_TEMPLATES,
  applyFields,
  columnChain,
  elapsed,
  lastSetUpCopy,
  proposalDraft,
  withEnvironment,
  proposedManager,
  startingTemplate,
  effectiveE2e,
  packageManagerLine,
  parseChecks,
  rowWarnings,
  scanWarning,
  scannedAgo,
  scriptNames,
  setupDraft,
  templateOf,
  templateWrite,
  workspacesLine,
} from "./board-setup-view";

const setup = (over: Partial<BoardSetup> = {}): BoardSetup => ({
  projectId: "p1",
  packageManager: {
    name: "pnpm",
    lockfile: "pnpm-lock.yaml",
    pinned: { name: "pnpm", version: "10.18.2", source: "packageManager", runner: "corepack" },
    corepack: true,
  },
  workspaces: { enabled: true, packages: [{ name: "a", path: "apps/a" }, { name: null, path: "b" }], taskRunner: "vp" },
  scripts: ["typecheck", "test"],
  workspaceScripts: ["test", "e2e"],
  profileEdited: false,
  e2e: { configFile: "e2e.config.ts", defaultCommand: "pnpm exec e2e run", suggestedCommand: "pnpm exec e2e run", command: "", scripts: [] },
  worktreeSetup: { suggested: "pnpm install --frozen-lockfile", current: "" },
  mergeChecks: { defaults: [{ label: "Typecheck", command: "pnpm typecheck" }], current: [{ label: "Typecheck", command: "pnpm typecheck" }], autoMerge: true },
  scannedAt: "2026-12-18T10:00:00.000Z",
  warnings: [],
  ...over,
});

describe("templates", () => {
  test("every template is a valid column set and Ship code is the fixed one", () => {
    for (const t of BOARD_TEMPLATES) expect(boardColumnsInvalid(t.columns), t.id).toBeNull();
    expect(templateOf(defaultBoardColumns(), false)).toBe("ship");
    expect(templateOf(BOARD_TEMPLATES[2]!.columns, true)).toBe("research");
    expect(templateOf([...defaultBoardColumns().slice(0, 6), { id: "done", name: "Shipped", countsAs: "done" }], true)).toBeNull();
  });

  test("a template is written only when the board does not have it; Ship code resets", () => {
    expect(templateWrite("ship", defaultBoardColumns(), false)).toBeNull();
    expect(templateWrite("triage", defaultBoardColumns(), false)).toEqual(BOARD_TEMPLATES[1]!.columns);
    expect(templateWrite("ship", BOARD_TEMPLATES[1]!.columns, true)).toEqual([]);
    expect(templateWrite(null, defaultBoardColumns(), false)).toBeNull();
  });

  test("the chain names the columns in order", () => {
    expect(columnChain(BOARD_TEMPLATES[1]!.columns)).toBe("Triage → To do → Fix → Code Review → Test (e2e) → Merge → Done");
  });
});

describe("what we found", () => {
  test("package manager, workspaces and scripts", () => {
    expect(packageManagerLine(setup())).toEqual({ value: "pnpm 10.18.2", detail: "pnpm-lock.yaml · pinned in package.json, run through corepack" });
    expect(packageManagerLine(setup({ packageManager: { name: "npm", lockfile: null, pinned: null, corepack: false } }))).toEqual({
      value: "npm",
      detail: "no lockfile · not pinned, from PATH",
    });
    expect(workspacesLine(setup())).toEqual({ value: "2 packages", runner: "Vite+", detail: "Task runner vp" });
    expect(scriptNames(setup())).toEqual(["typecheck", "test", "e2e"]);
  });

  test("warnings go to their rows; a missing project is the scan's", () => {
    const warnings = [
      { code: "no-ci", message: "No CI file" },
      { code: "no-default-checks", message: "No checks" },
      { code: "project-missing", message: "Folder gone" },
    ] as const;
    expect(rowWarnings(warnings)).toEqual({ mergeChecks: "No CI file" });
    expect(scanWarning(warnings)).toBe("Folder gone");
    expect(scanWarning([])).toBeNull();
  });

  test("scanned ago", () => {
    const at = Date.parse("2026-12-18T10:00:00.000Z");
    expect(scannedAgo("2026-12-18T10:00:00.000Z", at + 2_000)).toBe("Scanned just now");
    expect(scannedAgo("2026-12-18T10:00:00.000Z", at + 14_000)).toBe("Scanned 14 s ago");
    expect(scannedAgo("2026-12-18T10:00:00.000Z", at + 5 * 60_000)).toBe("Scanned 5 min ago");
    expect(scannedAgo("2026-12-18T10:00:00.000Z", at + 3 * 3_600_000)).toBe("Scanned 3 h ago");
  });
});

describe("applyFields", () => {
  test("untouched: only the found worktree setup is kept", () => {
    expect(applyFields(setup(), setupDraft(setup()))).toEqual({ worktreeSetup: "pnpm install --frozen-lockfile" });
  });

  test("an E2E command found in scripts is written when no config runs one", () => {
    const s = setup({ e2e: { configFile: null, defaultCommand: "x", suggestedCommand: "pnpm e2e", command: "", scripts: [] } });
    expect(effectiveE2e(s)).toBe("pnpm e2e");
    expect(applyFields(s, setupDraft(s)).e2eCommand).toBe("pnpm e2e");
  });

  test("edits are written; checks one per line", () => {
    const d = { ...setupDraft(setup()), e2eCommand: " make e2e ", checks: "pnpm typecheck\n\n  pnpm test \n", autoMerge: false };
    expect(applyFields(setup(), d)).toEqual({
      e2eCommand: "make e2e",
      worktreeSetup: "pnpm install --frozen-lockfile",
      mergeChecks: ["pnpm typecheck", "pnpm test"],
      autoMerge: false,
    });
    expect(parseChecks(" a \n\nb")).toEqual(["a", "b"]);
  });

  // AFT-596: a project like Rovenue: the files and services the scan found are drafted and kept.
  test("the suggested worktree files and services are written on Create board; stored ones stay", () => {
    const s = setup({
      worktreeFiles: { suggested: ".env\napps/ios/Generated", current: "" },
      services: { suggested: "Postgres 127.0.0.1:5437\nRedis 127.0.0.1:6381", current: "" },
    });
    const d = setupDraft(s);
    expect(d.worktreeFiles).toBe(".env\napps/ios/Generated");
    expect(applyFields(s, d)).toMatchObject({ worktreeFiles: ".env\napps/ios/Generated", services: "Postgres 127.0.0.1:5437\nRedis 127.0.0.1:6381" });
    const stored = setup({ worktreeFiles: { suggested: ".env", current: ".env" }, services: { suggested: "", current: "Docker" } });
    const out = applyFields(stored, setupDraft(stored));
    expect(out.worktreeFiles).toBeUndefined();
    expect(out.services).toBeUndefined();
  });
});

describe("the agent's proposal", () => {
  const proposal = {
    packageManager: { name: "pnpm", version: "10.18.2", reason: "pinned" },
    worktreeSetup: { value: "pnpm install", reason: "r" },
    e2eCommand: { value: null, reason: "r" },
    mergeChecks: [
      { label: "Typecheck", command: "pnpm typecheck", reason: "r" },
      { label: "Tests", command: "pnpm test", reason: "r" },
    ],
    autoMerge: { value: true, reason: "r" },
    template: { value: "triage", reason: "r" },
    environment: [],
    warnings: [],
    questions: [],
  } as const;

  test("becomes the sheet's draft (no e2e: an empty command)", () => {
    expect(proposalDraft(proposal)).toEqual({
      e2eCommand: "",
      worktreeSetup: "pnpm install",
      worktreeFiles: null,
      services: null,
      checks: "pnpm typecheck\npnpm test",
      autoMerge: true,
    });
    // AFT-596: not read yet, nothing written; the detection then fills them (stored, else suggested).
    expect(applyFields(setup(), proposalDraft(proposal))).not.toHaveProperty("worktreeFiles");
    const s = setup({ worktreeFiles: { suggested: ".env", current: "" }, services: { suggested: "", current: "Docker" } });
    const filled = withEnvironment(proposalDraft(proposal), s);
    expect([filled.worktreeFiles, filled.services]).toEqual([".env", "Docker"]);
    expect(applyFields(s, filled)).toMatchObject({ worktreeFiles: ".env" });
    expect(applyFields(s, filled)).not.toHaveProperty("services");
    expect(proposedManager(proposal)).toBe("pnpm 10.18.2");
  });

  test("its workflow never resets a board's own columns; New board's pick wins", () => {
    expect(startingTemplate(undefined, "triage", false)).toBe("triage");
    expect(startingTemplate(undefined, "triage", true)).toBeUndefined();
    expect(startingTemplate("research", "triage", false)).toBe("research");
  });

  test("Last set up and the elapsed clock", () => {
    const now = Date.parse("2026-12-19T12:00:00Z");
    expect(lastSetUpCopy(null, now)).toBeNull();
    expect(lastSetUpCopy("2026-12-19T11:59:30Z", now)).toBe("Last set up just now");
    expect(lastSetUpCopy("2026-12-19T11:50:00Z", now)).toBe("Last set up 10 min ago");
    expect(lastSetUpCopy("2026-12-16T12:00:00Z", now)).toBe("Last set up 3 days ago");
    expect(elapsed("2026-12-19T11:59:18Z", now)).toBe("0:42");
  });
});
