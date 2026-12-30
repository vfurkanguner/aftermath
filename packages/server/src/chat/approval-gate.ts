import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import {
  type Actor,
  ADD_REPO_TOOL,
  ApprovalNotPending,
  ApprovalOwnerOnly,
  COMPUTER_ACCESS_TOOL,
  COMPUTER_ANSWER_ALLOW,
  computerAccessApps,
  DEVICE_INSTALL_TOOL,
  DEVICE_SANDBOXED_BUILD_COPY,
  QUESTION_TOOL,
  PLAN_TOOL,
  PRECHECK_TOOL,
  DEPS_TOOL,
  PROGRESS_TOOL,
  FINDING_OUTCOME_TOOL,
  PROBLEM_TOOL,
  ASK_OWNER_TOOL,
  COMMENT_TOOL,
  TYPE_TOOL,
  BUG_TEST_TOOL,
  ACCEPTANCE_TOOL,
  type ApproveOutcome,
  type QuestionAnswers,
  foreignMcpCall,
  type ApprovalDecision,
  type ApprovalResolution,
  type PermissionMode,
  READ_ONLY_TOOLS,
  type ToolAsk,
  type ThreadWaiting,
} from "@aftermath/contracts";
import { Cause, Context, Deferred, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as AllowedPaths from "../db/allowed-paths.js";
import * as CardActivity from "../db/card-activity.js";
import * as Threads from "../db/threads.js";
import { PROJECT_CLAUDE_DENIED, isRuleFile } from "../sandbox/policy.js";
import { rememberableFolders } from "./allowed-folders.js";
import { type ClaudeWorktree, linkedClaudeWorktree, segmentsBelow, spelledCaseVariant } from "./claude-worktrees.js";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import { AFTERMATH_DIR, excludedFor, workdirFor } from "../workdir.js";
import { ThreadHub } from "./hub.js";
import { waitingWords } from "./waiting.js";
import { clearApprovedInstalls, recordApprovedInstall } from "../device/install-approvals.js";
import { grantComputerApps } from "../computer/grants.js";
import { stopComputer } from "../computer/helper.js";

export const WRITE_TOOLS: ReadonlyArray<string> = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** Task 5b fix round 4: the list lives in the contracts (the adapters' force-ask hook reads it too). */
export { READ_ONLY_TOOLS };

/** Shown as the path of an outside-cwd write whose target could not be read. */
const UNKNOWN_PATH = "(unknown path)";

export type Decision =
  /** `plan`: C1 §6, a card turn's plan (`ExitPlanMode`) approved with nobody asked ("" when it has none). */
  | { readonly kind: "allow"; readonly plan?: string }
  /**
   * Round 5: refused outright, nobody asked (a non-owner's write to the project's Claude config).
   * C0 §1: `message` is what the agent reads instead of a bare refusal (a card turn's rule file).
   */
  | { readonly kind: "deny"; readonly message?: string }
  /** `allowAlways` false only on a non-owner's turn (fix round 3): its answers are never remembered. */
  | { readonly kind: "ask"; readonly reason: "ask-mode"; readonly allowAlways: boolean }
  /**
   * Auto-mode approvals: `"folder"` offers "Always allow this folder" (an owner's turn asking for a
   * path outside every allowed root); `false` for `.aftermath/`, other cards' worktrees, an unknown
   * path, and every non-owner ask.
   */
  | {
      readonly kind: "ask";
      readonly reason: "outside-cwd";
      readonly path: string;
      readonly allowAlways: false | "folder";
    }
  | {
      readonly kind: "ask";
      readonly reason: "device-install";
      readonly path: string;
      readonly allowAlways: false;
    };

/** What a bot may do in its own conversation (`bots/`): its tools by name, and nothing that changes the project. */
export interface BotRules {
  /** Its own tools that wait for the owner's yes now. */
  readonly asks: (toolName: string, input: unknown) => boolean;
  readonly own: (toolName: string) => boolean;
  /** Someone the bot is shared with wrote: beside its own tools the agent only reads the project. */
  readonly guest?: { readonly name: string };
  /** It has keys: what they answered must not leave by another way, so nothing here reaches the internet unasked. */
  readonly closed: boolean;
  /** `closed`, and the agent's commands cannot be held to that. */
  readonly asksCommands?: boolean;
  /** Its owner cannot be asked (the bot works in the cloud, their Mac is off): what the agent reads instead of an answer. */
  readonly away?: (toolName: string, input: unknown) => string;
}
const WEB_TOOLS: ReadonlyArray<string> = ["WebFetch", "WebSearch"];
export const BOT_GUEST_DENY = "This was asked by someone who is not your owner: only reading the project (Read, Grep, Glob) and your own tools work now. Answer with what you can read.";
export const BOT_WRITE_DENY = "Files are not changed in this conversation. Use start_work: it opens a thread with its own copy of the project.";

export interface DecideInput {
  /** A bot's turn. */
  readonly bot?: BotRules | undefined;
  readonly mode: PermissionMode;
  readonly toolName: string;
  readonly input: unknown;
  readonly cwd: string;
  /**
   * Directories inside `cwd` that count as outside it (`excludedFor`): a root thread's
   * `.aftermath/`. A write there is `outside-cwd` (it prompts, and has no "always").
   */
  readonly excluded: ReadonlyArray<string>;
  readonly alwaysAllowed: ReadonlyArray<string>;
  /** The agent's own "outside the allowed dirs" flag (e.g. a Bash redirect); always outside-cwd. */
  readonly blockedPath?: string | undefined;
  /**
   * Task 5b fix round 2: the thread runs sandboxed. Its `device_install_app` calls always ask (any
   * mode, never "always"): the installed app runs on the host, outside the Bash sandbox.
   */
  readonly sandboxed?: boolean | undefined;
  /** Fix round 3: a remote non-owner's turn: every tool asks (owner ruling), whatever the thread says. */
  readonly forceAsk?: boolean | undefined;
  /**
   * Round 5: the folders whose `.claude/` and `.mcp.json` a `forceAsk` turn may never write (the
   * turn's cwd, the project root, its held worktrees); `cwd` always counts.
   */
  readonly configRoots?: ReadonlyArray<string> | undefined;
  /**
   * Device final wave I3: folders a `forceAsk` turn may never write into, as its Bash sandbox
   * denies them: the project's `.aftermath/` (card worktrees, suite output). A target inside the
   * turn's own cwd stays allowed when the cwd itself lies inside one (a card thread's worktree).
   * Auto-mode approvals: read on the owner's turns too, as the `guarded` path class (always asks,
   * never rememberable), with the same own-cwd rule.
   */
  readonly deniedDirs?: ReadonlyArray<string> | undefined;
  /**
   * Auto-mode approvals: the OS temp dirs and the sandbox's `extraWritePaths`. An owner's write
   * there goes through in Auto; in Ask it asks with "Always allow this folder". Absent: none.
   */
  readonly writableRoots?: ReadonlyArray<string> | undefined;
  /** The thread's worktrees in the project's other repositories: its own work, as the cwd is. Absent: none. */
  readonly folders?: ReadonlyArray<string> | undefined;
  /** Auto-mode approvals: the project's remembered folders, treated as inside the cwd. Absent: none. */
  readonly rememberedFolders?: ReadonlyArray<string> | undefined;
  /**
   * Auto-mode approvals: the project's root, for a card thread (its cwd is a worktree). A path in it
   * is never `writable` (an e2e repo lives under the temp dir); only a remembered folder covers it.
   */
  readonly projectRoot?: string | undefined;
  /**
   * Remote final wave I4: the names of Aftermath's own MCP servers on a `forceAsk` turn (its
   * in-process tool servers and its per-turn servers). Any other `mcp__*` tool (a user's, a
   * plugin's, an agent's frontmatter server that loaded anyway) is refused unasked. Absent: none.
   */
  readonly ownMcpServers?: ReadonlyArray<string> | undefined;
  /**
   * C0 §1: a card's (or its review's or test's) turn. A write tool aimed at a rule file
   * (`isRuleFile`) is refused unasked, with `ruleFileDenyMessage`; an owner's turn asks instead.
   */
  readonly cardTurn?: boolean | undefined;
}

/** C0 §1: what a card turn reads when it tries to write a rule file. */
export const ruleFileDenyMessage = (path: string): string =>
  `${path} is a rule file; rules change only in an owner chat.`;

/** C1 §6: what a card turn reads when it asks a question (`AskUserQuestion`): nobody is there to answer. */
export const CARD_QUESTION_DENY_MESSAGE =
  "No human is available. Decide yourself from the card, the spec and the repo, and state the assumption you made in your final message. Only when the card's own rule says to wait for the owner, or the choice is one only the owner can make, ask with board_ask_owner and end your turn: the card waits for the owner's answer.";

/** The plan an `ExitPlanMode` call hands over (its `plan` field), or "". */
export const planText = (input: unknown): string => {
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>).plan : undefined;
  return typeof raw === "string" ? raw.trim() : "";
};

/** The running turn's own facts the gate decides by (fix round 3, R2-2): fixed at the turn's start. */
export interface TurnGate {
  readonly sandboxed: boolean;
  readonly forceAsk: boolean;
  /** C0 §1: see `DecideInput.cardTurn`. */
  readonly cardTurn: boolean;
  /** Round 5: see `DecideInput.configRoots`. */
  readonly configRoots?: ReadonlyArray<string>;
  /** Final wave I3: see `DecideInput.deniedDirs`. */
  readonly deniedDirs?: ReadonlyArray<string>;
  /** Remote final wave I4: see `DecideInput.ownMcpServers`. */
  readonly ownMcpServers?: ReadonlyArray<string>;
  /**
   * Auto-mode approvals: see `DecideInput.writableRoots` (the temp dirs and `extraWritePaths`).
   * Ignored on a `forceAsk` turn, which never gets writable or remembered folders.
   */
  readonly writableRoots: ReadonlyArray<string>;
  /** See `DecideInput.folders`. */
  readonly folders?: ReadonlyArray<string>;
  /** Auto-mode approvals: see `DecideInput.projectRoot`. */
  readonly projectRoot?: string;
  /**
   * Auto-mode approvals: the credential roots and the data dir (`validateExtraWritePath`'s
   * `forbiddenRoots`), never offered as a remembered folder.
   */
  readonly forbiddenRoots?: ReadonlyArray<string>;
  /**
   * Final wave I1: the remote account whose turn this is (a `forceAsk` turn a person started in
   * chat); its asks are that person's (and the owner's) to answer, never another person's. Absent
   * when unknown (a board run): any person with the grant may answer, as before.
   */
  readonly accountId?: string;
  /** See `DecideInput.bot`. */
  readonly bot?: BotRules;
}

/** The raw `path` a `device_install_app` call names (trimmed, as the tool reads it), or "". */
const installRaw = (input: unknown): string => {
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>).path : undefined;
  return typeof raw === "string" ? raw.trim() : "";
};

/** `device_install_app` names an Xcode project to build (card 2026-12-08). */
const installProject = (input: unknown): boolean => {
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>).project : undefined;
  return typeof raw === "string" && raw.trim() !== "";
};

const installPath = (input: unknown): string => {
  const raw = installRaw(input);
  if (raw === "") return UNKNOWN_PATH;
  if (!isAbsolute(raw)) return raw;
  try {
    return physicalPath(raw);
  } catch {
    return raw;
  }
};

/**
 * The resolved target when it is outside `cwd` (or inside one of `excluded`), else None. Two
 * resolutions, and outside if EITHER is outside: physical (`..` after following symlinks, as
 * the kernel does) and lexical (`..` folded first, as a tool that normalizes the path would do).
 * Throws when anything cannot be resolved.
 */
const resolveOutside = (
  cwd: string,
  target: string,
  excluded: ReadonlyArray<string>,
): Option.Option<string> => {
  const realCwd = physicalPath(cwd);
  const outside = (real: string) =>
    !isInsideDir(realCwd, real) || excluded.some((dir) => isInsideExcluded(dir, real));
  const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
  const kernel = physicalPath(raw);
  if (outside(kernel)) return Option.some(kernel);
  const lexical = physicalPath(resolve(cwd, target));
  if (outside(lexical)) return Option.some(lexical);
  return Option.none();
};

const writeTarget = (input: unknown): unknown => {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  return record.file_path ?? record.notebook_path;
};

/** The outside-cwd path to show, or None when the request is inside the cwd. Never throws. */
const outsidePath = (
  cwd: string,
  toolName: string,
  input: unknown,
  blockedPath: string | undefined,
  excluded: ReadonlyArray<string>,
): Option.Option<string> => {
  if (blockedPath !== undefined) {
    // The agent itself flagged it: outside whatever it resolves to.
    try {
      return Option.some(physicalPath(isAbsolute(blockedPath) ? blockedPath : `${cwd}${sep}${blockedPath}`));
    } catch {
      return Option.some(blockedPath);
    }
  }
  if (!WRITE_TOOLS.includes(toolName)) return Option.none();
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return Option.some(UNKNOWN_PATH);
  try {
    return resolveOutside(cwd, target, excluded);
  } catch {
    // Anything we cannot resolve is treated as outside: the owner decides.
    return Option.some(target);
  }
};

/**
 * Auto-mode approvals: where an owner's turn asks to read, write or run, most → least restrictive.
 * - `unknown`: no path, or it cannot be resolved. Asks, never rememberable.
 * - `guarded`: inside `.aftermath/` (another card's worktree, board state), or Claude config or any
 *   project's `.aftermath/` under a remembered folder or writable root. Asks, never rememberable.
 * - `outside` / `project` (the main checkout, for a card thread): asks with "Always allow this folder".
 * - `writable`: the temp dirs and `extraWritePaths`: through in Auto, asks (rememberable) in Ask.
 * - `remembered` / `inside`: through to the mode rules.
 */
export type PathClass = "unknown" | "guarded" | "outside" | "project" | "writable" | "remembered" | "inside";

const CLASS_ORDER: ReadonlyArray<PathClass> = ["unknown", "guarded", "outside", "project", "writable", "remembered", "inside"];

/** What `classifyTarget` measures a path against; every list holds directories. */
export interface PathScope {
  readonly cwd: string;
  /** `DecideInput.folders`. */
  readonly folders?: ReadonlyArray<string>;
  /** `DecideInput.excluded`. */
  readonly excluded: ReadonlyArray<string>;
  /** `DecideInput.deniedDirs`. */
  readonly deniedDirs: ReadonlyArray<string>;
  /** `DecideInput.writableRoots`. */
  readonly writableRoots: ReadonlyArray<string>;
  /** `DecideInput.rememberedFolders`. */
  readonly rememberedFolders: ReadonlyArray<string>;
  /** `DecideInput.projectRoot`. */
  readonly projectRoot?: string;
  /** `DecideInput.configRoots`: roots whose rule files (`isRuleFile`) are guarded, as the cwd's and the project's. */
  readonly configRoots?: ReadonlyArray<string>;
}

/** A directory's physical path, or its spelled one when it cannot be resolved (not made yet). */
const realOrSpelled = (dir: string): string => {
  try {
    return physicalPath(dir);
  } catch {
    return dir;
  }
};

/**
 * Names no exemption covers, case-folded: `PROJECT_CLAUDE_DENIED`'s (`.claude`, `.mcp.json`) and
 * `.aftermath` (any project's card worktrees and board state, not only this thread's).
 */
const GUARDED_NAMES: ReadonlySet<string> = new Set(
  [...PROJECT_CLAUDE_DENIED, AFTERMATH_DIR].map((name) => name.toLowerCase()),
);

/**
 * No exemption ever covers a guarded entry beneath it: the part of `real` below `root` (a remembered
 * folder or a writable root that holds it) runs through a `.claude`, `.mcp.json` or `.aftermath`
 * segment, at any depth (the project's own config under an ancestor folder, a nested repo's, another
 * project's card worktree). Claude config's hooks and MCP servers run unsandboxed on a later turn, as
 * the sandbox's `PROJECT_CLAUDE_DENIED` rule says; another card's worktree is never this turn's to
 * touch. Case-folded, as `rememberableFolder`, so a case variant asks too.
 * Claude Code worktrees: `worktree`'s hop (`<repo>/.claude/worktrees/<name>`, a real linked worktree)
 * is left out; `widen` (a remembered folder) also scans from the folder's own first guarded segment,
 * so a folder remembered in `.claude/worktrees` covers its real worktrees only (`segmentsBelow`).
 */
const holdsGuardedEntry = (root: string, real: string, worktree: ClaudeWorktree | null, widen = false): boolean =>
  segmentsBelow(root, real, worktree, GUARDED_NAMES, widen).some((segment) => GUARDED_NAMES.has(segment.toLowerCase()));

/** A stored remembered folder that still resolves to exactly itself (no symlink swapped in, not gone). */
const isStillPhysical = (dir: string): boolean => {
  try {
    return physicalPath(dir) === dir;
  } catch {
    return false;
  }
};

/**
 * The class of `target` (a path, relative to `scope.cwd` when relative) and the physical path to
 * show. Both spellings (kernel and lexical, `targetCandidates`) are classified and the most
 * restrictive wins. Per spelling, the first match of: guarded (inside an `excluded` or `deniedDirs`
 * dir, case-folded, unless the cwd itself lies in that dir and the spelling in the cwd:
 * `writesDeniedDir`'s own-cwd rule), inside the cwd, remembered (a stored folder no longer physical
 * is ignored), project, writable, outside. A remembered or writable match whose path below that root
 * holds Claude config or any `.aftermath` (`holdsGuardedEntry`) is guarded instead.
 * C0 §1: before `inside`, a path is guarded, with `ruleFile` set, when it is a rule file
 * (`isRuleFile`) relative to the cwd, the project root or any `configRoots` entry; and guarded when
 * its part below the cwd runs through `.claude`, `.mcp.json` or `.aftermath` (`holdsGuardedEntry`:
 * measured from the cwd, so a card worktree's own place in `.aftermath/` stays exempt).
 * Never throws: a path that cannot be resolved is `unknown`.
 */
export const classifyTarget = (
  scope: PathScope,
  target: unknown,
): { readonly cls: PathClass; readonly path: string; readonly ruleFile?: true } => {
  if (typeof target !== "string" || target === "") return { cls: "unknown", path: UNKNOWN_PATH };
  try {
    const realCwd = physicalPath(scope.cwd);
    // As a remembered folder, one that is no longer itself (swapped for a symlink) is ignored.
    const folders = (scope.folders ?? []).filter(isStillPhysical);
    const guarded = [...scope.excluded, ...scope.deniedDirs].map(realOrSpelled);
    // Fail closed: a stored folder is physical when remembered; one whose physical path no longer
    // equals it (a component swapped for a symlink, or gone) is ignored, so its scope never follows
    // a symlink planted later (e.g. `rm -r x && ln -s ~ x`).
    const remembered = scope.rememberedFolders.filter(isStillPhysical);
    const writable = scope.writableRoots.map(realOrSpelled);
    const project = scope.projectRoot === undefined ? undefined : realOrSpelled(scope.projectRoot);
    const ruleRoots = [realCwd, ...folders, ...(project === undefined ? [] : [project]), ...(scope.configRoots ?? []).map(realOrSpelled)];
    // Claude Code worktrees: a target spelled with `.claude` or its `worktrees` in another case never
    // gets the worktree exemption (the physical path is canonical, so only the spelling shows it).
    const variant =
      spelledCaseVariant(isAbsolute(target) ? target : `${scope.cwd}${sep}${target}`) ||
      spelledCaseVariant(resolve(scope.cwd, target));
    /** The path below `root`, a Claude Code worktree's hop left out (`segmentsBelow`). */
    const below = (root: string, real: string, worktree: ClaudeWorktree | null, widen = false): string =>
      segmentsBelow(root, real, worktree, GUARDED_NAMES, widen).join(sep);
    // Case-folded containment, as a guard: `.Claude/x` and `claude.md` are the same files on a
    // case-insensitive volume, and over-matching only asks (or refuses a card turn) more. A remembered
    // folder never makes a rule file pass unasked, and neither does a Claude Code worktree's own.
    const isRule = (real: string, worktree: ClaudeWorktree | null): boolean =>
      ruleRoots.some((root) => isInsideExcluded(root, real) && isRuleFile(below(root, real, worktree))) ||
      remembered.some((dir) => isInsideExcluded(dir, real) && isRuleFile(below(dir, real, worktree, true))) ||
      (worktree !== null && isRuleFile(relative(worktree.top, real)));
    let ruleFile = false;
    const classOf = (real: string): PathClass => {
      // A real Claude Code worktree (`linkedClaudeWorktree`) the path lies in: its hop
      // (`.claude/worktrees/<name>`) is project code, not Claude config. Null: none, or not provably one.
      const worktree = variant ? null : linkedClaudeWorktree(real);
      // Case variants err toward asking. The guard matches case-folded (`isInsideExcluded`), so
      // `.AFTERMATH/...` is still guarded; the own-cwd exemption needs the target inside the cwd
      // exactly (`isInsideDir`), so `worktrees/A` never borrows `worktrees/a`'s exemption on a
      // case-sensitive volume. A same-folder case variant only asks.
      const isGuarded = guarded.some(
        (dir) => isInsideExcluded(dir, real) && ![realCwd, ...folders].some((own) => isInsideExcluded(dir, own) && isInsideDir(own, real)),
      );
      if (isRule(real, worktree)) {
        ruleFile = true;
        return "guarded";
      }
      if (isGuarded) return "guarded";
      if (isInsideDir(realCwd, real)) {
        if (!holdsGuardedEntry(realCwd, real, null)) return "inside";
        if (holdsGuardedEntry(realCwd, real, worktree)) return "guarded";
        // A Claude Code worktree under the cwd: another branch's code, classified as any folder
        // outside the cwd (remembered, the project, writable, or outside: asks with its folder).
      }
      const own = folders.find((dir) => isInsideDir(dir, real));
      if (own !== undefined) return holdsGuardedEntry(own, real, null) ? "guarded" : "inside";
      const rememberedBy = remembered.filter((dir) => isInsideDir(dir, real));
      if (rememberedBy.length > 0) {
        return rememberedBy.some((dir) => holdsGuardedEntry(dir, real, worktree, true)) ? "guarded" : "remembered";
      }
      // Case-folded, as a guard: over-matching the project only asks more.
      if (project !== undefined && isInsideExcluded(project, real)) return "project";
      const writableBy = writable.filter((dir) => isInsideDir(dir, real));
      if (writableBy.length > 0) return writableBy.some((dir) => holdsGuardedEntry(dir, real, worktree)) ? "guarded" : "writable";
      return "outside";
    };
    let best: { readonly cls: PathClass; readonly path: string } | undefined;
    for (const real of targetCandidates(scope.cwd, target)) {
      const cls = classOf(real);
      if (best === undefined || CLASS_ORDER.indexOf(cls) < CLASS_ORDER.indexOf(best.cls)) best = { cls, path: real };
    }
    if (best === undefined) return { cls: "unknown", path: target };
    return ruleFile ? { ...best, ruleFile: true } : best;
  } catch {
    // Anything we cannot resolve is unknown: the owner decides.
    return { cls: "unknown", path: target };
  }
};

/** The scope a `DecideInput` names (absent lists are empty). */
const scopeOf = (d: DecideInput): PathScope => ({
  cwd: d.cwd,
  excluded: d.excluded,
  deniedDirs: d.deniedDirs ?? [],
  writableRoots: d.writableRoots ?? [],
  rememberedFolders: d.rememberedFolders ?? [],
  ...(d.folders === undefined ? {} : { folders: d.folders }),
  ...(d.projectRoot === undefined ? {} : { projectRoot: d.projectRoot }),
  ...(d.configRoots === undefined ? {} : { configRoots: d.configRoots }),
});

/**
 * The adapters' PreToolUse hook rule: a write tool whose target is not `inside`, `remembered` or
 * `writable` (`classifyTarget`, symlinks resolved), so the hook routes it to the gate. The same
 * classifier as `decide`, so the scripted agent agrees with the gate. `scope` defaults to empty lists.
 */
export const isOutsideCwd = (
  cwd: string,
  toolName: string,
  input: unknown,
  excluded: ReadonlyArray<string> = [],
  sandboxed = false,
  scope: Partial<Omit<PathScope, "cwd" | "excluded">> = {},
): boolean => {
  // Task 5b fix round 2: forces the CLI's `canUseTool` (the gate) for a sandboxed install, past any allow rule.
  if (sandboxed && toolName === DEVICE_INSTALL_TOOL) return true;
  // Computer use: the access request always reaches the gate, past any allow rule.
  if (toolName === COMPUTER_ACCESS_TOOL || toolName === ADD_REPO_TOOL) return true;
  if (!WRITE_TOOLS.includes(toolName)) return false;
  try {
    const { cls } = classifyTarget(
      {
        cwd,
        excluded,
        deniedDirs: scope.deniedDirs ?? [],
        writableRoots: scope.writableRoots ?? [],
        rememberedFolders: scope.rememberedFolders ?? [],
        ...(scope.folders === undefined ? {} : { folders: scope.folders }),
        ...(scope.projectRoot === undefined ? {} : { projectRoot: scope.projectRoot }),
        ...(scope.configRoots === undefined ? {} : { configRoots: scope.configRoots }),
      },
      writeTarget(input),
    );
    return cls !== "inside" && cls !== "remembered" && cls !== "writable";
  } catch {
    return true;
  }
};

/**
 * Auto-mode approvals, rule 3 on an owner's turn: the ask a path calls for, or undefined to go on
 * to the mode rules. Reads go through in Auto; a sandboxed Bash in Auto too (its sandbox limits
 * what it writes); anything else with a path is classified (`classifyTarget`). An unattended
 * turn's (`cardTurn`) unsandboxed Bash in Auto asks only for a guarded path or Claude config: the owner let it write
 * outside its folder, and nobody is there to answer.
 */
const ownerPathAsk = (d: DecideInput): Decision | undefined => {
  const auto = d.mode === "auto";
  if (d.blockedPath !== undefined && READ_ONLY_TOOLS.includes(d.toolName) && auto) return undefined;
  if (d.blockedPath !== undefined && d.toolName === "Bash" && d.sandboxed === true && auto) return undefined;
  if (d.blockedPath === undefined && !WRITE_TOOLS.includes(d.toolName)) return undefined;
  const scope = scopeOf(d);
  // Most restrictive wins: a write tool's own target is classified even when the SDK flagged
  // another path, so a writable `blockedPath` never lets a guarded `file_path` through.
  const targets = [
    ...(d.blockedPath === undefined ? [] : [d.blockedPath]),
    ...(WRITE_TOOLS.includes(d.toolName) ? [writeTarget(d.input)] : []),
  ];
  let picked: { readonly cls: PathClass; readonly path: string } | undefined;
  for (const target of targets) {
    const next = classifyTarget(scope, target);
    if (picked === undefined || CLASS_ORDER.indexOf(next.cls) < CLASS_ORDER.indexOf(picked.cls)) picked = next;
  }
  if (picked === undefined) return undefined;
  const { cls, path } = picked;
  switch (cls) {
    case "unknown":
    case "guarded":
      return { kind: "ask", reason: "outside-cwd", path, allowAlways: false };
    case "project":
    case "outside":
      // Claude config anywhere (`~/.claude`) still asks: its hooks and servers run on later turns.
      if (auto && d.cardTurn === true && d.toolName === "Bash" && !path.split(sep).some((s) => GUARDED_NAMES.has(s.toLowerCase()))) {
        return undefined;
      }
      return { kind: "ask", reason: "outside-cwd", path, allowAlways: "folder" };
    case "writable":
      return auto ? undefined : { kind: "ask", reason: "outside-cwd", path, allowAlways: "folder" };
    case "remembered":
    case "inside":
      return undefined;
  }
};

/** The Claude config a project holds: hooks, MCP servers and settings run unsandboxed on a later turn. */
const PROJECT_CLAUDE_DIR = ".claude";
const PROJECT_MCP_FILE = ".mcp.json";

/**
 * Round 5 (owner ruling): a write tool whose target is, or lies under, `<root>/.claude` or is
 * `<root>/.mcp.json` for any root, by physical path (symlinks followed, as the kernel does) and by
 * lexical path (`..` folded first), as the outside-cwd rule resolves. Anything that cannot be
 * resolved counts as config (fail closed).
 */
const writesProjectConfig = (cwd: string, toolName: string, input: unknown, roots: ReadonlyArray<string>): boolean => {
  if (!WRITE_TOOLS.includes(toolName)) return false;
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return true;
  try {
    const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
    const candidates = [physicalPath(raw), physicalPath(resolve(cwd, target))];
    return [cwd, ...roots].some((root) => {
      const real = physicalPath(root);
      const guarded = [join(real, PROJECT_CLAUDE_DIR), join(real, PROJECT_MCP_FILE)];
      return candidates.some((c) => guarded.some((g) => isInsideExcluded(g, c)));
    });
  } catch {
    return true;
  }
};

/**
 * The physical spellings of a write tool's target: the kernel's (symlinks followed before `..`)
 * and the lexical one (`..` folded first), as `writesProjectConfig` resolves them. Throws when
 * either cannot be resolved.
 */
const targetCandidates = (cwd: string, target: string): ReadonlyArray<string> => {
  const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
  return [physicalPath(raw), physicalPath(resolve(cwd, target))];
};

/**
 * Final must-fix (a), owner ruling 2026-12-01: a write tool whose target lies outside every one of
 * the turn's roots (the cwd, the project root, its held worktrees), by either spelling, compared
 * case-folded on a case-insensitive volume (`isInsideExcluded`'s fold). A non-owner would otherwise
 * approve their own write to the owner's `~/.zshrc`, `~/.claude/settings.json`, `~/.claude.json`,
 * `~/Library/LaunchAgents` or another project's `.claude/`: host execution as the owner later.
 * Anything that cannot be resolved counts as outside (fail closed).
 */
const writesOutsideRoots = (cwd: string, toolName: string, input: unknown, roots: ReadonlyArray<string>): boolean => {
  if (!WRITE_TOOLS.includes(toolName)) return false;
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return true;
  try {
    const realRoots = [cwd, ...roots].map(physicalPath);
    return targetCandidates(cwd, target).some((c) => !realRoots.some((root) => isInsideExcluded(root, c)));
  } catch {
    return true;
  }
};

const ENOENT = "ENOENT";

/**
 * Final must-fix (b): a write tool whose existing target is not a regular file with a single link.
 * A hardlink to `.mcp.json` (or to a file under `.claude/`) has a name of its own, so the config
 * rule cannot see it, and a write in place changes the config. A missing target is fine; any other
 * failure to read it counts as linked (fail closed).
 */
const writesLinkedFile = (cwd: string, toolName: string, input: unknown): boolean => {
  if (!WRITE_TOOLS.includes(toolName)) return false;
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return true;
  try {
    return targetCandidates(cwd, target).some((c) => {
      try {
        const stats = lstatSync(c);
        return !stats.isFile() || stats.nlink > 1;
      } catch (error) {
        return (error as { code?: unknown } | null)?.code !== ENOENT;
      }
    });
  } catch {
    return true;
  }
};

/**
 * Final wave I3: a write tool whose target lies inside one of `dirs` (by either spelling, case-folded
 * on a case-insensitive volume), unless the turn's own cwd lies inside that dir and the target
 * inside the cwd. Anything that cannot be resolved counts as inside (fail closed).
 */
const writesDeniedDir = (cwd: string, toolName: string, input: unknown, dirs: ReadonlyArray<string>): boolean => {
  if (dirs.length === 0 || !WRITE_TOOLS.includes(toolName)) return false;
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return true;
  try {
    const realCwd = physicalPath(cwd);
    const candidates = targetCandidates(cwd, target);
    return dirs.some((dir) => {
      let real: string;
      try {
        real = physicalPath(dir);
      } catch {
        real = dir; // a `.aftermath/` not made yet: its spelled path
      }
      const ownCwd = isInsideExcluded(real, realCwd);
      return candidates.some((c) => isInsideExcluded(real, c) && !(ownCwd && isInsideExcluded(realCwd, c)));
    });
  } catch {
    return true;
  }
};

/** What a `forceAsk` (remote non-owner) turn's deny rules read: `decide`'s, also run again after an answer. */
export interface ForceAskDenyInput {
  readonly cwd: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly configRoots?: ReadonlyArray<string> | undefined;
  readonly deniedDirs?: ReadonlyArray<string> | undefined;
  readonly ownMcpServers?: ReadonlyArray<string> | undefined;
}

/**
 * The deny rules of a non-owner's turn (owner rulings, rounds 5 and final): refused, never asked
 * (the non-owner answers their own asks). Run by `decide` before any ask, again after an `allow`
 * (final wave I2: the target may have been swapped while the ask waited), and by the Claude
 * adapter's force-ask hook (final wave I4: a hook `deny` holds whatever other hooks answer).
 */
export const forceAskDenies = (d: ForceAskDenyInput): boolean =>
  // Remote final wave I4: only Aftermath's own MCP servers (fail closed: no list, no MCP tool).
  // (Closing patch: exact server match, MCP resource tools too; one shared check, `mcp-guard.ts`.)
  foreignMcpCall(d.toolName, d.input, d.ownMcpServers ?? []) ||
  // Round 5: the project's Claude config, however it is spelled (the Bash sandbox denies it too).
  writesProjectConfig(d.cwd, d.toolName, d.input, d.configRoots ?? []) ||
  // Final must-fix (a) and (b): anything outside the turn's roots, and a hardlinked file.
  writesOutsideRoots(d.cwd, d.toolName, d.input, d.configRoots ?? []) ||
  writesLinkedFile(d.cwd, d.toolName, d.input) ||
  // Final wave I3: `.aftermath/` (its card worktrees' scripts run as a suite's commands).
  writesDeniedDir(d.cwd, d.toolName, d.input, d.deniedDirs ?? []);

/** Where a reading tool looks: its folder or file, and a pattern that names one itself. */
const READS: Readonly<Record<string, ReadonlyArray<string>>> = { Read: ["file_path"], NotebookRead: ["notebook_path"], LS: ["path"], Grep: ["path", "glob"], Glob: ["path", "pattern"] };
/**
 * A tool that is not one of a bot's own, while someone the bot is shared with is asking: only
 * reading inside the project (`excluded` is not) goes through. What cannot be read counts as outside.
 */
export const botGuestDenies = (cwd: string, toolName: string, input: unknown, excluded: ReadonlyArray<string>): boolean => {
  const keys = READS[toolName];
  if (keys === undefined) return true;
  const at = (input ?? {}) as Record<string, unknown>;
  const folder = typeof at.path === "string" && at.path !== "" ? at.path : ".";
  try {
    return keys.some((key) => {
      const said = at[key];
      if (said === undefined || said === null || said === "") return key === "file_path" || key === "notebook_path";
      if (typeof said !== "string" || said.startsWith("~")) return true;
      if (key !== "glob" && key !== "pattern") return Option.isSome(resolveOutside(cwd, said, excluded));
      // Braces can hide a way out: "{..,src}/*".
      return said.includes("..") || isAbsolute(said) || /[{,]\s*[/~]/.test(said) || Option.isSome(resolveOutside(cwd, folder, excluded));
    });
  } catch {
    return true;
  }
};

/**
 * C0 §1: a card turn's write tool aimed at a rule file (`classifyTarget`'s `ruleFile`): refused,
 * nobody asked, with the path the agent reads in `ruleFileDenyMessage`. Undefined otherwise.
 */
const cardRuleFileDeny = (d: DecideInput): Decision | undefined => {
  if (d.cardTurn !== true || !WRITE_TOOLS.includes(d.toolName)) return undefined;
  const hit = classifyTarget(scopeOf(d), writeTarget(d.input));
  return hit.ruleFile === true ? { kind: "deny", message: ruleFileDenyMessage(hit.path) } : undefined;
};

/** The single approval policy, rules in order. */
export const decide = (d: DecideInput): Decision => {
  // Computer use (card 2026-12-11): before every mode and always-list, so nothing skips it. Access
  // to the owner's apps is the owner's to give, app by app, every time; never remembered. A card's,
  // an unattended or a non-owner's turn never gets the tool; if one calls it anyway, it is refused.
  if (d.toolName === COMPUTER_ACCESS_TOOL) {
    // Review: a sandboxed chat is refused too (another app could run what its agent wrote, unsandboxed).
    return d.cardTurn === true || d.forceAsk === true || d.sandboxed === true
      ? { kind: "deny" }
      : { kind: "ask", reason: "ask-mode", allowAlways: false };
  }
  // One more repository for the thread is the owner's to give, each time. Turns that may not ask never
  // get the tool; if one calls it anyway, it is refused.
  if (d.toolName === ADD_REPO_TOOL) {
    return d.cardTurn === true || d.forceAsk === true ? { kind: "deny" } : { kind: "ask", reason: "ask-mode", allowAlways: false };
  }
  // Task 5b fix round 2: before the mode and the always-list, so neither can skip it.
  if (d.sandboxed === true && d.toolName === DEVICE_INSTALL_TOOL) {
    // Card 2026-12-08: an Xcode project (no build path) is never built for a sandboxed chat.
    if (installRaw(d.input) === "" && installProject(d.input)) return { kind: "deny", message: DEVICE_SANDBOXED_BUILD_COPY };
    return { kind: "ask", reason: "device-install", path: installPath(d.input), allowAlways: false };
  }
  // C0 §1: before any mode, ask or always-list: rules change only in an owner chat.
  const ruleDeny = cardRuleFileDeny(d);
  if (ruleDeny !== undefined) return ruleDeny;
  // C1 §6: a card turn never waits on a human. Its question is refused with what to do instead;
  // its plan goes through, unless the turn runs in plan mode (the owner's explicit choice) or is a
  // non-owner's (`forceAsk`): a remote non-owner's plan still waits for the owner's "go".
  if (d.cardTurn === true && d.toolName === QUESTION_TOOL) return { kind: "deny", message: CARD_QUESTION_DENY_MESSAGE };
  if (d.cardTurn === true && d.toolName === PLAN_TOOL && d.mode !== "plan" && d.forceAsk !== true) {
    return { kind: "allow", plan: planText(d.input) };
  }
  // C1 §7: a card turn's progress note only writes that card's own note (the tool checks it): never asked.
  if (d.cardTurn === true && d.toolName === PROGRESS_TOOL) return { kind: "allow" };
  // 2026-12-12: so are its finding outcomes (only the findings that card holds).
  if (d.cardTurn === true && d.toolName === FINDING_OUTCOME_TOOL) return { kind: "allow" };
  // 2026-12-12: and its problem reports (they only add a line, a Metrics row, at most a harness card).
  if (d.cardTurn === true && d.toolName === PROBLEM_TOOL) return { kind: "allow" };
  // AFT-565: and its question for the owner (it only stops its own card at the run's end).
  if (d.cardTurn === true && d.toolName === ASK_OWNER_TOOL) return { kind: "allow" };
  // 2026-12-13: and its comments on its own card (the tool checks the card).
  if (d.cardTurn === true && d.toolName === COMMENT_TOOL) return { kind: "allow" };
  // Card fields: its own card's type, and a bug card's regression test record (the tools check the card).
  if (d.cardTurn === true && (d.toolName === TYPE_TOOL || d.toolName === BUG_TEST_TOOL)) return { kind: "allow" };
  // AFT-609: and its acceptance tests record (the tool checks the card; it only writes a card field).
  if (d.cardTurn === true && d.toolName === ACCEPTANCE_TOOL) return { kind: "allow" };
  // 2026-12-11: an owner's card turn runs its affected e2e tests without asking (the owner's "Run
  // the test suite outside the sandbox" already let the Test stage run them; the engine checks the
  // rest). A non-owner's turn falls through to its own rules (never allowed outright).
  if (d.cardTurn === true && d.toolName === PRECHECK_TOOL && d.forceAsk !== true) return { kind: "allow" };
  // AFT-600: so does its dependency install (the harness's own fixed install, the step it already
  // runs before every run of a card that changed its dependencies). A non-owner's falls through.
  if (d.cardTurn === true && d.toolName === DEPS_TOOL && d.forceAsk !== true) return { kind: "allow" };
  // A bot changes nothing here itself, and its own tools ask as its owner set them.
  if (d.bot !== undefined) {
    if (WRITE_TOOLS.includes(d.toolName)) return { kind: "deny", message: BOT_WRITE_DENY };
    if (d.bot.own(d.toolName)) return d.bot.asks(d.toolName, d.input) ? { kind: "ask", reason: "ask-mode", allowAlways: false } : { kind: "allow" };
    // Nobody is asked: the owner would be, for things someone else wants to look at.
    if (d.bot.guest !== undefined) {
      return d.blockedPath === undefined && !botGuestDenies(d.cwd, d.toolName, d.input, d.excluded) ? { kind: "allow" } : { kind: "deny", message: BOT_GUEST_DENY };
    }
    // Without its sandbox a command could change anything.
    if (d.toolName === "Bash" && (d.sandboxed !== true || d.bot.asksCommands === true)) return { kind: "ask", reason: "ask-mode", allowAlways: false };
    if (d.bot.closed && WEB_TOOLS.includes(d.toolName)) return { kind: "ask", reason: "ask-mode", allowAlways: false };
    // The app's other tools act outside its sandbox (a card, a device, a job): each time a yes.
    if (d.toolName.startsWith("mcp__") && !READ_ONLY_TOOLS.includes(d.toolName)) return { kind: "ask", reason: "ask-mode", allowAlways: false };
  }
  // A question is the owner's to answer in every mode (Auto included), and never remembered.
  if (d.toolName === QUESTION_TOOL) return { kind: "ask", reason: "ask-mode", allowAlways: false };
  // So is a plan Claude hands over: only the owner can say "go".
  if (d.toolName === PLAN_TOOL) return { kind: "ask", reason: "ask-mode", allowAlways: false };
  if (d.forceAsk === true) {
    // A non-owner's turn: the deny rules first, then today's outside-cwd rule, unchanged (none of
    // the owner's path classes apply: auto-mode approvals, decision 1).
    if (forceAskDenies(d)) return { kind: "deny" };
    const outside = outsidePath(d.cwd, d.toolName, d.input, d.blockedPath, d.excluded);
    if (Option.isSome(outside)) {
      return { kind: "ask", reason: "outside-cwd", path: outside.value, allowAlways: false };
    }
  } else {
    const ask = ownerPathAsk(d);
    if (ask !== undefined) return ask;
  }
  if (d.forceAsk === true && !READ_ONLY_TOOLS.includes(d.toolName)) return { kind: "ask", reason: "ask-mode", allowAlways: false };
  if (d.mode === "auto") return { kind: "allow" };
  if (READ_ONLY_TOOLS.includes(d.toolName)) return { kind: "allow" };
  if (d.alwaysAllowed.includes(d.toolName)) return { kind: "allow" };
  return { kind: "ask", reason: "ask-mode", allowAlways: true };
};

/** The owner's answer to a plan (`ExitPlanMode`): the mode to go on in, or what to change. */
export interface PlanAnswer {
  readonly mode?: PermissionMode;
  readonly feedback?: string;
}

/** What Claude reads when the owner sends its plan back. */
export const planFeedbackMessage = (feedback: string): string =>
  `The user wants changes to the plan before you start. Stay in plan mode, revise the plan, and present it again. Their feedback: ${feedback}`;

interface Pending {
  readonly threadId: string;
  readonly turnId: string;
  readonly toolName: string;
  /** What it asks, in words, for the "Needs you" list; absent on a view's own ask (it is not listed). */
  readonly words?: ReturnType<typeof waitingWords>;
  readonly allowAlways: boolean;
  /**
   * Fix round 3 / round 4 (R3-1): any `device_install_app` request is the owner's to answer, whatever
   * its reason. Final wave I1 (owner ruling): so is every request of a turn that is not a remote
   * non-owner's (`forceAsk` false): approving an owner's unsandboxed Bash is host exec as the owner.
   */
  readonly ownerOnly: boolean;
  /** Final wave I1: a person's turn (`TurnGate.accountId`): another person may not answer it. */
  readonly turnAccountId: string | undefined;
  /** Auto-mode approvals: the thread's project, whose folders `approve-folder` adds to. */
  readonly projectId: string;
  /** Auto-mode approvals: the folder "Always allow this folder" remembers; absent: none offered. */
  readonly folder: string | undefined;
  /** "Always allow all worktrees of this repo" (`<repo>/.claude/worktrees`); absent: none offered. */
  readonly worktreesFolder?: string | undefined;
  readonly deferred: Deferred.Deferred<ApproveOutcome>;
  /** MCP Apps: a view's own call, asked outside any running turn; it never sets the thread's status. */
  readonly app?: boolean;
  /** Computer use: the apps a `computer_request_access` names; the owner's answer grants some of them. */
  readonly computerApps?: ReadonlyArray<string>;
}

/** How long a view's ask waits for the owner before it is cancelled (spec 2026-12-07 §3.4). */
export const APP_ASK_TIMEOUT_MS = 10 * 60_000;

export class ApprovalGate extends Context.Service<
  ApprovalGate,
  {
    /** Opens `turnId` for approvals; asks for any other turn of the thread are denied. */
    readonly beginTurn: (threadId: string, turnId: string) => Effect.Effect<void>;
    /**
     * `onOpened` runs once the request is persisted and pending (under the thread lock), with
     * its request id and the persisted event's time: the owner is now being asked (phase 9's
     * notifier input). It never runs for a policy decision that asks nobody.
     */
    readonly approve: (
      threadId: string,
      turnId: string,
      ask: ToolAsk,
      /** Review M1: required (an omitted gate used to default `forceAsk` to false: fail open). */
      turnGate: TurnGate,
      onOpened?: (requestId: string, at: string) => Effect.Effect<void>,
    ) => Effect.Effect<ApproveOutcome>;
    /**
     * `actor`: the remote account answering (remote-access Task 11), stored on the resolution.
     * `actorIsOwner`: that account is the host's owner (a `device-install` request needs it).
     */
    readonly respond: (
      threadId: string,
      requestId: string,
      decision: ApprovalDecision,
      actor?: Actor,
      actorIsOwner?: boolean,
      /** A question's answers: an `approve` of an `AskUserQuestion` request hands them to the agent. */
      answers?: QuestionAnswers,
      /** A plan (`ExitPlanMode`): the mode an approval goes on in, or the feedback a denial sends back. */
      plan?: PlanAnswer,
    ) => Effect.Effect<void, ApprovalNotPending | ApprovalOwnerOnly>;
    /** The tool a pending request of the thread asks about; undefined when none is pending. */
    readonly pendingTool: (threadId: string, requestId: string) => string | undefined;
    /** What the thread's oldest pending request asks, for the workspace; undefined when none waits. */
    readonly waiting: (threadId: string) => ThreadWaiting | undefined;
    /**
     * MCP Apps (spec 2026-12-07 §3.4): a view's `tools/call` in an owner chat, decided as the model's
     * own call would be (the thread's mode and always-list). An ask opens on `turnId` (the view's
     * turn) whether or not a turn runs, and never changes the thread's status. A card's or an
     * unattended chat's view is refused: nobody owns the click there.
     */
    readonly approveAppCall: (threadId: string, turnId: string, ask: ToolAsk) => Effect.Effect<ApproveOutcome>;
    /**
     * MCP Apps: the thread's views' own asks end now (→ deny), with nothing written: the thread is
     * being deleted. Their RPCs answer "not allowed" at once instead of after the 10-minute timeout.
     */
    readonly cancelAppAsks: (threadId: string) => Effect.Effect<void>;
    /**
     * Cancels every pending request of the thread's turns (→ deny) and closes it for new ones. A
     * view's own asks (`approveAppCall`) are left waiting: they belong to no turn.
     */
    readonly cancelAll: (threadId: string) => Effect.Effect<void>;
    /** Diagnostics: counts only. */
    readonly stats: () => { readonly pending: number; readonly openTurns: number };
  }
>()("aftermath/ApprovalGate") {}

export const approvalGateLayer = Layer.effect(
  ApprovalGate,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const hub = yield* ThreadHub;
    const pending = new Map<string, Pending>();
    /** threadId → the turn currently allowed to ask. */
    const openTurns = new Map<string, string>();

    const pendingOf = (threadId: string) =>
      [...pending.entries()].filter(([, p]) => p.threadId === threadId);

    const approve = (
      threadId: string,
      turnId: string,
      ask: ToolAsk,
      turnGate: TurnGate,
      onOpened?: (requestId: string, at: string) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        // The thread's current mode and always-list, read on every call (the turn's own sandbox
        // and non-owner facts come from `turnGate`, fixed at the turn's start: fix round 3).
        const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
        if (Option.isNone(thread)) return "deny" as const;
        // The thread's own workdir (a card's worktree, or the project root) is the boundary.
        const workdir = yield* workdirFor(thread.value.projectId, threadId).pipe(
          Effect.provideContext(db),
          Effect.option,
        );
        if (Option.isNone(workdir)) return "deny" as const;
        const excluded = yield* excludedFor(threadId).pipe(Effect.provideContext(db));
        // Auto-mode approvals: the owner's path classes, never a non-owner's (decision 1). The
        // project's remembered folders are read on every ask, never cached: a removed one stops
        // applying at once.
        const owner = !turnGate.forceAsk;
        const rememberedFolders = owner
          ? (yield* AllowedPaths.list(thread.value.projectId).pipe(Effect.provideContext(db))).map((row) => row.path)
          : [];
        const denyInput: ForceAskDenyInput = {
          cwd: workdir.value.path,
          toolName: ask.toolName,
          input: ask.input,
          configRoots: turnGate.configRoots,
          deniedDirs: turnGate.deniedDirs,
          ownMcpServers: turnGate.ownMcpServers,
        };
        const decided = decide({
          ...denyInput,
          mode: thread.value.permissionMode,
          excluded,
          alwaysAllowed: thread.value.alwaysAllowedTools,
          blockedPath: ask.blockedPath,
          sandboxed: turnGate.sandboxed,
          forceAsk: turnGate.forceAsk,
          cardTurn: turnGate.cardTurn,
          bot: turnGate.bot,
          ...(owner
            ? {
                writableRoots: turnGate.writableRoots,
                rememberedFolders,
                ...(turnGate.folders === undefined ? {} : { folders: turnGate.folders }),
                ...(turnGate.projectRoot === undefined ? {} : { projectRoot: turnGate.projectRoot }),
              }
            : {}),
        });
        if (decided.kind === "allow") {
          // C1 §6: a card turn's plan went through with nobody asked: it goes on the card's activity.
          // The plan is approved either way: a line that could not be written is logged, never
          // turned into a deny the agent would read as "the user did not approve the plan".
          const plan = decided.plan;
          if (plan !== undefined) {
            yield* Effect.gen(function* () {
              const card = yield* Threads.activeCardOf(threadId);
              if (Option.isSome(card)) yield* CardActivity.addAfter(card.value, CardActivity.planAutoApprovedLine(plan));
            }).pipe(
              Effect.provideContext(db),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.sync(() => console.error(`[server] thread ${threadId} plan activity line not recorded`)),
              ),
            );
          }
          return "allow" as ApproveOutcome;
        }
        if (decided.kind === "deny") {
          return (decided.message === undefined ? "deny" : { denyMessage: decided.message }) as ApproveOutcome;
        }
        if (turnGate.bot?.away !== undefined) return { denyMessage: turnGate.bot.away(ask.toolName, ask.input) } as ApproveOutcome;
        // "Always allow this folder": the folder it would remember, or no offer at all when that
        // folder is a dangerous one (`rememberableFolder`).
        const folderAsk = decided.reason === "outside-cwd" && decided.allowAlways === "folder";
        const offered = folderAsk ? rememberableFolders(decided.path, homedir(), turnGate.forbiddenRoots ?? []) : null;
        const folder = offered?.folder ?? null;
        // "Always allow all worktrees of this repo": only beside a folder offer in a Claude Code worktree.
        const worktreesFolder = offered?.worktrees;
        const decision: typeof decided =
          folderAsk && folder === null ? { ...decided, allowAlways: false } : decided;

        const requestId = randomUUID();
        const deferred = yield* Deferred.make<ApproveOutcome>();
        // Registering and persisting the request share the thread lock with
        // cancelAll, so a request can never land after its turn was closed.
        const opened = yield* hub.serialize(threadId, (append) =>
          Effect.gen(function* () {
            if (openTurns.get(threadId) !== turnId) return false;
            pending.set(requestId, {
              threadId,
              turnId,
              toolName: ask.toolName,
              words: { ...waitingWords(ask.toolName, ask.input), ...(turnGate.bot?.guest === undefined ? {} : { by: turnGate.bot.guest.name }) },
              // "Always allow this tool" only: a `"folder"` ask never adds its tool to the always-list.
              allowAlways: decision.allowAlways === true,
              // Round 4 (R3-1): keyed on the tool, not the reason: an unsandboxed ask-mode install
              // asks with reason `ask-mode` and is still the owner's alone. Final wave I1: and every
              // ask of a turn that is not a remote non-owner's.
              ownerOnly: ask.toolName === DEVICE_INSTALL_TOOL || !turnGate.forceAsk || turnGate.bot !== undefined,
              turnAccountId: turnGate.forceAsk ? turnGate.accountId : undefined,
              projectId: thread.value.projectId,
              folder: folder ?? undefined,
              worktreesFolder,
              deferred,
              ...(ask.toolName === COMPUTER_ACCESS_TOOL ? { computerApps: computerAccessApps(ask.input) } : {}),
            });
            const event = yield* append(turnId, {
              type: "approval-request",
              requestId,
              toolCallId: ask.toolCallId,
              toolName: ask.toolName,
              input: ask.input,
              reason: decision.reason,
              path: decision.reason === "ask-mode" ? null : decision.path,
              allowAlways: decision.allowAlways,
              ...(folder === null ? {} : { folder }),
              ...(worktreesFolder === undefined ? {} : { worktreesFolder }),
            });
            yield* hub.setStatus(threadId, "awaiting-approval");
            if (onOpened !== undefined) yield* onOpened(requestId, event.at);
            return true;
          }),
        );
        if (!opened) return "deny" as const;
        // The agent may stop waiting (the SDK aborts its canUseTool call, or the stream is
        // cut): the card must not stay answerable for a tool that will never run.
        const answer = yield* Deferred.await(deferred).pipe(
          Effect.onInterrupt(() => abandon(threadId, requestId)),
        );
        // Final wave I2: the non-owner chose when to answer; a target swapped meanwhile (a symlink
        // or hardlink to config, or out of the roots) is refused now. The race between this check
        // and the tool's own write is parked (owner ruling): it is milliseconds, not the answer's wait.
        if (answer === "allow" && turnGate.forceAsk && forceAskDenies(denyInput)) return "deny" as const;
        // Fix round 3: the install may only read what the owner was shown (`install-approvals.ts`).
        if (answer === "allow" && decision.reason === "device-install") recordApprovedInstall(threadId, installRaw(ask.input), decision.path);
        return answer;
      });

    const approveAppCall = (threadId: string, turnId: string, ask: ToolAsk) =>
      Effect.gen(function* () {
        const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
        if (Option.isNone(thread) || thread.value.card !== undefined || thread.value.unattended === true) return "deny" as const;
        const workdir = yield* workdirFor(thread.value.projectId, threadId).pipe(Effect.provideContext(db), Effect.option);
        if (Option.isNone(workdir)) return "deny" as const;
        const excluded = yield* excludedFor(threadId).pipe(Effect.provideContext(db));
        const decided = decide({
          cwd: workdir.value.path,
          toolName: ask.toolName,
          input: ask.input,
          mode: thread.value.permissionMode,
          excluded,
          alwaysAllowed: thread.value.alwaysAllowedTools,
          sandboxed: false,
          forceAsk: false,
          cardTurn: false,
        });
        if (decided.kind === "allow") return "allow" as ApproveOutcome;
        if (decided.kind === "deny") return "deny" as ApproveOutcome;
        const requestId = randomUUID();
        const deferred = yield* Deferred.make<ApproveOutcome>();
        yield* hub.serialize(threadId, (append) =>
          Effect.gen(function* () {
            pending.set(requestId, {
              threadId,
              turnId,
              toolName: ask.toolName,
              allowAlways: decided.allowAlways === true,
              ownerOnly: true,
              turnAccountId: undefined,
              projectId: thread.value.projectId,
              folder: undefined,
              deferred,
              app: true,
            });
            yield* append(turnId, {
              type: "approval-request",
              requestId,
              toolCallId: ask.toolCallId,
              toolName: ask.toolName,
              input: ask.input,
              reason: "ask-mode",
              path: null,
              allowAlways: decided.allowAlways === true,
              app: true,
            });
          }),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.timeoutOrElse({ duration: APP_ASK_TIMEOUT_MS, orElse: () => Effect.succeed("deny" as ApproveOutcome) }),
          Effect.ensuring(abandon(threadId, requestId)),
        );
      });

    /** Cancels one request whose waiter is gone; a no-op once it was answered or cancelled. */
    const abandon = (threadId: string, requestId: string) =>
      hub
        .serialize(threadId, (append) =>
          Effect.gen(function* () {
            const request = pending.get(requestId);
            if (request === undefined) return;
            pending.delete(requestId);
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: "cancelled",
            });
            yield* settleStatus(threadId);
          }),
        )
        // Best effort (e.g. the database is closing at shutdown): boot recovery cancels
        // whatever is still pending.
        .pipe(Effect.catchCause(() => Effect.void));

    /** After a resolution (under the thread lock): back to `running` once nothing else waits. */
    const settleStatus = (threadId: string) =>
      Effect.suspend(() =>
        hub.status(threadId) !== "awaiting-approval"
          ? Effect.void
          : pendingOf(threadId).every(([, p]) => p.app === true)
            ? hub.setStatus(threadId, "running")
            : // Another request is next in line: the list says what that one asks.
              hub.workspaceChanged,
      );

    const respond = (
      threadId: string,
      requestId: string,
      decision: ApprovalDecision,
      actor?: Actor,
      actorIsOwner?: boolean,
      answers?: QuestionAnswers,
      plan?: PlanAnswer,
    ) =>
      hub
        .serialize(threadId, (append) =>
          Effect.gen(function* () {
            const request = pending.get(requestId);
            if (request === undefined || request.threadId !== threadId) {
              return yield* Effect.fail(new ApprovalNotPending({ requestId }));
            }
            // Fix round 3 (owner ruling): an install is answered by this Mac or the owner's own Mac only;
            // final wave I1: so is any ask of the owner's turns, and a person's turn is that person's.
            const person = actor !== undefined && actorIsOwner !== true;
            if (person && (request.ownerOnly || (request.turnAccountId !== undefined && request.turnAccountId !== actor.accountId))) {
              return yield* Effect.fail(new ApprovalOwnerOnly({ requestId }));
            }
            // approve-always on a request that cannot be remembered is a single approve. Round 4
            // (R3-1): so is a remote non-owner's: only this Mac or the owner's own Mac may make a
            // tool skip asking on this thread from now on.
            const local = actor === undefined || actorIsOwner === true;
            const remember = decision === "approve-always" && request.allowAlways && local;
            // Auto-mode approvals: `approve-folder` remembers the request's folder for the project,
            // only when one was offered and from this Mac or the owner's; otherwise a single approve.
            // `approve-worktrees` remembers the request's `worktreesFolder` the same way (recorded as
            // `approve-folder`: a folder was remembered).
            const offeredFolder =
              decision === "approve-folder" ? request.folder : decision === "approve-worktrees" ? request.worktreesFolder : undefined;
            const rememberFolder = offeredFolder !== undefined && local ? offeredFolder : undefined;
            const recorded: ApprovalResolution =
              (decision === "approve-always" && !remember) ||
              ((decision === "approve-folder" || decision === "approve-worktrees") && rememberFolder === undefined)
                ? "approve"
                : decision === "approve-worktrees"
                  ? "approve-folder"
                  : decision;
            // Every write happens before the approval takes effect: if one fails, the request
            // stays pending and can be answered again (both writes are idempotent).
            if (remember) {
              yield* Threads.addAlwaysAllowed(threadId, request.toolName).pipe(
                Effect.provideContext(db),
              );
            }
            if (rememberFolder !== undefined) {
              yield* AllowedPaths.add(request.projectId, rememberFolder).pipe(Effect.provideContext(db));
            }
            // A question approved with answers: the answers are stored with the resolution (the
            // card shows them after a reload) and handed to the agent as the tool's input.
            // A plan approved: the thread goes on in the mode the owner picked (Ask unless Auto was
            // picked; never back to Plan), written before the agent is let go. Only this Mac or the
            // owner's own may pick Auto (a remote non-owner may only set Ask, as with SetPermissionMode).
            const isPlan = request.toolName === PLAN_TOOL;
            const planMode: PermissionMode | undefined = isPlan && decision !== "deny" ? (plan?.mode === "auto" && local ? "auto" : "ask") : undefined;
            const feedback = isPlan && decision === "deny" ? plan?.feedback?.trim() || undefined : undefined;
            if (planMode !== undefined) {
              yield* Threads.setPermissionMode(threadId, planMode).pipe(Effect.provideContext(db));
              yield* hub.workspaceChanged;
            }
            const question = request.toolName === QUESTION_TOOL;
            const answered = decision !== "deny" && question && answers !== undefined ? answers : undefined;
            // Computer use: only the apps the owner switched on in the dialog, which shows each one's
            // tier. A bare approve (a notification, voice, an older client) never saw the tiers or the
            // per-app switches: it allows nothing. None allowed is a deny; the agent may ask again.
            const computerApps = request.computerApps;
            const computerAllowed =
              computerApps === undefined || decision === "deny" || answers === undefined
                ? []
                : computerApps.filter((app) => answers[app] === COMPUTER_ANSWER_ALLOW);
            const computerAnswers =
              computerApps === undefined || decision === "deny"
                ? undefined
                : Object.fromEntries(computerApps.map((app) => [app, computerAllowed.includes(app) ? COMPUTER_ANSWER_ALLOW : "deny"]));
            // A question "approved" with no answers (a voice "approve", an older client's button)
            // gives the agent nothing to read: it counts as skipped. An access request with no app allowed is denied.
            const skipped = (question && answered === undefined) || (computerApps !== undefined && decision !== "deny" && computerAllowed.length === 0);
            yield* append(
              request.turnId,
              {
                type: "approval-resolved",
                requestId,
                decision: skipped ? "deny" : recorded,
                ...(answered === undefined ? {} : { answers: answered }),
                ...(computerAnswers === undefined || skipped ? {} : { answers: computerAnswers }),
                ...(planMode === undefined ? {} : { mode: planMode }),
                ...(feedback === undefined ? {} : { feedback }),
              },
              actor,
            );
            pending.delete(requestId);
            // Granted before the tool runs (it only reports them); the tool never grants.
            if (computerApps !== undefined && !skipped) grantComputerApps(threadId, computerAllowed);
            yield* Deferred.succeed(
              request.deferred,
              feedback !== undefined
                ? { denyMessage: planFeedbackMessage(feedback) }
                : decision === "deny" || skipped
                  ? "deny"
                  : answered === undefined
                    ? "allow"
                    : { answers: answered },
            );
            yield* settleStatus(threadId);
          }),
        );

    const cancelAll = (threadId: string) =>
      hub.serialize(threadId, (append) =>
        Effect.gen(function* () {
          openTurns.delete(threadId);
          // Round 4 (deferred minor): approved installs whose call never ran end with their turn.
          clearApprovedInstalls(threadId);
          // Computer use: Stop (and a turn's end) kills the chat's running app actions at once.
          stopComputer(threadId);
          for (const [requestId, request] of pendingOf(threadId)) {
            // A view's own ask (MCP Apps) is no turn's: it outlives turn ends and interrupts, and
            // ends on its answer, its 10-minute timeout or a restart's recovery.
            if (request.app === true) continue;
            pending.delete(requestId);
            // Unblock the agent before the write, so a DB failure cannot leave it waiting.
            yield* Deferred.succeed(request.deferred, "deny");
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: "cancelled",
            });
          }
          yield* settleStatus(threadId);
        }),
      );

    const cancelAppAsks = (threadId: string) =>
      Effect.gen(function* () {
        for (const [requestId, request] of pendingOf(threadId)) {
          if (request.app !== true) continue;
          pending.delete(requestId);
          yield* Deferred.succeed(request.deferred, "deny");
        }
      });

    const beginTurn = (threadId: string, turnId: string) =>
      Effect.sync(() => {
        openTurns.set(threadId, turnId);
      });

    return ApprovalGate.of({
      beginTurn,
      approve,
      approveAppCall,
      respond,
      pendingTool: (threadId, requestId) => {
        const request = pending.get(requestId);
        return request === undefined || request.threadId !== threadId ? undefined : request.toolName;
      },
      waiting: (threadId) => {
        for (const [requestId, p] of pending) {
          if (p.threadId === threadId && p.words !== undefined) return { requestId, ...p.words };
        }
        return undefined;
      },
      cancelAll,
      cancelAppAsks,
      stats: () => ({ pending: pending.size, openTurns: openTurns.size }),
    });
  }),
);
