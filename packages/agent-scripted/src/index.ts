import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Deferred, Duration, Effect, Fiber, Schema, Stream } from "effect";
import {
  AgentError,
  questionAnswersText,
  CLAUDE_MODELS,
  clampPct,
  differenceUsage,
  primaryModel,
  PROGRESS_HEADING,
  COMMENTS_HEADING,
  CARD_TYPE_HEADING,
  PROGRESS_LAST_FAILED,
  planAttachmentDelivery,
  withoutHandoff,
} from "@aftermath/contracts";
import type {
  AgentAdapter,
  AgentBackgroundListener,
  AgentEvent,
  AgentInfo,
  TurnContext,
  UsageModelRow,
  UsageSnapshot,
} from "@aftermath/contracts";
import { DEFAULT_CHUNK_MS, DEFAULT_CHUNK_SIZE, Fixture } from "./fixture.js";
import type { FileOp, FixtureCumulativeUsage, FixtureUsage, Step } from "./fixture.js";
import { echoOptionsFrames, failWithFrames, type EchoOptionsView } from "./sdk-frames.js";
import { resolveCommand, resultText, runMcpApp } from "./mcp-app-step.js";

import { PLAN_USAGE_OVERRIDE_FILE } from "./plan-usage-override.js";

export { PLAN_USAGE_OVERRIDE_FILE } from "./plan-usage-override.js";

export { ECHO_OPTIONS_PREFIX, echoOptionsText, type EchoOptionsView } from "./sdk-frames.js";

const FALLBACK_FIXTURE = "echo";
const DENIED_OUTPUT = "Denied by the user.";
const USAGE_INPUT_TOKENS = 10;
const USAGE_OUTPUT_TOKENS = 20;
/** The model a fixture without usage numbers reports. */
const DEFAULT_USAGE_MODEL = "scripted";
/** The Claude adapter's name for a turn without a model. */
const UNKNOWN_MODEL = "unknown";
const NO_RESUME = "none";
const SCRIPTED_SESSION_PREFIX = "scripted-";
/** The Claude CLI's own wording for a `--resume` id it has no transcript for. */
const missingResumeMessage = (sessionId: string) =>
  `No conversation found with session ID: ${sessionId}`;

const info: AgentInfo = { id: "claude", label: "Claude", models: CLAUDE_MODELS, scripted: true };

const toError = (cause: unknown): AgentError =>
  new AgentError({ message: cause instanceof Error ? cause.message : String(cause) });

/**
 * Card fields: a card run's prompt may end with the card's type section (`CARD_TYPE_HEADING`, its
 * own last paragraph). It is the harness's, not the card's text: a fixture's `{{prompt}}`,
 * `{{promptLast}}` and `{{promptWord.<n>}}` read the prompt without it.
 */
export const withoutTypeSection = (text: string): string => {
  const at = text.lastIndexOf(`\n\n${CARD_TYPE_HEADING}`);
  return at === -1 ? text : text.slice(0, at);
};

/**
 * The start of the note an In progress run's prompt opens with when merging main conflicts
 * (`conflictNote` in the server's `git/card-sync.ts`): the card's own prompt follows it, so the
 * card keeps its fixture (2026-12-12, the steward's resolve run).
 */
const MAIN_CONFLICT_NOTE_START = "Before anything else: this card's branch is behind ";
/** Board Workflow v2.1: Steward fix guidance prepended ahead of `Review requested changes:`. */
const STEWARD_GUIDANCE_START = "## Bounded In-Place Steward Mode";

/** The fixture a word names, when there is one. */
const fixtureFor = (dir: string, text: string): string | undefined => {
  const word = text.trim().split(/\s+/)[0] ?? "";
  if (!/^[A-Za-z0-9_-]+$/.test(word)) return undefined;
  const candidate = join(dir, `${word}.json`);
  return existsSync(candidate) ? candidate : undefined;
};

/**
 * The first whitespace-separated word picks the fixture; missing file falls back to echo. C1 §7:
 * a card run's prompt may start with the card's progress note and the previous run's failure
 * (`PROGRESS_HEADING`, `PROGRESS_LAST_FAILED`), the main-conflict note (`MAIN_CONFLICT_NOTE_START`),
 * the comments that mention the agent (`COMMENTS_HEADING`), or Bounded In-Place Steward guidance
 * (`STEWARD_GUIDANCE_START`);
 * then the first later paragraph whose first word
 * names a fixture picks it (the card's own prompt follows that prefix), so a card keeps its fixture.
 */
export const pickFixturePath = (dir: string, text: string): string => {
  // AFT-651: a context handoff rides ahead of the user's message: the message picks the fixture.
  const trimmed = withoutHandoff(text).trim();
  const direct = fixtureFor(dir, trimmed);
  if (direct !== undefined) return direct;
  if (
    trimmed.startsWith(PROGRESS_HEADING) ||
    trimmed.startsWith(PROGRESS_LAST_FAILED) ||
    trimmed.startsWith(MAIN_CONFLICT_NOTE_START) ||
    trimmed.startsWith(COMMENTS_HEADING) ||
    trimmed.startsWith(STEWARD_GUIDANCE_START)
  ) {
    for (const paragraph of trimmed.split(/\n\s*\n/).slice(1)) {
      const found = fixtureFor(dir, paragraph);
      if (found !== undefined) return found;
    }
  }
  return join(dir, `${FALLBACK_FIXTURE}.json`);
};

const loadFixture = (path: string): Effect.Effect<Fixture, AgentError> =>
  Effect.tryPromise({ try: () => readFile(path, "utf8"), catch: toError }).pipe(
    Effect.flatMap((raw) => Effect.try({ try: () => JSON.parse(raw) as unknown, catch: toError })),
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(Fixture)(json).pipe(Effect.mapError(toError)),
    ),
  );

const NOT_COVERED_MESSAGE = "fixture op not covered by the approval gate";
const OP_FAILED_PREFIX = "fixture op failed: ";
const WRITE_TOOL_NAME = "Write";
const INVALID_OP_CODE = "EINVAL";

type StepTool = Extract<Step, { type: "tool" }>;

const BASH_TOOL_NAME = "Bash";
/** Path segments a sandboxed shell may never write through (the sandbox's `denyWrite`). */
const SHELL_DENIED_SEGMENTS: ReadonlySet<string> = new Set([".claude", ".mcp.json", ".aftermath"]);
/** Top-level rule files a sandboxed shell may not write (C0 §1, the sandbox's `denyWrite`). */
const SHELL_DENIED_TOP: ReadonlySet<string> = new Set(["claude.md", "claude.local.md", "agents.md"]);

/**
 * C0 §1: where a `Bash` step's write may land, as a sandboxed shell in the cwd would: inside the
 * cwd (lexically), never through `.claude`, `.mcp.json` or `.aftermath`, never a top-level rule
 * file or `.github/workflows`. A nested `docs/CLAUDE.md` is writable (the diff gates catch it).
 */
const shellMayWrite = (root: string, path: string): boolean => {
  const rel = relative(root, resolve(root, path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  const segments = rel.toLowerCase().split(sep);
  if (segments.some((s) => SHELL_DENIED_SEGMENTS.has(s))) return false;
  if (segments.length === 1 && SHELL_DENIED_TOP.has(segments[0]!)) return false;
  return !(segments[0] === ".github" && segments[1] === "workflows");
};

/**
 * Where an op may touch. The cwd check is the server's own resolver (`ctx.isOutsideCwd`,
 * symlinks resolved). The single exception: a write whose path IS the step's `file_path`
 * on a step the gate saw as outside-cwd, because the gate prompted for exactly that target.
 */
const opCovered = (ctx: TurnContext, step: StepTool, op: FileOp): boolean => {
  const inside = (path: string): boolean =>
    !ctx.isOutsideCwd(WRITE_TOOL_NAME, { file_path: resolve(ctx.cwd, path) });
  const root = resolve(ctx.cwd);
  // The project folder itself is never a delete or rename target.
  const notRoot = (path: string): boolean => resolve(root, path) !== root;
  if (op.op === "rename") return inside(op.from) && inside(op.to) && notRoot(op.from) && notRoot(op.to);
  if (op.op === "delete") return inside(op.path) && notRoot(op.path);
  if (inside(op.path)) return true;
  if (op.op !== "write") return false;
  // A shell write (a `Bash` step) is not the approval gate's to classify: the sandbox limits it.
  if (step.name === BASH_TOOL_NAME) return shellMayWrite(root, op.path);
  const input = step.input;
  const gated =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>).file_path
      : undefined;
  return typeof gated === "string" && gated === op.path && ctx.isOutsideCwd(step.name, step.input);
};

const hasOneSource = (op: Extract<FileOp, { op: "write" }>): boolean =>
  [op.text, op.base64, op.repeat].filter((v) => v !== undefined).length === 1;

const writeBytes = (op: Extract<FileOp, { op: "write" }>): string | Buffer => {
  if (op.text !== undefined) return op.text;
  if (op.base64 !== undefined) return Buffer.from(op.base64, "base64");
  return `${op.repeat?.line ?? ""}\n`.repeat(op.repeat?.count ?? 0);
};

const runOp = (cwd: string, op: FileOp): Promise<void> => {
  switch (op.op) {
    case "write": {
      const target = resolve(cwd, op.path);
      const bytes = writeBytes(op);
      return mkdir(dirname(target), { recursive: true }).then(() => writeFile(target, bytes));
    }
    case "delete":
      return rm(resolve(cwd, op.path), { recursive: true, force: true });
    case "rename":
      return rename(resolve(cwd, op.from), resolve(cwd, op.to));
  }
};

/** None when every op ran; otherwise the `turn-failed` message. Nothing is written if any op is uncovered. */
const applyOps = (
  ctx: TurnContext,
  step: StepTool,
  ops: ReadonlyArray<FileOp>,
): Effect.Effect<string | null> =>
  Effect.promise(async () => {
    if (!ops.every((op) => opCovered(ctx, step, op))) return NOT_COVERED_MESSAGE;
    // Shapes are validated up front so a malformed op never leaves earlier ops half-applied.
    if (ops.some((op) => op.op === "write" && !hasOneSource(op))) {
      return `${OP_FAILED_PREFIX}${INVALID_OP_CODE}`;
    }
    for (const op of ops) {
      // An earlier op (a rename) can change what a later path resolves to: look again, now.
      if (!opCovered(ctx, step, op)) return NOT_COVERED_MESSAGE;
      try {
        await runOp(ctx.cwd, op);
      } catch (cause) {
        const code = (cause as { code?: unknown }).code;
        return `${OP_FAILED_PREFIX}${typeof code === "string" ? code : "unknown"}`;
      }
    }
    return null;
  });

const MCP_PROTOCOL_VERSION = "2025-06-18";
/** A probe that does not finish (handshake, list, call, exit) within this ends with what it has. */
const MCP_PROBE_TIMEOUT_MS = 90_000;
const MCP_EXIT_WAIT_MS = 15_000;
const SERVER_ENV_PREFIX = "AFTERMATH_";

/**
 * The `mcpProbe` step: the turn's own MCP server, started as the agent CLI starts a stdio server,
 * through the handshake, `tools/list` and an optional call; closed by ending its stdin (its own
 * clean shutdown), killed only if it outlives `MCP_EXIT_WAIT_MS`. Resolves with a summary line.
 */
/** Final review I2: `/usr/bin/env` run as the CLI's Bash would run it; only `keys` are reported. */
const ENV_BINARY = "/usr/bin/env";
const bashEnv = (ctx: TurnContext, keys: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolveEnv) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith(SERVER_ENV_PREFIX)) env[key] = value;
    }
    const child = spawn(ENV_BINARY, [], { cwd: ctx.cwd, env: { ...env, ...ctx.agentEnv }, stdio: ["ignore", "pipe", "ignore"] });
    const seen = new Map<string, string>();
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const at = line.indexOf("=");
      if (at > 0) seen.set(line.slice(0, at), line.slice(at + 1));
    });
    child.on("error", () => resolveEnv("spawn failed"));
    child.on("close", () =>
      resolveEnv(keys.map((key) => (seen.has(key) ? `${key}=${seen.get(key)}` : `${key} unset`)).join("\n")),
    );
  });

/** The `exec` step: `command` as a child of the server (the agent's env, the turn's cwd); its stdout. */
const execChild = (ctx: TurnContext, command: string, args: ReadonlyArray<string>): Promise<{ ok: boolean; output: string }> =>
  new Promise((resolveExec) => {
    if (!isAbsolute(command)) return resolveExec({ ok: false, output: "exec needs an absolute path" });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith(SERVER_ENV_PREFIX)) env[key] = value;
    }
    const child = spawn(command, [...args], { cwd: ctx.cwd, env: { ...env, ...ctx.agentEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr!.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("error", () => resolveExec({ ok: false, output: "spawn failed" }));
    // A failed command's stderr follows its stdout, so a test sees why (e.g. a sandbox's denial).
    child.on("close", (code) => resolveExec({ ok: code === 0, output: (code === 0 ? out : `${out}\n${err}`).trim() }));
  });

const probeMcp = (ctx: TurnContext, server: string, call: string | undefined): Promise<string> =>
  new Promise((resolveProbe) => {
    // The turn's own server first, then the project's managed one (Settings › MCP servers), as the adapter merges them.
    const managed = ctx.projectMcpServers?.[server];
    const config = ctx.turnMcpServers?.[server] ?? (managed?.type === "stdio" ? managed : undefined);
    if (config === undefined) return resolveProbe(`no ${server} server on this turn`);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith(SERVER_ENV_PREFIX)) env[key] = value;
    }
    const child = spawn(config.command, [...config.args], {
      cwd: ctx.cwd,
      env: { ...env, ...config.env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let tools: string[] = [];
    let called = "not called";
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin?.end();
      const killer = setTimeout(() => child.kill("SIGKILL"), MCP_EXIT_WAIT_MS);
      const summary = `tools: ${tools.join(",")}${call === undefined ? "" : `; ${call}: ${called}`}`;
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(killer);
        return resolveProbe(summary);
      }
      child.once("close", () => {
        clearTimeout(killer);
        resolveProbe(summary);
      });
    };
    const timer = setTimeout(finish, MCP_PROBE_TIMEOUT_MS);
    const send = (msg: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    child.on("error", () => {
      called = "spawn failed";
      finish();
    });
    child.stdin?.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let msg: { id?: number; result?: { tools?: Array<{ name: string }>; isError?: boolean }; error?: unknown };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (msg.id === 1) {
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/list" });
      } else if (msg.id === 2) {
        tools = (msg.result?.tools ?? []).map((t) => t.name);
        if (call === undefined) return finish();
        send({ id: 3, method: "tools/call", params: { name: call, arguments: {} } });
      } else if (msg.id === 3) {
        called = msg.error !== undefined || msg.result?.isError === true ? "error" : "ok";
        finish();
      }
    });
    child.on("close", () => finish());
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aftermath-scripted", version: "0" } },
    });
  });

/** The tool-call name a `turnTools` step emits (not a real tool: the fixture's own probe). */
const TURN_TOOLS_CALL_NAME = "turn_tools";
const BARRIER_TIMEOUT_MS = 60_000;
const SAVED_PLACEHOLDER = /\{\{saved\.([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]+)*)\}\}/g;

/**
 * AFT-584: the main checkout of the repo the turn runs in: for a worktree (its `.git` a
 * `gitdir: <root>/.git/worktrees/<name>` file) that `<root>`, else the cwd itself. Fixtures reach
 * the project root through it, since a worktree no longer sits inside the project folder.
 */
export const mainCheckoutOf = (cwd: string): string => {
  try {
    const line = readFileSync(join(cwd, ".git"), "utf8").split(/\r?\n/)[0] ?? "";
    const gitdir = line.startsWith("gitdir:") ? line.slice("gitdir:".length).trim() : "";
    return isAbsolute(gitdir) ? dirname(dirname(dirname(gitdir))) : cwd;
  } catch {
    return cwd;
  }
};

/** A `turnTool` step's input string with `{{promptLast}}` and `{{saved.<key>.<path>}}` filled. */
const fillToolInput = (text: string, prompt: string, saved: ReadonlyMap<string, unknown>): string =>
  text
    .replace(/\{\{promptLast\}\}/g, () => prompt.trim().split(/\s+/).pop() ?? "")
    .replace(/\{\{promptWord\.(\d+)\}\}/g, (_m, n: string) => prompt.trim().split(/\s+/)[Number(n)] ?? "")
    .replace(SAVED_PLACEHOLDER, (_m, key: string, path: string) => {
      let value: unknown = saved.get(key);
      for (const part of path.split(".").filter((p) => p !== "")) {
        value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[part] : undefined;
      }
      return typeof value === "string" || typeof value === "number" ? String(value) : "";
    });

/** Every string inside a JSON value, filled with `fillToolInput`. */
const fillJson = (value: unknown, prompt: string, saved: ReadonlyMap<string, unknown>): unknown => {
  if (typeof value === "string") return fillToolInput(value, prompt, saved);
  if (Array.isArray(value)) return value.map((v) => fillJson(v, prompt, saved));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillJson(v, prompt, saved)]));
  }
  return value;
};

/** A `tool` step with its placeholders filled: `input`, `output`, `blockedPath` and the `apply` paths. */
const fillToolStep = (step: StepTool, prompt: string, saved: ReadonlyMap<string, unknown>): StepTool => {
  const fill = (text: string) => fillToolInput(text, prompt, saved);
  return {
    ...step,
    input: fillJson(step.input, prompt, saved) as StepTool["input"],
    output: fill(step.output),
    ...(step.blockedPath === undefined ? {} : { blockedPath: fill(step.blockedPath) }),
    ...(step.apply === undefined
      ? {}
      : {
          apply: step.apply.map((op): FileOp =>
            op.op === "rename" ? { ...op, from: fill(op.from), to: fill(op.to) } : { ...op, path: fill(op.path) },
          ),
        }),
  };
};

/** `imageTo`: a relative path inside the turn's cwd (never above it). */
const writeImage = (cwd: string, rel: string, base64: string): Effect.Effect<void> =>
  Effect.promise(async () => {
    const target = resolve(cwd, rel);
    if (!target.startsWith(`${resolve(cwd)}/`)) return;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(base64, "base64"));
  });

const NO_ATTACHMENTS = "none";
const ATTACHMENT_SEPARATOR = "; ";
const SHA_PREFIX_HEX = 12;

/**
 * `<name> <mime> <size>B sha256:<12 hex>`: the hash is of the stored bytes, read now. Any kind but
 * an image or a video adds ` as:<delivery>` (`planAttachmentDelivery`: document, inline or path),
 * the form the Claude adapter would hand it over in.
 */
const describeAttachments = (
  attachments: TurnContext["input"]["attachments"],
): Effect.Effect<string, AgentError> => {
  const plan = planAttachmentDelivery(attachments);
  return attachments.length === 0
    ? Effect.succeed(NO_ATTACHMENTS)
    : Effect.forEach(attachments, (a, i) =>
        Effect.tryPromise({
          try: () => readFile(a.path),
          catch: () => new AgentError({ message: `Could not read attachment ${a.name}` }),
        }).pipe(
          Effect.map((bytes) => {
            const sha = createHash("sha256").update(bytes).digest("hex").slice(0, SHA_PREFIX_HEX);
            const as = a.kind === "image" || a.kind === "video" ? "" : ` as:${plan[i] ?? "path"}`;
            return `${a.name} ${a.mime} ${a.size}B sha256:${sha}${as}`;
          }),
        ),
      ).pipe(Effect.map((parts) => parts.join(ATTACHMENT_SEPARATOR)));
};

const chunk = (text: string, size: number): ReadonlyArray<string> => {
  const points = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < points.length; i += size) parts.push(points.slice(i, i + size).join(""));
  return parts;
};

const deltas = (
  kind: "text-delta" | "reasoning-delta",
  partId: string,
  parts: ReadonlyArray<string>,
  ms: number,
): Stream.Stream<AgentEvent> =>
  Stream.fromIterable(parts).pipe(
    Stream.mapEffect((text) =>
      Effect.sleep(ms).pipe(Effect.as({ type: kind, partId, text } as AgentEvent)),
    ),
  );

/** A fixture's token counts as a model row; `inputTokens` is the whole prompt. */
const usageRow = (u: FixtureUsage | FixtureCumulativeUsage, costUsd: number | null): UsageModelRow => ({
  model: u.model,
  inputTokens: u.uncachedInputTokens + u.cacheReadTokens + u.cacheCreationTokens,
  outputTokens: u.outputTokens,
  cacheReadTokens: u.cacheReadTokens,
  cacheCreationTokens: u.cacheCreationTokens,
  costUsd,
});

/** A usage event with detail whose totals are the sums of `models`. */
const usageWithDetail = (
  models: ReadonlyArray<UsageModelRow>,
  costUsd: number | null,
  extra: { readonly durationMs?: number; readonly cumulative?: UsageSnapshot },
): AgentEvent => {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  for (const r of models) {
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheCreationTokens += r.cacheCreationTokens;
  }
  const model = primaryModel(models);
  return {
    type: "usage",
    inputTokens,
    outputTokens,
    costUsd,
    cacheReadTokens,
    cacheCreationTokens,
    // Written as the Claude adapter writes it: a turn with no primary model is "unknown".
    model: model === "" ? UNKNOWN_MODEL : model,
    models: [...models],
    ...extra,
  };
};

/**
 * The turn's usage event. `cumulativeUsage` goes through the same `differenceUsage` rule as the
 * Claude adapter, so the server's baseline plumbing is exercised; `usage` is emitted exactly;
 * neither gives the fixed default.
 */
const usageFor = (ctx: TurnContext, fixture: Fixture, sessionId: string): AgentEvent => {
  const cum = fixture.cumulativeUsage;
  if (cum !== undefined) {
    const current: UsageSnapshot = {
      sessionId,
      costUsd: cum.costUsd,
      models: [usageRow(cum, cum.costUsd)],
    };
    const fallbackRow = usageRow(cum, null);
    const turn = differenceUsage(current, ctx.usageBaseline, ctx.resumeSessionId !== null, {
      inputTokens: fallbackRow.inputTokens,
      outputTokens: fallbackRow.outputTokens,
      cacheReadTokens: fallbackRow.cacheReadTokens,
      cacheCreationTokens: fallbackRow.cacheCreationTokens,
    });
    return usageWithDetail(turn.models, turn.costKnown ? turn.costUsd : null, {
      cumulative: current,
    });
  }
  const u = fixture.usage;
  if (u !== undefined) {
    return usageWithDetail([usageRow(u, u.costUsd)], u.costUsd, { durationMs: u.durationMs });
  }
  return {
    type: "usage",
    inputTokens: USAGE_INPUT_TOKENS,
    outputTokens: USAGE_OUTPUT_TOKENS,
    costUsd: null,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    model: DEFAULT_USAGE_MODEL,
  };
};

/**
 * Plays raw SDK frames through the Claude adapter's own mapping (`replaySdkFrames`). `frames`
 * may be a builder of the options the adapter really handed `query()` (`echoOptions`).
 */
export type SdkReplay = (
  ctx: TurnContext,
  frames: ReadonlyArray<unknown> | ((options: EchoOptionsView) => ReadonlyArray<unknown>),
) => Stream.Stream<AgentEvent, AgentError>;

export interface ScriptedAdapterOptions {
  /** Runs `sdkFrames`, `echoOptions` and `failWith` fixtures; without it they fail the turn. */
  readonly sdkReplay?: SdkReplay;
  /**
   * The account recipe of the agent this one stands in for (the registry passes Claude's), so
   * account setup and terminals behave as with the real agent. The scripted agent itself never
   * spawns a CLI.
   */
  readonly accountRecipe?: AgentAdapter["accountRecipe"];
  /**
   * The agent this one stands in for (default: Claude). E2E runs a scripted Codex with Codex's
   * info, so a Codex chat or card replays the same fixtures as a Claude one.
   */
  readonly info?: AgentInfo;
  /**
   * AFT-530: whether the agent stood in for makes suggested next messages (default true). False
   * for one without a clean way to (Antigravity): a fixture's `suggestion` is then never reported.
   */
  readonly suggests?: boolean;
}

/** AFT-530: how long after a scripted turn completed its fixture's suggestion is reported. */
export const SCRIPTED_SUGGESTION_DELAY_MS = 400;

const NOW_PLACEHOLDER = /^\{\{now([+-]\d+)(s|ms)\}\}$/;
const NEW_SESSION_SUFFIX = "-new";
const MS_PER_SECOND = 1000;

/** `sdkFrames` with their placeholders filled (see the fixture schema). */
const fillFrames = (
  frames: ReadonlyArray<unknown>,
  sessionId: string,
  newSessionId: string,
  nowMs: number,
): unknown[] => {
  const fill = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v === "{{sessionId}}") return sessionId;
      if (v === "{{newSessionId}}") return newSessionId;
      const now = NOW_PLACEHOLDER.exec(v);
      if (now !== null) {
        const ms = nowMs + Number(now[1]) * (now[2] === "s" ? MS_PER_SECOND : 1);
        return now[2] === "s" ? Math.floor(ms / MS_PER_SECOND) : ms;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(fill);
    if (typeof v === "object" && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    }
    return v;
  };
  return frames.map(fill);
};

export const makeScriptedAdapter = (fixturesDir: string, opts: ScriptedAdapterOptions = {}): AgentAdapter => {
  const running = new Map<string, Deferred.Deferred<void>>();
  let background: AgentBackgroundListener | undefined;
  /** AFT-530: reports the fixture's suggestion once the turn's terminal has been stored. */
  const suggestAfter = (ctx: TurnContext, suggestion: string | undefined): void => {
    if (suggestion === undefined || ctx.suggestNext !== true || opts.suggests === false) return;
    const timer = setTimeout(() => {
      try {
        background?.suggestion?.(ctx.threadId, ctx.turnId, suggestion);
      } catch {
        // A failing listener never fails anything.
      }
    }, SCRIPTED_SUGGESTION_DELAY_MS);
    timer.unref?.();
  };

  /** C1 §2: the `once` keys of `fail` steps that already failed a turn (they pass from then on). */
  const failedOnce = new Set<string>();
  /** Phase 13 `barrier` steps by name: how many turns arrived, and the gate they wait on. */
  const barriers = new Map<string, { arrived: number; readonly gate: Deferred.Deferred<void> }>();
  const arriveAt = (name: string, count: number, timeoutMs: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      let entry = barriers.get(name);
      if (entry === undefined) {
        entry = { arrived: 0, gate: Deferred.makeUnsafe<void>() };
        barriers.set(name, entry);
      }
      entry.arrived += 1;
      const gate = entry.gate;
      if (entry.arrived >= count) {
        barriers.delete(name);
        return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
      }
      return Deferred.await(gate).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.asVoid);
    });

  const stepStream = (
    ctx: TurnContext,
    step: Step,
    index: number,
    vars: Readonly<Record<string, string>>,
    saved: Map<string, unknown>,
  ): Stream.Stream<AgentEvent, AgentError> => {
    const fill = (text: string): string =>
      text.replace(/\{\{(prompt|sessionId|resumedFrom|cwd|attachments)\}\}/g, (_m, key: string) => vars[key] ?? "");
    switch (step.type) {
      case "turnTool": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const input: Record<string, string> = {};
        for (const [key, value] of Object.entries(step.input)) input[key] = fillToolInput(value, vars.prompt ?? "", saved);
        const server = ctx.turnToolServers?.find((s) => s.name === step.server);
        const tool = server?.tools.find((t) => t.name === step.tool);
        const result: Effect.Effect<AgentEvent> =
          tool === undefined
            ? Effect.succeed({
                type: "tool-result",
                toolCallId,
                output: server === undefined ? `no ${step.server} server on this turn` : `no ${step.tool} tool on ${step.server}`,
                isError: true,
              })
            : // The SDK asks `canUseTool` (the approval gate) first, as for any tool (review I2);
              // then its in-process server runs the handler: a Stop does not cut it half-way.
              ctx.approve({ toolCallId, toolName: `mcp__${step.server}__${step.tool}`, input }).pipe(
                Effect.flatMap((decision) =>
                  decision !== "allow"
                    ? Effect.succeed<AgentEvent>({ type: "tool-result", toolCallId, output: DENIED_OUTPUT, isError: true })
                    : Effect.uninterruptible(tool.call(input)).pipe(
                Effect.tap((r) => (step.imageTo === undefined || r.image === undefined ? Effect.void : writeImage(ctx.cwd, step.imageTo, r.image.data))),
                Effect.map((r): AgentEvent => {
                  if (step.saveAs !== undefined && !r.isError) {
                    try {
                      saved.set(step.saveAs, JSON.parse(r.text) as unknown);
                    } catch {
                      saved.set(step.saveAs, r.text);
                    }
                  }
                  return { type: "tool-result", toolCallId, output: r.text, isError: r.isError };
                }),
                      ),
                ),
              );
        return Stream.concat(
          Stream.make({
            type: "tool-call",
            toolCallId,
            name: `mcp__${step.server}__${step.tool}`,
            input,
          } as AgentEvent),
          Stream.fromEffect(result),
        );
      }
      case "turnTools": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const servers = ctx.turnToolServers ?? [];
        const output =
          servers.length === 0
            ? "none"
            : servers.map((s) => `${s.name}: ${s.tools.map((t) => t.name).join(",")}`).join("; ");
        return Stream.make(
          { type: "tool-call", toolCallId, name: TURN_TOOLS_CALL_NAME, input: {} } as AgentEvent,
          { type: "tool-result", toolCallId, output, isError: false } as AgentEvent,
        );
      }
      case "barrier":
        return Stream.fromEffect(arriveAt(step.name, step.count, step.timeoutMs ?? BARRIER_TIMEOUT_MS)).pipe(
          Stream.drain,
        );
      case "text":
        return deltas(
          "text-delta",
          `${ctx.turnId}-text-${index}`,
          chunk(fill(step.text), step.chunkSize ?? DEFAULT_CHUNK_SIZE),
          step.chunkMs ?? DEFAULT_CHUNK_MS,
        );
      case "reasoning":
        return deltas(
          "reasoning-delta",
          `${ctx.turnId}-reasoning-${index}`,
          chunk(fill(step.text), DEFAULT_CHUNK_SIZE),
          step.chunkMs ?? DEFAULT_CHUNK_MS,
        );
      case "tool": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const tool = fillToolStep(step, vars.prompt ?? "", saved);
        const call: AgentEvent = {
          type: "tool-call",
          toolCallId,
          name: tool.name,
          input: tool.input,
        };
        const result = ctx
          .approve({
            toolCallId,
            toolName: tool.name,
            input: tool.input,
            ...(tool.blockedPath === undefined ? {} : { blockedPath: tool.blockedPath }),
          })
          .pipe(
            Effect.flatMap((decision) =>
              // A question answered in the card: its answers are the tool's result, as Claude reads them.
              // A denial with the owner's words (a plan sent back): the words are the error the agent reads.
              typeof decision === "object" && "denyMessage" in decision
                ? Effect.succeed<AgentEvent>({
                    type: "tool-result",
                    toolCallId,
                    output: decision.denyMessage,
                    isError: true,
                  })
                : typeof decision === "object"
                ? Effect.succeed<AgentEvent>({
                    type: "tool-result",
                    toolCallId,
                    output: questionAnswersText(decision.answers),
                    isError: false,
                  })
                : decision !== "allow"
                ? Effect.succeed<AgentEvent>({
                    type: "tool-result",
                    toolCallId,
                    output: DENIED_OUTPUT,
                    isError: true,
                  })
                : Effect.map(
                    tool.apply === undefined ? Effect.succeed(null) : applyOps(ctx, tool, tool.apply),
                    (failure): AgentEvent =>
                      failure !== null
                        ? { type: "turn-failed", message: failure }
                        : {
                            type: "tool-result",
                            toolCallId,
                            output: tool.output,
                            isError: tool.isError ?? false,
                          },
                  ),
            ),
          );
        // C1 §4: a long-running tool (`holdMs`): its result comes that long after the call.
        const held = step.holdMs === undefined ? result : Effect.delay(result, Duration.millis(step.holdMs));
        if (tool.raceApproval !== true) return Stream.concat(Stream.make(call), Stream.fromEffect(held));
        // The ask starts (and runs until it suspends) before the call is handed to the engine.
        return Stream.unwrap(
          Effect.map(Effect.forkChild(result, { startImmediately: true }), (asked) =>
            Stream.concat(Stream.make(call), Stream.fromEffect(Fiber.join(asked).pipe(Effect.delay(Duration.millis(step.holdMs ?? 0))))),
          ),
        );
      }
      case "bashEnv": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const command = `${ENV_BINARY} # ${step.keys.join(" ")}`;
        return Stream.concat(
          Stream.make({ type: "tool-call", toolCallId, name: "Bash", input: { command } } as AgentEvent),
          Stream.fromEffect(
            Effect.promise(() => bashEnv(ctx, step.keys)).pipe(
              Effect.map((output): AgentEvent => ({ type: "tool-result", toolCallId, output, isError: false })),
            ),
          ),
        );
      }
      case "exec": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const fill = (text: string) => fillToolInput(text, vars.prompt ?? "", saved);
        const command = fill(step.command);
        const args = step.args.map(fill);
        return Stream.concat(
          Stream.make({ type: "tool-call", toolCallId, name: "Bash", input: { command: [command, ...args].join(" ") } } as AgentEvent),
          Stream.fromEffect(
            Effect.promise(() => execChild(ctx, command, args)).pipe(
              Effect.map((r): AgentEvent => ({ type: "tool-result", toolCallId, output: r.output, isError: !r.ok })),
            ),
          ),
        );
      }
      case "mcpProbe": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const name = `mcp__${step.server}__${step.call ?? "tools_list"}`;
        return Stream.concat(
          Stream.make({ type: "tool-call", toolCallId, name, input: {} } as AgentEvent),
          Stream.fromEffect(Effect.promise(() => probeMcp(ctx, step.server, step.call))).pipe(
            Stream.flatMap((output) =>
              Stream.make(
                // As the CLI's `system/init` reports a server it started: a managed one only.
                ...(ctx.projectMcpServers?.[step.server] !== undefined && ctx.turnMcpServers?.[step.server] === undefined
                  ? [{ type: "mcp-status", servers: [{ name: step.server, status: /^tools: [^;]/.test(output) ? "connected" : "failed" }] } as AgentEvent]
                  : []),
                { type: "tool-result", toolCallId, output, isError: false } as AgentEvent,
              ),
            ),
          ),
        );
      }
      case "mcpApp": {
        const toolCallId = `${ctx.turnId}-tool-${index}`;
        const name = `mcp__${step.server}__${step.tool}`;
        const connection = resolveCommand(step, fixturesDir);
        const run = ctx.approve({ toolCallId, toolName: name, input: step.input }).pipe(
          Effect.flatMap((decision) =>
            decision !== "allow"
              ? Effect.succeed<ReadonlyArray<AgentEvent>>([{ type: "tool-result", toolCallId, output: DENIED_OUTPUT, isError: true }])
              : Effect.promise(() => runMcpApp(step, connection, ctx.cwd)).pipe(
                  Effect.map(({ view, result }): ReadonlyArray<AgentEvent> => [
                    ...(view === null
                      ? []
                      : [{ type: "mcp-app-view", toolCallId, ...view, connection:
                            step.unreachable === true
                              ? null
                              : step.brokenConnection === true
                                ? { type: "stdio", command: join(ctx.cwd, ".no-such-mcp-server"), args: [], env: {} }
                                : connection,
                        } as AgentEvent]),
                    // A marker, not an event: the hold before the result.
                    { type: "hold" } as unknown as AgentEvent,
                    ...(view === null ? [] : [{ type: "mcp-app-result", toolCallId, result: result as Schema.Json } as AgentEvent]),
                    { type: "tool-result", toolCallId, output: resultText(result), isError: result["isError"] === true },
                  ]),
                ),
          ),
        );
        return Stream.concat(
          Stream.make({ type: "tool-call", toolCallId, name, input: step.input } as AgentEvent),
          Stream.fromEffect(run).pipe(
            Stream.flatMap((events) => Stream.fromIterable(events)),
            // The view shows while the tool "runs": its result comes `holdMs` later.
            Stream.mapEffect((event) =>
              (event as { type: string }).type === "hold"
                ? Effect.sleep(Duration.millis(step.holdMs ?? 0)).pipe(Effect.as(null))
                : Effect.succeed(event),
            ),
            Stream.filter((event): event is AgentEvent => event !== null),
          ),
        );
      }
      case "fail":
        if (step.once !== undefined) {
          if (failedOnce.has(step.once)) return Stream.empty;
          failedOnce.add(step.once);
        }
        return Stream.make({ type: "turn-failed", message: step.message } as AgentEvent);
      case "crash":
        return Stream.fail(new AgentError({ message: step.message }));
      case "hang":
        return Stream.never;
      case "notice":
        return Stream.make({ type: "notice", text: step.text } as AgentEvent);
      case "backgroundBash": {
        const toolCallId = `bg-${ctx.turnId}-${index}`;
        const taskId = `task-${toolCallId}`;
        return Stream.make(
          { type: "tool-call", toolCallId, name: "Bash", input: { command: step.command, run_in_background: true } } as AgentEvent,
          {
            type: "tool-result",
            toolCallId,
            output: `Command running in background with ID: ${taskId}. Output is being written to: ${join(ctx.cwd, ".no-such-output")}`,
            isError: false,
          } as AgentEvent,
        ).pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type !== "tool-result") return;
              shells.add(ctx.threadId);
              background?.job?.(ctx.threadId, { toolCallId, taskId, state: "running" });
            }),
          ),
        );
      }
    }
  };
  /** AFT-571: threads whose (scripted) session runs a background shell: their session's end cuts it. */
  const shells = new Set<string>();
  const endSession = (threadId: string): void => {
    if (!shells.delete(threadId)) return;
    try {
      background?.sessionEnded?.(threadId);
    } catch {
      // A failing listener never fails anything.
    }
  };

  const startTurn: AgentAdapter["startTurn"] = (ctx) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const stop = yield* Deferred.make<void>();
        running.set(ctx.threadId, stop);
        const fixture = yield* loadFixture(pickFixturePath(fixturesDir, ctx.input.text));
        if (fixture.missingResume === true && ctx.resumeSessionId !== null) {
          if (running.get(ctx.threadId) === stop) running.delete(ctx.threadId);
          return yield* Effect.fail(
            new AgentError({
              message: missingResumeMessage(ctx.resumeSessionId),
              resumeNotFound: true,
            }),
          );
        }
        // A fresh session is named after the turn that opened it, so a replacement differs.
        const sessionId = ctx.resumeSessionId ?? `${SCRIPTED_SESSION_PREFIX}${ctx.turnId}`;
        const done = Effect.sync(() => {
          if (running.get(ctx.threadId) === stop) running.delete(ctx.threadId);
        });
        if (
          fixture.echoOptions === true ||
          fixture.failWith !== undefined ||
          fixture.sdkFrames !== undefined
        ) {
          const replay = opts.sdkReplay;
          if (replay === undefined) {
            yield* done;
            return yield* Effect.fail(new AgentError({ message: "sdkFrames need the SDK replay" }));
          }
          const frames =
            fixture.echoOptions === true
              ? echoOptionsFrames(sessionId, ctx.turnId)
              : fixture.failWith !== undefined
                ? failWithFrames(fixture.failWith, sessionId, ctx.turnId)
                : fillFrames(
                    fixture.sdkFrames ?? [],
                    sessionId,
                    `${SCRIPTED_SESSION_PREFIX}${ctx.turnId}${NEW_SESSION_SUFFIX}`,
                    Date.now(),
                  );
          // `echoDelayMs`: the options were captured when the replay's `query()` ran (turn start);
          // only the echo text is held, so the turn is visibly running meanwhile (Stop works).
          const echoDelayMs = fixture.echoOptions === true ? (fixture.echoDelayMs ?? 0) : 0;
          const toolHoldMs = fixture.sdkFrames !== undefined ? (fixture.sdkToolHoldMs ?? 0) : 0;
          return replay(ctx, frames).pipe(
            Stream.tap((event) =>
              echoDelayMs > 0 && event.type === "text-delta" ? Effect.sleep(echoDelayMs) : Effect.void,
            ),
            // Emitted first, then held: the call is stored and shown while the turn waits.
            Stream.flatMap((event) =>
              toolHoldMs > 0 && event.type === "tool-call"
                ? Stream.concat(Stream.make(event), Stream.fromEffect(Effect.sleep(toolHoldMs)).pipe(Stream.drain))
                : Stream.make(event),
            ),
            Stream.interruptWhen(Deferred.await(stop)),
            Stream.ensuring(done),
          );
        }
        const attachments = yield* describeAttachments(ctx.input.attachments);
        const vars = {
          cwd: ctx.cwd,
          attachments,
          prompt: withoutTypeSection(ctx.input.text),
          sessionId,
          resumedFrom: ctx.resumeSessionId ?? NO_RESUME,
        };
        // AFT-584: `{{saved.mainCheckout}}`, the project's main checkout, wherever the worktree is.
        const saved = new Map<string, unknown>([["mainCheckout", mainCheckoutOf(ctx.cwd)]]);
        const steps = Stream.fromIterable(fixture.steps).pipe(
          Stream.zipWithIndex,
          Stream.flatMap(([step, index]) => stepStream(ctx, step, index, vars, saved)),
        );
        const tail = Stream.make<ReadonlyArray<AgentEvent>>(
          usageFor(ctx, fixture, sessionId),
          ...(fixture.omitTerminal === true ? [] : [{ type: "turn-completed" } as const]),
        );
        const rateLimits: ReadonlyArray<AgentEvent> = (fixture.rateLimits ?? []).map((r) => ({
          type: "rate-limit",
          window: r.window,
          status: r.status,
          usedPct: clampPct(r.usedPct),
          resetsAt: r.resetsAt,
        }));
        return Stream.make<ReadonlyArray<AgentEvent>>(
          { type: "session", sessionId },
          ...rateLimits,
        ).pipe(
          Stream.concat(steps),
          Stream.concat(tail),
          Stream.takeUntil((event) => event.type === "turn-failed"),
          // AFT-530: only a turn that completed (a stop interrupts before this; a failure is seen).
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "turn-completed") suggestAfter(ctx, fixture.suggestion);
            }),
          ),
          Stream.interruptWhen(Deferred.await(stop)),
          Stream.ensuring(done),
        );
      }),
    );

  const interrupt: AgentAdapter["interrupt"] = (threadId) =>
    Effect.suspend(() => {
      const stop = running.get(threadId);
      // AFT-571: a stopped turn's session ends (as the Claude adapter's does), its shells with it.
      endSession(threadId);
      return stop === undefined ? Effect.void : Deferred.succeed(stop, undefined).pipe(Effect.asVoid);
    });

  // Without a stand-in recipe: no env, no auth argv, nothing shared (it never spawns a CLI).
  const accountRecipe: AgentAdapter["accountRecipe"] = opts.accountRecipe ?? {
    env: () => ({}),
    authArgv: () => null,
    sharedEntries: [],
  };

  /**
   * Git panel part 2 §S6 stand-in: a deterministic draft from the staged diff it is given (the
   * changed files' names), so e2e can check the ✨ button without a model.
   */
  const draftText: NonNullable<AgentAdapter["draftText"]> = (req) =>
    Effect.sync(() => {
      // "Summarize for me": the turns it was given, counted, in the shape the server reads.
      if (req.prompt.includes("<thread>")) {
        const files = /^Uncommitted files in its folder now: (\d+)$/m.exec(req.prompt)?.[1];
        return JSON.stringify({
          about: `You were working on ${/^Thread title: (.*)$/m.exec(req.prompt)?.[1] ?? "this"}`,
          done: ["Read the thread"],
          left: files === undefined ? [] : [`Commit ${files} changed files`],
        });
      }
      const files = [...req.prompt.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1] ?? "");
      const subject = files.length === 1 ? `Update ${files[0]}` : `Update ${files.length} files`;
      return `${subject}\n\nDrafted by the scripted agent (${req.model}).`;
    });

  /**
   * UI 3 stand-in for the no-turn usage check: fixed percentages, resets relative to now, extra
   * usage on with a spend, so e2e can check "Check now" and the cards without a CLI. An account
   * whose config dir has `PLAN_USAGE_OVERRIDE_FILE` (`{ "<window>": <used %>, ... }`) reports
   * those windows instead, so two accounts can differ. An unreadable or malformed override (a
   * write caught halfway) is a typed `AgentError`, never a defect.
   */
  const planUsage: NonNullable<AgentAdapter["planUsage"]> = (account) =>
    Effect.try({
      try: () => {
        const override = account.configDir === null ? null : join(account.configDir, PLAN_USAGE_OVERRIDE_FILE);
        return override !== null && existsSync(override)
          ? (JSON.parse(readFileSync(override, "utf8")) as Record<string, number>)
          : { five_hour: 30, seven_day: 38, seven_day_opus: 85 };
      },
      catch: () => new AgentError({ message: `Could not read ${PLAN_USAGE_OVERRIDE_FILE}` }),
    }).pipe(Effect.map((used: Readonly<Record<string, number>>) => {
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const hour = 3_600_000;
      const resets: Readonly<Record<string, number>> = { five_hour: 2 * hour + 10 * 60_000 };
      return {
        available: true,
        windows: Object.entries(used).map(([window, usedPct]) => ({
          window,
          usedPct,
          resetsAt: at(resets[window] ?? 3 * 24 * hour),
        })),
        extraUsage: { enabled: true, spent: 12.5, limit: 50, currency: "USD" },
      };
    }));

  return {
    info: opts.info ?? info,
    startTurn,
    interrupt,
    accountRecipe,
    draftText,
    planUsage,
    onBackground: (listener) => {
      background = listener;
    },
  };
};
