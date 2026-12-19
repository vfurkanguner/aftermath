import { randomUUID } from "node:crypto";
import {
  agentDenyIssue,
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

/**
 * The CLI's permission-rule match, as documented: `Tool(spec)` where `*` matches any text and
 * the whole command must match; a Read rule is a gitignore-style glob (`**` any folders).
 */
const ruleMatches = (rule: string, tool: string, arg: string): boolean => {
  const m = /^([A-Za-z]+)\((.*)\)$/s.exec(rule);
  if (m === null || m[1] !== tool) return false;
  const spec = tool === "Read" ? m[2]!.replace(/^\/\//, "/") : m[2]!;
  const escaped = spec.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const pattern =
    tool === "Read"
      ? escaped.replace(/\*\*\//g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, "(?:.*/)?")
      : escaped.replace(/\*/g, ".*");
  return new RegExp(`^${pattern}$`, "s").test(arg);
};

/** What cannot be undone, as an agent would run it: each must hit at least one rule. */
const IRREVERSIBLE: ReadonlyArray<readonly [string, string]> = [
  ["Bash", "git reset --hard"],
  ["Bash", "git reset --hard HEAD~1"],
  ["Bash", "git checkout -- src/index.ts"],
  ["Bash", "git checkout ."],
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
  ["Bash", "git push origin main --force-with-lease"],
  ["Bash", "git push origin +main"],
  ["Bash", "gh pr merge"],
  ["Bash", "gh pr merge 12 --squash"],
  ["Read", `${CWD}/.env`],
  ["Read", `${CWD}/apps/web/.env.local`],
  ["Read", ".env"],
  ["Read", "packages/server/.env.production"],
];

/** Ordinary work the rules must leave alone. */
const ORDINARY: ReadonlyArray<readonly [string, string]> = [
  ["Bash", "git status"],
  ["Bash", "git reset HEAD~1"],
  ["Bash", "git checkout -b feature"],
  ["Bash", "git checkout main"],
  ["Bash", "git push origin feature"],
  ["Bash", "git push -u origin feature"],
  ["Bash", "git stash list"],
  ["Bash", "gh pr create --fill"],
  ["Read", `${CWD}/src/env.ts`],
  ["Read", `${CWD}/README.md`],
];

const denies = (rules: ReadonlyArray<string>, tool: string, arg: string) => rules.some((rule) => ruleMatches(rule, tool, arg));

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
