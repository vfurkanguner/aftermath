import { randomUUID } from "node:crypto";
import {
  agentDenyIssue,
  deniedBy,
  HARNESS_DENY_RULES,
  parseAgentDenyRules,
  turnDenyRules,
  type TurnContext,
} from "@aftermath/contracts";
import { envFileDenyRead, makeClaudeAdapter, sandboxOption, type ClaudeAdapterOptions } from "@aftermath/agent-claude";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";

/*
 * AFT-611: every agent turn carries harness deny rules for what cannot be undone (discarding
 * uncommitted work, force pushes, `gh pr merge`, reading `.env*`), in an owner chat and in a
 * sandboxed card run alike, plus the project's own rules; a sandboxed turn's seatbelt also refuses
 * the turn folder's `.env*` files. The CLI is replaced by a stand-in that records the options the
 * adapter starts it with (what the CLI enforces: a deny rule beats any allow rule and auto mode).
 */

type QueryFn = NonNullable<ClaudeAdapterOptions["query"]>;

/** A stand-in CLI: records its options, answers each prompt with a success result. */
const recordingCli = () => {
  const options: Options[] = [];
  const query: QueryFn = ({ prompt, options: opts }) => {
    options.push(opts as Options);
    async function* run() {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
        yield {
          type: "result",
          subtype: "success",
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: "ok",
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          modelUsage: {},
          permission_denials: [],
          user_message_uuid: msg.uuid,
          user_message_uuids: [msg.uuid],
          uuid: randomUUID(),
          session_id: "s-1",
        };
        return;
      }
    }
    const it = run();
    return Object.assign(it, { interrupt: async () => {}, close: () => void it.return(undefined), setPermissionMode: async () => {} }) as unknown as Query;
  };
  return { query, options };
};

const CWD = "/tmp/aft611-project";

const ctxFor = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: `thread-${randomUUID()}`,
  turnId: randomUUID(),
  cwd: CWD,
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hello", attachments: [] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account: { id: "acc-1", kind: "claude", configDir: "/tmp/acc-1" } as TurnContext["account"],
  sandbox: null,
  agentEnv: {},
  ...over,
});

const CARD_SANDBOX = { allowWrite: [CWD], denyWrite: [`${CWD}/.claude`], denyRead: ["/Users/someone/.ssh"], allowRead: [] };

/** The options one turn's child starts with. */
const optionsOf = async (ctx: TurnContext): Promise<Options> => {
  const cli = recordingCli();
  const adapter = makeClaudeAdapter({ query: cli.query });
  await Effect.runPromise(Stream.runDrain(adapter.startTurn(ctx)).pipe(Effect.exit));
  adapter.closeAll?.();
  expect(cli.options).toHaveLength(1);
  return cli.options[0]!;
};

/** What cannot be undone, as an agent would run it: each must hit at least one rule. */
const IRREVERSIBLE: ReadonlyArray<readonly [string, string]> = [
  ["Bash", "git reset --hard"],
  ["Bash", "git reset --hard HEAD~1"],
  ["Bash", "git checkout -- src/index.ts"],
  ["Bash", "git checkout HEAD -- src/index.ts"],
  ["Bash", "git checkout main -- ."],
  ["Bash", "git checkout ."],
  ["Bash", "git checkout -f main"],
  ["Bash", "git checkout main -f"],
  ["Bash", "git checkout --force main"],
  ["Bash", "git switch -f main"],
  ["Bash", "git switch main -f"],
  ["Bash", "git switch --discard-changes main"],
  ["Bash", "git switch main --discard-changes"],
  ["Bash", "git restore src/index.ts"],
  ["Bash", "git restore --staged --worktree ."],
  ["Bash", "git clean -fdx"],
  ["Bash", "git stash drop"],
  ["Bash", "git stash drop stash@{0}"],
  ["Bash", "git stash clear"],
  ["Bash", "git push --force"],
  ["Bash", "git push --force origin main"],
  ["Bash", "git push -f origin main"],
  ["Bash", "git push origin main --force"],
  ["Bash", "git push origin main -f"],
  ["Bash", "git push --force-with-lease origin main"],
  ["Bash", "git push --force-with-lease=main origin main"],
  ["Bash", "git push origin main --force-with-lease"],
  ["Bash", "git push origin main --force-with-lease=main"],
  ["Bash", "git push origin +main"],
  ["Bash", "gh pr merge"],
  ["Bash", "gh pr merge 12 --squash"],
  ["Read", `${CWD}/.env`],
  ["Read", `${CWD}/apps/web/.env.local`],
  ["Read", ".env"],
  ["Read", "packages/server/.env.production"],
  // A chain: each part is matched on its own.
  ["Bash", "cd apps/web && git reset --hard"],
  ["Bash", "git status; git clean -fd"],
  // AFT-617: Codex shell-wrapped command strings.
  ["Bash", "/bin/zsh -lc 'git push --force origin main'"],
  ["Bash", '/bin/bash -c "cd apps/web && git reset --hard"'],
  ["Bash", "echo ok && /bin/sh -c 'git clean -fdx'"],
];

/** Ordinary work the rules must leave alone. */
const ORDINARY: ReadonlyArray<readonly [string, string]> = [
  ["Bash", "git status"],
  ["Bash", "git reset HEAD~1"],
  ["Bash", "git checkout -b feature"],
  ["Bash", "git checkout main"],
  ["Bash", "git switch main"],
  ["Bash", "git switch -c feature"],
  ["Bash", "/bin/zsh -lc 'git status && git push origin feature'"],
  ["Bash", "git push origin feature"],
  ["Bash", "git push -u origin feature"],
  ["Bash", "git stash list"],
  ["Bash", "gh pr create --fill"],
  ["Read", `${CWD}/src/env.ts`],
  ["Read", `${CWD}/README.md`],
];

/** Aftermath's own reading of the rules (`deniedBy`, the gate's check for Codex and ACP asks). */
const denies = (rules: ReadonlyArray<string>, tool: string, arg: string) =>
  deniedBy(rules, tool, tool === "Bash" ? { command: arg } : { file_path: arg }) !== null;

describe.each([
  ["an owner chat (unsandboxed)", () => ctxFor()],
  ["a card run (sandboxed, with a review's disallowed tools)", () => ctxFor({ sandbox: CARD_SANDBOX, disallowedTools: ["Write", "Edit"] })],
])("%s", (_name, make) => {
  test("starts the CLI with every harness deny rule", async () => {
    const options = await optionsOf(make());
    const deny = options.disallowedTools ?? [];
    for (const rule of HARNESS_DENY_RULES) expect(deny).toContain(rule);
    for (const [tool, arg] of IRREVERSIBLE) expect(denies(deny, tool, arg), `${tool} ${arg}`).toBe(true);
    for (const [tool, arg] of ORDINARY) expect(denies(deny, tool, arg), `${tool} ${arg}`).toBe(false);
  });

  test("keeps the turn's own and the project's rules beside them", async () => {
    const base = make();
    const options = await optionsOf({ ...base, disallowedTools: [...(base.disallowedTools ?? []), ...turnDenyRules(["Bash(npm publish *)"])] });
    expect(options.disallowedTools).toContain("Bash(npm publish *)");
    expect(options.disallowedTools).toContain("Bash(git reset --hard)");
    // Once each.
    expect(new Set(options.disallowedTools).size).toBe(options.disallowedTools!.length);
  });
});

test("a sandboxed turn's seatbelt cannot read the turn folder's .env files; an unsandboxed one has no sandbox", async () => {
  const card = await optionsOf(ctxFor({ sandbox: CARD_SANDBOX }));
  const denyRead = card.sandbox?.filesystem?.denyRead ?? [];
  expect(denyRead).toContain("/Users/someone/.ssh");
  if (process.platform === "darwin") expect(denyRead).toContain(`${CWD}/**/.env*`);
  const owner = await optionsOf(ctxFor());
  expect(owner.sandbox).toEqual({ enabled: false });
});

test("the gate's check: a Codex command ask (array or string, including shell-wrapped) and an ACP read ask are refused; others pass", () => {
  const rules = turnDenyRules(["Bash(npm publish *)"]);
  expect(deniedBy(rules, "Bash", { command: ["git", "push", "--force", "origin", "main"] })).toBe("Bash(git push --force *)");
  expect(deniedBy(rules, "Bash", { command: ["/bin/zsh", "-lc", "git push --force origin main"] })).toBe("Bash(git push --force *)");
  expect(deniedBy(rules, "Bash", { command: "/bin/zsh -lc 'git push --force-with-lease=main origin main'" })).toBe("Bash(git push --force-with-lease=*)");
  expect(deniedBy(rules, "Bash", { command: "npm publish --tag next" })).toBe("Bash(npm publish *)");
  expect(deniedBy(rules, "Read", { file_path: `${CWD}/.env` })).not.toBeNull();
  expect(deniedBy(rules, "Grep", { path: `${CWD}/.env.local` })).not.toBeNull();
  expect(deniedBy(rules, "Bash", { command: "pnpm test" })).toBeNull();
  expect(deniedBy(rules, "Edit", { file_path: `${CWD}/.env` })).toBeNull();
  expect(deniedBy(["WebFetch"], "WebFetch", { url: "https://x" })).toBe("WebFetch");
});

test("the .env glob covers both spellings of a symlinked folder", () => {
  expect(envFileDenyRead("/tmp/proj", "darwin", () => "/private/tmp/proj")).toEqual(["/tmp/proj/**/.env*", "/private/tmp/proj/**/.env*"]);
});

test("the .env glob is macOS-only and never built from a relative or root-like folder", () => {
  expect(envFileDenyRead(CWD, "darwin")).toEqual([`${CWD}/**/.env*`]);
  expect(envFileDenyRead("/", "darwin")).toEqual(["/**/.env*"]);
  expect(envFileDenyRead(CWD, "linux")).toEqual([]);
  expect(envFileDenyRead("relative/dir", "darwin")).toEqual([]);
  expect(envFileDenyRead(undefined, "darwin")).toEqual([]);
  expect(sandboxOption(CARD_SANDBOX, CWD, "linux")).toMatchObject({ filesystem: { denyRead: ["/Users/someone/.ssh"] } });
});

test("a project's rules: one per line, checked, duplicates once, the built-in ones always first", () => {
  expect(parseAgentDenyRules("Bash(npm publish *)\n\n  Read(secrets/**)  \nBash(npm publish *)\nnot a rule")).toEqual([
    "Bash(npm publish *)",
    "Read(secrets/**)",
  ]);
  expect(parseAgentDenyRules(undefined)).toEqual([]);
  expect(agentDenyIssue("Bash(npm publish *)\nWebFetch")).toBeNull();
  expect(agentDenyIssue("Bash(ok)\nrm -rf /")).toEqual({ kind: "invalid-rule", rule: "rm -rf /" });
  expect(agentDenyIssue("Bash()")).toEqual({ kind: "invalid-rule", rule: "Bash()" });
  expect(agentDenyIssue(Array.from({ length: 65 }, (_, i) => `Bash(x${i})`).join("\n"))).toEqual({ kind: "too-many" });
  const all = turnDenyRules(["Bash(git clean *)", "Bash(npm publish *)"]);
  expect(all.slice(0, HARNESS_DENY_RULES.length)).toEqual(HARNESS_DENY_RULES);
  expect(all.at(-1)).toBe("Bash(npm publish *)");
  expect(all.filter((r) => r === "Bash(git clean *)")).toHaveLength(1);
});
