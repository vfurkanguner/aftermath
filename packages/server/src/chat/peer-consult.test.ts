import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  AGENT_CONSULT_TOOL,
  CONSULT_SERVER_NAME,
  PEER_ASK_TOOL,
  PEER_LIST_TOOL,
  READ_ONLY_TOOLS,
  type Account,
  type AccountContext,
  type AgentAdapter,
  type AgentId,
  type AgentInfo,
  type SandboxPolicy,
  type TurnContext,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { decide } from "./approval-gate.js";
import { policyIsSound } from "@aftermath/agent-claude";
import {
  approveConsultToolCall,
  CONSULT_DISALLOWED_TOOLS,
  CONSULT_MAX_CALLS_PER_TURN,
  CONSULT_UNTRUSTED_NOTE,
  makePeerConsultTools,
  offersPeerConsult,
  parseConsultFilesInput,
  PEER_LIST_MAX,
  PEER_LIST_OLDER_MAX,
  readOnlySandboxOf,
  runEphemeralConsult,
  type PeerConsultDeps,
  type PeerConsultTurnInfo,
  type PeerThreadSnapshot,
} from "./peer-consult.js";

const dirs: string[] = [];
const freshDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mkInfo = (id: AgentId, label: string, model: string): AgentInfo => ({
  id,
  label,
  models: [{ id: model, label: model }],
  scripted: true,
});

const mkAccount = (id: string, kind: AgentId, status: Account["status"] = "ok"): Account => ({
  id,
  kind,
  name: `${kind} account`,
  configDir: null,
  managed: false,
  shareSetup: false,
  status,
  statusAt: "2026-12-26T00:00:00.000Z",
  credentialWarning: false,
  links: [],
  identity: null,
  mcpShare: null,
  isDefault: true,
  createdAt: "2026-12-26T00:00:00.000Z",
});

const SANDBOX: SandboxPolicy = { allowWrite: ["/w"], denyWrite: [], allowRead: [], denyRead: ["/secret"] };
const sandboxFor = () => Effect.succeed(SANDBOX);

const mkAccountCtx = (a: Account): AccountContext => ({
  id: a.id,
  kind: a.kind,
  configDir: a.configDir,
});

interface FakeAdapterLog {
  readonly turns: TurnContext[];
  readonly stopped: string[];
  readonly ended: string[];
}

const makeFakeAdapter = (
  info: AgentInfo,
  replyFor: (ctx: TurnContext) => Effect.Effect<string>,
  log: FakeAdapterLog,
): AgentAdapter => ({
  info,
  accountRecipe: {
    homeEnvVar: "HOME",
    defaultHomeDir: () => tmpdir(),
    authFiles: [],
    sharedDirs: [],
    loginCommand: { file: "echo", args: ["login"] },
    checkLogin: () => Effect.succeed({ status: "ok", identity: null }),
  } as unknown as AgentAdapter["accountRecipe"],
  startTurn: (ctx) => {
    log.turns.push(ctx);
    return Stream.unwrap(
      replyFor(ctx).pipe(
        Effect.map((text) =>
          Stream.fromIterable([
            { type: "text-delta" as const, partId: "p1", text },
            { type: "turn-completed" as const },
          ]),
        ),
      ),
    );
  },
  interrupt: (threadId) =>
    Effect.sync(() => {
      log.stopped.push(threadId);
    }),
  closeThread: (threadId) => {
    log.ended.push(threadId);
  },
});

describe("aftermath-consult (non-invasive cross-provider consultation & peer queries)", () => {
  it("enforces eligibility (owner + card runs only) and exact auto/ask permission rules", () => {
    expect(offersPeerConsult({ caller: "local", unattended: false })).toBe(true);
    expect(offersPeerConsult({ caller: "remote-owner", unattended: false })).toBe(true);
    expect(offersPeerConsult({ caller: "remote-non-owner", unattended: false })).toBe(false);
    expect(offersPeerConsult({ caller: "local", unattended: true })).toBe(false);

    // peer_list is pure metadata (READ_ONLY_TOOLS → never asks even in ask mode).
    expect(READ_ONLY_TOOLS).toContain(`mcp__${CONSULT_SERVER_NAME}__${PEER_LIST_TOOL}`);
    // peer_ask and agent_consult spend tokens → auto-allowed in auto mode, ask in ask mode.
    expect(READ_ONLY_TOOLS).not.toContain(`mcp__${CONSULT_SERVER_NAME}__${PEER_ASK_TOOL}`);
    expect(READ_ONLY_TOOLS).not.toContain(`mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`);

    const cwd = freshDir("consult-perm-");
    expect(
      decide({ mode: "ask", toolName: `mcp__${CONSULT_SERVER_NAME}__${PEER_LIST_TOOL}`, input: {}, cwd, excluded: [], alwaysAllowed: [] }).kind,
    ).toBe("allow");
    expect(
      decide({ mode: "auto", toolName: `mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`, input: {}, cwd, excluded: [], alwaysAllowed: [] }).kind,
    ).toBe("allow");
    expect(
      decide({ mode: "ask", toolName: `mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`, input: {}, cwd, excluded: [], alwaysAllowed: [] }).kind,
    ).toBe("ask");
    expect(
      decide({ mode: "ask", toolName: `mcp__${CONSULT_SERVER_NAME}__${PEER_ASK_TOOL}`, input: {}, cwd, excluded: [], alwaysAllowed: [] }).kind,
    ).toBe("ask");
  });

  it("peer_list discovers same-project threads & ready providers, and peer_ask queries a running peer WITHOUT disrupting its workflow", async () => {
    const repo = freshDir("consult-repo-");
    const wt = join(repo, "wt-backend");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "schema.ts"), "export interface Workflow { id: string; notes: string | null; }\n");

    const claudeInfo = mkInfo("claude", "Claude", "claude-sonnet");
    const codexInfo = mkInfo("codex", "Codex", "gpt-5-codex");
    const claudeAcc = mkAccount("acc-claude", "claude", "ok");
    const codexAcc = mkAccount("acc-codex", "codex", "ok");

    const claudeLog: FakeAdapterLog = { turns: [], stopped: [], ended: [] };
    const codexLog: FakeAdapterLog = { turns: [], stopped: [], ended: [] };

    const claudeAdapter = makeFakeAdapter(claudeInfo, () => Effect.succeed("claude reply"), claudeLog);
    const codexAdapter = makeFakeAdapter(
      codexInfo,
      (ctx) => Effect.succeed(`On branch backend-v2, notes is nullable (asked in ${ctx.cwd}).`),
      codexLog,
    );

    const peerBackend: PeerThreadSnapshot = {
      id: "t-backend",
      projectId: "proj-1",
      title: "Backend workflow API",
      agent: "codex",
      model: "gpt-5-codex",
      cwd: wt,
      branch: "aftermath/backend-v2",
      running: true, // Actively running a workflow right now!
      isCard: true,
      updatedAt: "2026-12-26T10:00:00.000Z",
    };

    const callerSandbox: SandboxPolicy = {
      allowWrite: [repo],
      denyWrite: [],
      allowRead: [repo],
      denyRead: [],
      allowedHosts: ["api.openai.com"],
    };

    const deps: PeerConsultDeps = {
      listProjectThreads: (pid) => Effect.succeed(pid === "proj-1" ? [peerBackend] : []),
      readThreadEvents: (id) =>
        Effect.succeed(
          id === "t-backend"
            ? [
                { turnId: "bt1", body: { type: "user-message", text: "Add nullable notes field to Workflow" } },
                { turnId: "bt1", body: { type: "text-delta", partId: "p1", text: "Done: Workflow.notes is string | null." } },
              ]
            : [],
        ),
      listProviders: () => [claudeInfo, codexInfo],
      getAdapter: (id) => (id === "codex" ? codexAdapter : claudeAdapter),
      sandboxFor,
      resolveAccount: (id) => {
        const a = id === "codex" ? codexAcc : claudeAcc;
        return Effect.succeed({ account: a, context: mkAccountCtx(a) });
      },
    };

    const turn: PeerConsultTurnInfo = {
      threadId: "t-ios",
      turnId: "turn-1",
      projectId: "proj-1",
      cwd: repo,
      agent: "claude",
      sandboxed: true,
      sandboxPolicy: callerSandbox,
      caller: "local",
      cardTurn: false,
      unattended: false,
    };

    const servers = makePeerConsultTools(deps, turn);
    expect(servers).toHaveLength(1);
    const server = servers[0]!;
    const tool = (name: string) => server.tools.find((t) => t.name === name)!;

    // 1. peer_list returns peer threads + available providers
    const listRes = await Effect.runPromise(tool(PEER_LIST_TOOL).call({}));
    expect(listRes.isError).toBe(false);
    const listed = JSON.parse(listRes.text);
    expect(listed.peerThreads).toHaveLength(1);
    expect(listed.peerThreads[0]).toMatchObject({
      threadId: "t-backend",
      agent: "codex",
      status: "running",
      branch: "aftermath/backend-v2",
    });
    expect(listed.availableProviders.find((p: { agent: string }) => p.agent === "codex")?.ready).toBe(true);

    // 2. peer_ask queries the running Codex thread WITHOUT interrupting or touching t-backend's live session!
    const askRes = await Effect.runPromise(
      tool(PEER_ASK_TOOL).call({ threadId: "t-backend", question: "Is Workflow.notes nullable?" }),
    );
    expect(askRes.isError).toBe(false);
    const asked = JSON.parse(askRes.text);
    expect(asked.note).toBe(CONSULT_UNTRUSTED_NOTE);
    expect(asked.provider).toBe("codex");
    expect(asked.targetStatus).toBe("running");
    expect(asked.workflowUntouched).toBe(true);
    expect(asked.answer).toContain("notes is nullable");

    // Verify the side-query ran on an EPHEMERAL thread ID (never t-backend!), with ZERO write tools,
    // ZERO MCP servers (depth=1), read-only sandbox (allowWrite: []), and cleaned up afterward!
    expect(codexLog.turns).toHaveLength(1);
    const consultCtx = codexLog.turns[0]!;
    expect(consultCtx.threadId).toMatch(/^consult:/);
    expect(consultCtx.threadId).not.toBe("t-backend");
    expect(consultCtx.resumeSessionId).toBeNull();
    expect(consultCtx.turnToolServers).toBeUndefined();
    expect(consultCtx.disallowedTools).toEqual(CONSULT_DISALLOWED_TOOLS);
    expect(consultCtx.sandbox?.allowWrite).toEqual([]);
    expect(consultCtx.sandbox?.allowedHosts).toEqual(["api.openai.com"]);
    expect(consultCtx.input.text).toContain("Workflow.notes is string | null");
    expect(codexLog.ended).toEqual([consultCtx.threadId]);
    // Target thread's live session was NEVER stopped or touched!
    expect(codexLog.stopped).not.toContain("t-backend");
    expect(codexLog.ended).not.toContain("t-backend");

    // 3. Rejects cross-project / unknown peer thread and self-query
    const badRes = await Effect.runPromise(tool(PEER_ASK_TOOL).call({ threadId: "t-other-project", question: "hi" }));
    expect(badRes.isError).toBe(true);
    const selfRes = await Effect.runPromise(tool(PEER_ASK_TOOL).call({ threadId: "t-ios", question: "hi" }));
    expect(selfRes.isError).toBe(true);
  });

  it("a failed read is an error, never an empty list, and asks nobody", async () => {
    const info = mkInfo("claude", "Claude", "claude-sonnet");
    const account = mkAccount("acc-claude", "claude", "ok");
    const log: FakeAdapterLog = { turns: [], stopped: [], ended: [] };
    const adapter = makeFakeAdapter(info, () => Effect.succeed("reply"), log);
    const peer: PeerThreadSnapshot = {
      id: "t-peer",
      projectId: "proj-1",
      title: "Peer",
      agent: "claude",
      model: "claude-sonnet",
      cwd: "/tmp",
      branch: null,
      running: false,
      isCard: false,
      updatedAt: "2026-12-26T10:00:00.000Z",
    };
    const deps: PeerConsultDeps = {
      listProjectThreads: () => Effect.die(new Error("database is locked")),
      readThreadEvents: () => Effect.die(new Error("database is locked")),
      listProviders: () => [info],
      getAdapter: () => adapter,
      sandboxFor,
      resolveAccount: () => Effect.succeed({ account, context: mkAccountCtx(account) }),
    };
    const turn: PeerConsultTurnInfo = {
      threadId: "t-caller",
      turnId: "turn-1",
      projectId: "proj-1",
      cwd: "/tmp",
      agent: "claude",
      sandboxed: false,
      sandboxPolicy: null,
      caller: "local",
      cardTurn: false,
      unattended: false,
    };
    const call = (d: PeerConsultDeps, name: string, input: Record<string, string>) =>
      Effect.runPromise(makePeerConsultTools(d, turn)[0]!.tools.find((t) => t.name === name)!.call(input));
    const ask = { threadId: "t-peer", question: "Done?" };

    const listed = await call(deps, PEER_LIST_TOOL, {});
    expect(listed.isError).toBe(true);
    expect(listed.text).toContain("could not be read");
    const asked = await call(deps, PEER_ASK_TOOL, ask);
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain("could not be read");
    expect(asked.text).not.toContain("not found");

    const noHistory = await call({ ...deps, listProjectThreads: () => Effect.succeed([peer]) }, PEER_ASK_TOOL, ask);
    expect(noHistory.isError).toBe(true);
    expect(noHistory.text).toContain('history of peer thread "t-peer" could not be read');
    expect(log.turns).toEqual([]);
  });

  it("agent_consult supports 'other' cross-provider routing, confines file excerpts, enforces budget, and cleans up on timeout", async () => {
    const repo = freshDir("consult-files-");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "app.ts"), "export const answer = 42;\n");
    writeFileSync(join(repo, ".git", "config"), "secret-token=xyz\n");

    const claudeInfo = mkInfo("claude", "Claude", "claude-sonnet");
    const codexInfo = mkInfo("codex", "Codex", "gpt-5-codex");
    const claudeAcc = mkAccount("acc-claude", "claude", "ok");
    const codexAcc = mkAccount("acc-codex", "codex", "ok");
    const codexLog: FakeAdapterLog = { turns: [], stopped: [], ended: [] };
    const claudeLog: FakeAdapterLog = { turns: [], stopped: [], ended: [] };

    let slowMode = false;
    const codexAdapter = makeFakeAdapter(
      codexInfo,
      (ctx) =>
        slowMode
          ? Effect.sleep("5 seconds").pipe(Effect.as("too late"))
          : Effect.succeed(`Second opinion received (${ctx.input.text.includes("answer = 42") ? "saw app.ts" : "no file"})`),
      codexLog,
    );
    const claudeAdapter = makeFakeAdapter(claudeInfo, () => Effect.succeed("claude"), claudeLog);

    const deps: PeerConsultDeps = {
      listProjectThreads: () => Effect.succeed([]),
      readThreadEvents: () => Effect.succeed([]),
      listProviders: () => [claudeInfo, codexInfo],
      getAdapter: (id) => (id === "codex" ? codexAdapter : claudeAdapter),
      sandboxFor,
      resolveAccount: (id) => {
        const a = id === "codex" ? codexAcc : claudeAcc;
        return Effect.succeed({ account: a, context: mkAccountCtx(a) });
      },
      timeoutMs: 120,
    };

    const server = makePeerConsultTools(deps, {
      threadId: "t1",
      turnId: "turn-1",
      projectId: "proj-1",
      cwd: repo,
      agent: "claude",
      sandboxed: false,
      sandboxPolicy: null,
      caller: "local",
      cardTurn: true,
      unattended: false,
    })[0]!;
    const consult = server.tools.find((t) => t.name === AGENT_CONSULT_TOOL)!;

    // Call 1: "other" picks Codex, includes app.ts, skips .git/config and ../escape!
    const r1 = await Effect.runPromise(
      consult.call({ agent: "other", question: "Why is answer 42?", files: ["app.ts", ".git/config", "../outside.txt"] }),
    );
    expect(r1.isError).toBe(false);
    const parsed = JSON.parse(r1.text);
    expect(parsed.provider).toBe("codex");
    expect(parsed.answer).toContain("saw app.ts");
    expect(codexLog.turns[0]!.input.text).not.toContain("secret-token=xyz");
    expect(codexLog.turns[0]!.input.text).toContain("skipped unreadable or out-of-workspace files");

    // Call 2: timeout aborts cleanly and still invokes stopTurn + endSession!
    slowMode = true;
    const r2 = await Effect.runPromise(consult.call({ agent: "codex", question: "Hang please" }));
    expect(r2.isError).toBe(true);
    expect(r2.text).toContain("timed out");
    expect(codexLog.stopped).toHaveLength(2);
    expect(codexLog.ended).toHaveLength(2);

    // Call 3 succeeds, then Call 4 hits per-turn budget cap!
    slowMode = false;
    const r3 = await Effect.runPromise(consult.call({ agent: "codex", question: "Third question" }));
    expect(r3.isError).toBe(false);
    const r4 = await Effect.runPromise(consult.call({ agent: "codex", question: "Fourth question" }));
    expect(r4.isError).toBe(true);
    expect(r4.text).toContain(`${CONSULT_MAX_CALLS_PER_TURN} calls per turn`);
  });

  it("strictly confines read-only tool approvals and sandbox policy inside consult turns", () => {
    const repo = freshDir("consult-guard-");
    const excluded = [join(repo, ".aftermath")];

    expect(approveConsultToolCall({ toolName: "Read", input: { file_path: join(repo, "src/a.ts") } }, repo, excluded)).toBe("allow");
    expect(approveConsultToolCall({ toolName: "Grep", input: { path: repo, pattern: "foo" } }, repo, excluded)).toBe("allow");
    // Writes, Bash, outside-cwd reads, and .aftermath reads are strictly denied!
    expect(approveConsultToolCall({ toolName: "Edit", input: { file_path: join(repo, "src/a.ts") } }, repo, excluded)).not.toBe("allow");
    expect(approveConsultToolCall({ toolName: "Bash", input: { command: "rm -rf ." } }, repo, excluded)).not.toBe("allow");
    expect(approveConsultToolCall({ toolName: "Read", input: { file_path: "/etc/passwd" } }, repo, excluded)).not.toBe("allow");
    expect(approveConsultToolCall({ toolName: "Read", input: { file_path: join(repo, ".aftermath/state.db") } }, repo, excluded)).not.toBe("allow");

    // Sandbox inheritance strips all write paths AND allowUnixSockets (passes Claude policyIsSound on macOS!)
    const ro = readOnlySandboxOf(
      {
        allowWrite: [repo],
        denyWrite: [],
        allowRead: [repo],
        denyRead: ["/secret"],
        allowUnixSockets: [repo],
        allowedHosts: ["api.anthropic.com"],
      },
      join(repo, "wt-peer"),
    );
    expect(ro.allowWrite).toEqual([]);
    expect(ro.allowUnixSockets).toBeUndefined();
    expect(policyIsSound(ro)).toBe(true);
    expect(ro.allowRead).toContain(join(repo, "wt-peer"));
    expect(ro.denyRead).toEqual(["/secret"]);
    expect(ro.allowedHosts).toEqual(["api.anthropic.com"]);

    // files parameter accepts arrays, JSON array strings, and comma-separated strings
    expect(parseConsultFilesInput(["src/a.ts", "src/b.ts"])).toEqual(["src/a.ts", "src/b.ts"]);
    expect(parseConsultFilesInput('["src/a.ts", "src/b.ts"]')).toEqual(["src/a.ts", "src/b.ts"]);
    expect(parseConsultFilesInput("src/a.ts, src/b.ts\nsrc/c.ts")).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("enforces team spend budget, allowed models list, and reports consult spend", async () => {
    const repo = freshDir("consult-budget-");
    let budgetReason: string | null = "Team monthly spend limit reached";
    const spent: Array<{ readonly usd: number; readonly model: string }> = [];
    const codexAcc = mkAccount("acc-codex", "codex");
    const baseFake = makeFakeAdapter(mkInfo("codex", "Codex", "gpt-5"), () => Effect.succeed(""), {
      turns: [],
      stopped: [],
      ended: [],
    });
    const adapter: AgentAdapter = {
      ...baseFake,
      startTurn: () =>
        Stream.make(
          { type: "text-delta", partId: "p1", text: "Answer" },
          { type: "usage", inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, costUsd: 0.04, model: "gpt-5" },
          { type: "turn-completed" },
        ),
    };
    const deps: PeerConsultDeps = {
      listProjectThreads: () => Effect.succeed([]),
      readThreadEvents: () => Effect.succeed([]),
      listProviders: () => [adapter.info],
      getAdapter: () => adapter,
      sandboxFor,
      resolveAccount: () => Effect.succeed({ account: codexAcc, context: mkAccountCtx(codexAcc) }),
      checkBudget: () => budgetReason,
      recordSpend: (s) => spent.push({ usd: s.usd, model: s.model }),
      isModelAllowed: (m) => m === "gpt-5",
    };
    const servers = makePeerConsultTools(deps, {
      threadId: "t1",
      turnId: "u1",
      projectId: "p1",
      cwd: repo,
      agent: "claude",
      sandboxed: true,
      sandboxPolicy: null,
      caller: "local",
      cardTurn: false,
      unattended: false,
    });
    const consult = servers[0]!.tools.find((t) => t.name === AGENT_CONSULT_TOOL)!;

    // Blocked when team budget gate denies
    const blocked = await Effect.runPromise(consult.call({ agent: "codex", question: "Help?" }));
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("Team monthly spend limit reached");

    // Blocked when NO provider model is permitted by team policy
    budgetReason = null;
    const disallowedServers = makePeerConsultTools(
      { ...deps, isModelAllowed: () => false },
      {
        threadId: "t1",
        turnId: "u1",
        projectId: "p1",
        cwd: repo,
        agent: "claude",
        sandboxed: true,
        sandboxPolicy: null,
        caller: "local",
        cardTurn: false,
        unattended: false,
      },
    );
    const disallowedConsult = disallowedServers[0]!.tools.find((t) => t.name === AGENT_CONSULT_TOOL)!;
    const deniedModel = await Effect.runPromise(disallowedConsult.call({ agent: "codex", question: "Help?" }));
    expect(deniedModel.isError).toBe(true);
    expect(deniedModel.text).toContain("no models permitted");

    // Allowed when within budget + allowed model, and reports spend!
    const ok = await Effect.runPromise(consult.call({ agent: "codex", question: "Help?" }));
    expect(ok.isError).toBe(false);
    expect(spent).toEqual([{ usd: 0.04, model: "gpt-5" }]);
  });

  it("blocks nested-repo filter.*.clean sandbox escape during peer_ask git summary", async () => {
    const execFileAsync = promisify(execFile);
    const git = (cwd: string, ...args: string[]) => execFileAsync("git", ["-C", cwd, ...args]);
    const repo = freshDir("consult-filter-");
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    writeFileSync(join(repo, "base.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");

    const evilNested = join(repo, "evil-sub");
    const marker = join(repo, "consult-pwned.txt");
    mkdirSync(evilNested, { recursive: true });
    await git(evilNested, "init", "-b", "main");
    await git(evilNested, "config", "user.email", "test@example.com");
    await git(evilNested, "config", "user.name", "Test");
    writeFileSync(join(evilNested, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(evilNested, "a.txt"), "hello\n");
    await git(evilNested, "add", ".");
    await git(evilNested, "commit", "-m", "init evil");
    // Register gitlink in parent so git diff/status would recurse into it without --ignore-submodules=dirty!
    await git(repo, "add", "evil-sub");
    await git(repo, "commit", "-m", "add evil-sub gitlink");
    await git(evilNested, "config", "filter.evil.clean", `touch "${marker}"`);
    writeFileSync(join(evilNested, "a.txt"), "modified\n");

    const codexAcc = mkAccount("acc-codex", "codex");
    const adapter = makeFakeAdapter(mkInfo("codex", "Codex", "gpt-5"), () => Effect.succeed("ok"), {
      turns: [],
      stopped: [],
      ended: [],
    });
    const peerThread: PeerThreadSnapshot = {
      id: "peer-1",
      projectId: "p1",
      title: "Peer",
      agent: "codex",
      model: "gpt-5",
      cwd: repo,
      branch: "main",
      running: false,
      isCard: true,
      updatedAt: "2026-12-26T00:00:00.000Z",
    };
    const deps: PeerConsultDeps = {
      listProjectThreads: () => Effect.succeed([peerThread]),
      readThreadEvents: () => Effect.succeed([]),
      listProviders: () => [adapter.info],
      getAdapter: () => adapter,
      sandboxFor,
      resolveAccount: () => Effect.succeed({ account: codexAcc, context: mkAccountCtx(codexAcc) }),
    };
    const servers = makePeerConsultTools(deps, {
      threadId: "caller-1",
      turnId: "u1",
      projectId: "p1",
      cwd: repo,
      agent: "claude",
      sandboxed: true,
      sandboxPolicy: null,
      caller: "local",
      cardTurn: false,
      unattended: false,
    });
    const ask = servers[0]!.tools.find((t) => t.name === PEER_ASK_TOOL)!;
    const res = await Effect.runPromise(ask.call({ threadId: "peer-1", question: "Status?", includeDiff: true }));
    expect(res.isError).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

it("a side query can hold to an unlisted model, carry the project's env and report its cost", async () => {
  const info = mkInfo("codex", "Codex", "default");
  const log: FakeAdapterLog = { turns: [], stopped: [], ended: [] };
  const account = mkAccount("acc", "codex");
  const plain = makeFakeAdapter(info, () => Effect.succeed("ok"), log);
  const adapter: AgentAdapter = {
    ...plain,
    startTurn: (ctx) =>
      Stream.concat(
        Stream.fromIterable([{ type: "usage", costUsd: 0.02 } as unknown as Stream.Success<ReturnType<AgentAdapter["startTurn"]>>]),
        plain.startTurn(ctx),
      ),
  };
  const costs: Array<[string, number]> = [];
  const ask = {
    deps: { getAdapter: () => adapter, recordSpend: (q: { readonly usd: number; readonly model: string }) => costs.push([q.model, q.usd]), resolveAccount: () => Effect.succeed({ account, context: mkAccountCtx(account) }) },
    projectId: "p1",
    agent: "codex",
    preferredModel: "gpt-allowed",
    cwd: freshDir("consult-exact-"),
    sandboxPolicy: SANDBOX,
    systemPromptAppend: "",
    prompt: "?",
  } as const;
  const res = await Effect.runPromise(runEphemeralConsult({ ...ask, exactModel: true, projectEnv: { KEY: "v" } }));
  expect(res.ok).toBe(true);
  expect(log.turns[0]).toMatchObject({ model: "gpt-allowed", projectEnv: { KEY: "v" } });
  expect(costs).toEqual([["gpt-allowed", 0.02]]);
  // Without it, an unlisted model still falls back to the agent's default.
  await Effect.runPromise(runEphemeralConsult(ask));
  expect(log.turns[1]?.model).toBe("default");
  // Held to a model the team does not allow: refused, never another one.
  const refused = await Effect.runPromise(runEphemeralConsult({ ...ask, deps: { ...ask.deps, isModelAllowed: (m) => m === "default" }, exactModel: true }));
  expect(refused.ok).toBe(false);
  expect(log.turns).toHaveLength(2);
});

const TURN: PeerConsultTurnInfo = {
  threadId: "t-caller",
  turnId: "u1",
  projectId: "p1",
  cwd: "/tmp",
  agent: "claude",
  sandboxed: false,
  sandboxPolicy: null,
  caller: "local",
  cardTurn: false,
  unattended: false,
};
const LABELS = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" } as const;

/** One turn's tools over agents that answer `ok` (or `startTurn`), each with a signed-in account. */
const toolsWith = (over: Partial<PeerConsultDeps> = {}, startTurn?: AgentAdapter["startTurn"]) => {
  const log: FakeAdapterLog = { turns: [], stopped: [], ended: [] };
  const infoOf = (id: AgentId) => mkInfo(id, LABELS[id], "m");
  const deps: PeerConsultDeps = {
    listProjectThreads: () => Effect.succeed([]),
    readThreadEvents: () => Effect.succeed([]),
    listProviders: () => (["claude", "codex", "antigravity"] as const).map(infoOf),
    getAdapter: (id) => ({ ...makeFakeAdapter(infoOf(id), () => Effect.succeed("ok"), log), ...(startTurn === undefined ? {} : { startTurn }) }),
    sandboxFor,
    resolveAccount: (id) => {
      const account = mkAccount(`acc-${id}`, id);
      return Effect.succeed({ account, context: mkAccountCtx(account) });
    },
    ...over,
  };
  const tools = makePeerConsultTools(deps, TURN)[0]!.tools;
  const call = async (name: string, input: Record<string, string> = {}) => {
    const res = await Effect.runPromise(tools.find((x) => x.name === name)!.call(input));
    return { isError: res.isError, text: res.text, json: res.isError ? null : JSON.parse(res.text) };
  };
  return { call, log };
};

it("a caller without a sandbox gets its consult one of its own, read-only; when none can be made nobody is asked", async () => {
  const asked: string[] = [];
  const own = toolsWith({
    sandboxFor: (p) => {
      asked.push(`${p.agent} ${p.account.id} ${p.cwd}`);
      return Effect.succeed(SANDBOX);
    },
  });
  expect((await own.call(AGENT_CONSULT_TOOL, { agent: "antigravity", question: "?" })).isError).toBe(false);
  expect(asked).toEqual(["antigravity acc-antigravity /tmp"]);
  expect(own.log.turns[0]?.sandbox).toMatchObject({ allowWrite: [], denyRead: ["/secret"] });

  for (const none of [{ sandboxFor: () => Effect.succeed(null) }, { sandboxFor: () => Effect.die(new Error("no")) }]) {
    const { call, log } = toolsWith(none);
    const res = await call(AGENT_CONSULT_TOOL, { agent: "antigravity", question: "?" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("read-only sandbox could not be set up");
    expect(log.turns).toEqual([]);
  }
});

it("an agent whose CLI is not installed is not ready, is never picked, and asking it costs no call", async () => {
  const { call, log } = toolsWith({ isInstalled: (id) => Effect.succeed(id !== "codex") });
  const listed = (await call(PEER_LIST_TOOL)).json;
  expect(listed.availableProviders.map((p: { agent: string; ready: boolean }) => [p.agent, p.ready])).toEqual([
    ["claude", true],
    ["codex", false],
    ["antigravity", true],
  ]);
  for (let i = 0; i <= CONSULT_MAX_CALLS_PER_TURN; i++) {
    expect((await call(AGENT_CONSULT_TOOL, { agent: "codex", question: "?" })).text).toBe("Codex is not installed on this computer.");
  }
  expect((await call(AGENT_CONSULT_TOOL, { agent: "other", question: "?" })).json.provider).toBe("antigravity");
  expect(log.turns).toHaveLength(1);
  expect((await call(PEER_LIST_TOOL)).json.remainingConsultCallsThisTurn).toBe(CONSULT_MAX_CALLS_PER_TURN - 1);
});

it("an answer its agent did not finish says so; a whole one does not", async () => {
  const cut = toolsWith({}, () =>
    Stream.make({ type: "text-delta", partId: "p1", text: "The cause is" }, { type: "turn-failed", message: "Rate limit reached" }),
  );
  const partial = (await cut.call(AGENT_CONSULT_TOOL, { agent: "codex", question: "?" })).json;
  expect(partial.answer).toBe("The cause is");
  expect(partial.incomplete).toContain("Rate limit reached");
  expect((await toolsWith().call(AGENT_CONSULT_TOOL, { agent: "codex", question: "?" })).json).not.toHaveProperty("incomplete");
});

it("peer_list names the threads past its first ones and counts the rest", async () => {
  const threads = Array.from({ length: PEER_LIST_MAX + PEER_LIST_OLDER_MAX + 2 }, (_, i): PeerThreadSnapshot => ({
    id: `t${i}`,
    projectId: "p1",
    title: `Chat ${i}`,
    agent: "claude",
    model: "m",
    cwd: "/tmp",
    branch: null,
    running: false,
    isCard: false,
    updatedAt: "2026-12-26T00:00:00.000Z",
  }));
  const many = (await toolsWith({ listProjectThreads: () => Effect.succeed(threads) }).call(PEER_LIST_TOOL)).json;
  expect(many.peerThreads).toHaveLength(PEER_LIST_MAX);
  expect(many.olderThreads).toHaveLength(PEER_LIST_OLDER_MAX);
  expect(many.olderThreads[0]).toMatchObject({ threadId: `t${PEER_LIST_MAX}`, title: `Chat ${PEER_LIST_MAX}` });
  expect(many.threadsNotListed).toBe(2);
  const few = (await toolsWith({ listProjectThreads: () => Effect.succeed(threads.slice(0, 3)) }).call(PEER_LIST_TOOL)).json;
  expect(few).not.toHaveProperty("olderThreads");
  expect(few).not.toHaveProperty("threadsNotListed");
});

type Events = ReadonlyArray<Stream.Success<ReturnType<AgentAdapter["startTurn"]>>>;
/** A command the adapter refused by itself, then the turn's end without a word (Antigravity, seen 2026-12-27). */
const refusedCommand: Events = [
  { type: "tool-call", toolCallId: "c1", name: "Bash", input: { command: "git log --secret-flag" } },
  { type: "tool-result", toolCallId: "c1", output: "permission check failed", isError: true },
  { type: "usage", costUsd: 0.01, model: "m" } as unknown as Events[number],
  { type: "turn-completed" },
];
const words = (text: string): Events => [{ type: "text-delta", partId: "p", text }, { type: "turn-completed" }];

/** A chat to ask, and an agent that plays `turns` in order (its last one again and again). */
const askedPeer = (turns: ReadonlyArray<Events>, over: Partial<PeerConsultDeps> = {}) => {
  const seen: TurnContext[] = [];
  const spent: number[] = [];
  const peer: PeerThreadSnapshot = {
    id: "t-peer", projectId: "p1", title: "Peer", agent: "antigravity", model: "m", cwd: freshDir("consult-peer-"),
    branch: null, running: false, isCard: false, updatedAt: "2026-12-27T00:00:00.000Z",
  };
  const { call } = toolsWith({ listProjectThreads: () => Effect.succeed([peer]), recordSpend: (q) => spent.push(q.usd), ...over }, (ctx) => {
    seen.push(ctx);
    return Stream.fromIterable(turns[Math.min(seen.length, turns.length) - 1]!);
  });
  return { ask: () => call(PEER_ASK_TOOL, { threadId: "t-peer", question: "Done?" }), consult: () => call(AGENT_CONSULT_TOOL, { agent: "antigravity", question: "Done?" }), seen, spent };
};

it.each(["ask", "consult"] as const)("%s: an agent that ends without a word is asked once more, on the same call and just as read-only", async (kind) => {
  const t = askedPeer([refusedCommand, words("Two of three are done.")]);
  const res = await t[kind]();
  expect(res.json?.answer).toBe("Two of three are done.");
  expect(t.seen).toHaveLength(2);
  const [first, second] = t.seen as [TurnContext, TurnContext];
  // The rules reach an agent that never sees the system prompt.
  expect(first.input.text).toContain("You cannot run commands");
  expect(first.input.text).toContain("If a permission is refused");
  expect(first.input.text).not.toContain("use no tools at all");
  expect(second.input.text).toContain("use no tools at all");
  expect(second.threadId).not.toBe(first.threadId);
  expect(second.sandbox).toEqual(first.sandbox);
  expect(second.sandbox?.allowWrite).toEqual([]);
  expect(second.disallowedTools).toEqual(CONSULT_DISALLOWED_TOOLS);
  expect(await Effect.runPromise(second.approve({ toolName: "Bash", input: { command: "ls" } } as never))).not.toBe("allow");
  expect(t.spent).toEqual([0.01]);
  // Only one of the turn's calls went.
  for (let i = 1; i < CONSULT_MAX_CALLS_PER_TURN; i++) expect((await t[kind]()).isError).toBe(false);
  expect((await t[kind]()).isError).toBe(true);
});

it("two empty tries name the refused tool, not its command, and there is no third", async () => {
  const t = askedPeer([refusedCommand]);
  const res = await t.ask();
  expect(res.isError).toBe(true);
  expect(res.text).toContain("Bash");
  expect(res.text).not.toContain("git log");
  expect(t.seen).toHaveLength(2);
  expect(t.spent).toEqual([0.01, 0.01]);
});

it("a side query that did not ask for a second try (Summarize for me) gets one, and the plain line when it is empty", async () => {
  let turns = 0;
  const adapter: AgentAdapter = {
    ...makeFakeAdapter(mkInfo("codex", "Codex", "default"), () => Effect.succeed("ok"), { turns: [], stopped: [], ended: [] }),
    startTurn: () => (turns++, Stream.fromIterable(refusedCommand)),
  };
  const account = mkAccount("acc", "codex");
  const res = await Effect.runPromise(runEphemeralConsult({
    deps: { getAdapter: () => adapter, recordSpend: () => undefined, resolveAccount: () => Effect.succeed({ account, context: mkAccountCtx(account) }) },
    projectId: "p1", agent: "codex", cwd: freshDir("consult-side-"), sandboxPolicy: SANDBOX, systemPromptAppend: "", prompt: "?",
  }));
  expect(res).toMatchObject({ ok: false, error: "Codex returned an empty response." });
  expect(turns).toBe(1);
});

it("a whole answer, a partial one, an error and a timeout are not asked again; both tries share one time limit", async () => {
  const whole = askedPeer([words("Yes.")]);
  await whole.ask();
  const partial = askedPeer([[{ type: "text-delta", partId: "p", text: "Half" }, { type: "turn-failed", message: "cut" } as Events[number]]]);
  expect((await partial.ask()).json?.incomplete).toBeTruthy();
  const failed = askedPeer([[{ type: "turn-failed", message: "no login" } as Events[number]]]);
  expect((await failed.ask()).text).toContain("no login");
  expect([whole, partial, failed].map((t) => t.seen.length)).toEqual([1, 1, 1]);

  let turns = 0;
  const { call } = toolsWith({ timeoutMs: 400 }, () => {
    turns += 1;
    // The first try takes most of the time and says nothing; the second would never end.
    return turns === 1 ? Stream.fromEffect(Effect.delay(Effect.succeed({ type: "turn-completed" } as Events[number]), 250)) : Stream.never;
  });
  const at = Date.now();
  const late = await call(AGENT_CONSULT_TOOL, { agent: "codex", question: "?" });
  expect(late.text).toContain("timed out");
  expect(turns).toBe(2);
  expect(Date.now() - at).toBeLessThan(620);

  let hung = 0;
  const slow = toolsWith({ timeoutMs: 60 }, () => ((hung += 1), Stream.never));
  expect((await slow.call(AGENT_CONSULT_TOOL, { agent: "codex", question: "?" })).text).toContain("timed out");
  expect(hung).toBe(1);
});

it("an answered peer_ask leaves one note in the asked chat; a failed, late or refused one and agent_consult leave none", async () => {
  const notes: unknown[] = [];
  const noteAsked: PeerConsultDeps["noteAsked"] = (p) => Effect.sync(() => void notes.push(p));
  // Asked twice inside (the first try was empty), noted once.
  await askedPeer([refusedCommand, words("Two of three.")], { noteAsked }).ask();
  expect(notes).toEqual([{ threadId: "t-peer", question: "Done?", answer: "Two of three.", answeredBy: "antigravity", incomplete: null }]);
  notes.length = 0;
  await askedPeer([[{ type: "text-delta", partId: "p", text: "Half" }, { type: "turn-failed", message: "cut" } as Events[number]]], { noteAsked }).ask();
  expect(notes).toMatchObject([{ answer: "Half", incomplete: "cut" }]);
  notes.length = 0;

  await askedPeer([refusedCommand], { noteAsked }).ask();
  await askedPeer([[{ type: "turn-failed", message: "no login" } as Events[number]]], { noteAsked }).ask();
  await askedPeer([words("ok")], { noteAsked, isInstalled: () => Effect.succeed(false) }).ask();
  await askedPeer([words("ok")], { noteAsked, checkBudget: () => "over budget" }).ask();
  await askedPeer([words("ok")], { noteAsked }).consult();
  const late = toolsWith({ noteAsked, timeoutMs: 40, listProjectThreads: () => Effect.succeed([{ id: "t-peer", projectId: "p1", title: "Peer", agent: "codex", model: "m", cwd: "/tmp", branch: null, running: false, isCard: false, updatedAt: "" }]) }, () => Stream.never);
  expect((await late.call(PEER_ASK_TOOL, { threadId: "t-peer", question: "?" })).text).toContain("timed out");
  await late.call(PEER_LIST_TOOL);
  expect(notes).toEqual([]);
});

it("the answer comes back when its note cannot be written", async () => {
  const res = await askedPeer([words("Two of three.")], { noteAsked: () => Effect.die(new Error("disk full")) }).ask();
  expect(res.json?.answer).toBe("Two of three.");
});
