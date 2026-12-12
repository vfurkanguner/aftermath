import { readFileSync } from "node:fs";
import type { AccountContext, TurnContext } from "@aftermath/contracts";
import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { threadParams, turnInput } from "./index.js";
import { COMMAND_APPROVAL, FILE_CHANGE_APPROVAL } from "./protocol.js";

/*
 * The adapter's protocol against the generated schema (`src/_generated/app-server.schema.json`,
 * from `codex app-server generate-json-schema --experimental`; `scripts/generate-schema.mjs`). A
 * Codex that renames a method or a field the adapter sends or reads fails here, not in a live turn.
 */

type JsonSchema = Record<string, unknown>;
const schema = JSON.parse(readFileSync(new URL("./_generated/app-server.schema.json", import.meta.url), "utf8")) as {
  codexVersion: string;
  methods: Record<"clientRequests" | "serverRequests" | "serverNotifications" | "clientNotifications", string[]>;
  definitions: Record<string, JsonSchema>;
  requests: Record<string, JsonSchema & { definitions: Record<string, JsonSchema> }>;
};

const def = (name: string): JsonSchema => {
  const found = schema.definitions[name];
  if (found === undefined) throw new Error(`${name} is not in the generated schema`);
  return found;
};
const propsOf = (s: JsonSchema): string[] => Object.keys((s["properties"] as Record<string, unknown> | undefined) ?? {});
const variantsOf = (s: JsonSchema): JsonSchema[] => ((s["oneOf"] ?? s["anyOf"] ?? []) as JsonSchema[]);
/** A tagged union's variant (`type` = `tag`). */
const variant = (s: JsonSchema, tag: string): JsonSchema => {
  const found = variantsOf(s).find((v) => {
    const type = (v["properties"] as Record<string, { enum?: string[]; const?: string }> | undefined)?.["type"];
    return type?.enum?.[0] === tag || type?.const === tag;
  });
  if (found === undefined) throw new Error(`no ${tag} variant`);
  return found;
};
/** Every string a (possibly union) enum allows. */
const enumValues = (s: JsonSchema): string[] => {
  const own = (s["enum"] as string[] | undefined) ?? [];
  return [...own, ...variantsOf(s).flatMap((v) => enumValues(v))];
};
const decisionEnum = (file: string): string[] => {
  const request = schema.requests[file]!;
  const name = Object.keys(request.definitions).find((n) => n.endsWith("Decision"))!;
  return enumValues(request.definitions[name]!);
};

const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
const ctxOf = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "gpt-5.5-codex",
  planMode: true,
  systemPromptAppend: "preset",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hi", attachments: [{ id: "a", name: "x.png", mime: "image/png", kind: "image", size: 1, path: "/att/x.png", inline: true }] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account,
  sandbox: { allowWrite: ["/repo"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] },
  agentEnv: {},
  turnMcpServers: { e2e: { type: "stdio", command: "e2e", args: ["mcp"], env: {} } },
  ...over,
});

describe(`the adapter speaks the generated app-server protocol (${schema.codexVersion})`, () => {
  test("every method it calls, answers or listens to exists", () => {
    const { clientRequests, serverRequests, serverNotifications, clientNotifications } = schema.methods;
    for (const m of ["initialize", "thread/start", "thread/resume", "turn/start", "turn/interrupt", "model/list", "account/read", "account/rateLimits/read"]) {
      expect(clientRequests, m).toContain(m);
    }
    expect(clientNotifications).toContain("initialized");
    expect(serverRequests).toContain(COMMAND_APPROVAL);
    expect(serverRequests).toContain(FILE_CHANGE_APPROVAL);
    for (const m of [
      "item/agentMessage/delta",
      "item/reasoning/summaryTextDelta",
      "item/reasoning/textDelta",
      "item/started",
      "item/completed",
      "thread/tokenUsage/updated",
      "account/rateLimits/updated",
      "turn/completed",
      "error",
    ]) {
      expect(serverNotifications, m).toContain(m);
    }
  });

  test("initialize: clientInfo and the experimental API it relies on", () => {
    expect(propsOf(def("InitializeParams"))).toEqual(expect.arrayContaining(["clientInfo", "capabilities"]));
    expect(propsOf(def("InitializeCapabilities"))).toContain("experimentalApi");
  });

  test("thread/start and thread/resume take every field the adapter sends, sandboxed or not", () => {
    for (const over of [{}, { sandbox: null, planMode: false }]) {
      const params = threadParams(ctxOf(over), { "aftermath-board": { url: "http://127.0.0.1:1/mcp/aftermath-board" } }, true);
      for (const name of ["ThreadStartParams", "ThreadResumeParams"]) {
        expect(propsOf(def(name)), name).toEqual(expect.arrayContaining(Object.keys(params)));
      }
    }
    expect(propsOf(def("ThreadResumeParams"))).toContain("threadId");
    // A sandboxed turn names its profile, never with the older `sandbox` setting.
    const sandboxed = threadParams(ctxOf());
    expect(sandboxed.permissions).toBe("aftermath");
    expect(sandboxed).not.toHaveProperty("sandbox");
    expect(enumValues(def("SandboxMode"))).toEqual(expect.arrayContaining(["read-only", "danger-full-access"]));
    expect(enumValues(def("AskForApproval"))).toContain("untrusted");
  });

  test("their answers report the active permission profile the adapter checks", () => {
    for (const name of ["ThreadStartResponse", "ThreadResumeResponse"]) {
      expect(propsOf(def(name)), name).toEqual(expect.arrayContaining(["thread", "activePermissionProfile"]));
    }
    expect(propsOf(def("ActivePermissionProfile"))).toContain("id");
  });

  test("turn/start: its fields, the user input kinds, the sandbox policies", () => {
    expect(propsOf(def("TurnStartParams"))).toEqual(expect.arrayContaining(["threadId", "input", "cwd", "approvalPolicy", "sandboxPolicy", "model"]));
    expect(propsOf(def("TurnInterruptParams"))).toEqual(expect.arrayContaining(["threadId", "turnId"]));
    const input = turnInput(ctxOf());
    expect(input.map((i) => i.type)).toEqual(["text", "localImage"]);
    expect(propsOf(variant(def("UserInput"), "text"))).toContain("text");
    expect(propsOf(variant(def("UserInput"), "localImage"))).toContain("path");
    for (const tag of ["readOnly", "dangerFullAccess", "workspaceWrite"]) variant(def("SandboxPolicy"), tag);
  });

  test("the items and notifications the mapper reads have the fields it reads", () => {
    const item = def("ThreadItem");
    expect(propsOf(variant(item, "agentMessage"))).toContain("text");
    expect(propsOf(variant(item, "reasoning"))).toContain("summary");
    expect(propsOf(variant(item, "commandExecution"))).toEqual(expect.arrayContaining(["command", "cwd", "status", "aggregatedOutput", "exitCode"]));
    expect(propsOf(variant(item, "fileChange"))).toEqual(expect.arrayContaining(["changes", "status"]));
    expect(propsOf(def("FileUpdateChange"))).toContain("path");
    expect(propsOf(variant(item, "mcpToolCall"))).toEqual(expect.arrayContaining(["server", "tool", "arguments", "status", "result", "error"]));
    expect(propsOf(variant(item, "webSearch"))).toContain("query");
    expect(propsOf(def("AgentMessageDeltaNotification"))).toEqual(expect.arrayContaining(["threadId", "itemId", "delta"]));
    expect(propsOf(def("ReasoningSummaryTextDeltaNotification"))).toEqual(expect.arrayContaining(["itemId", "delta"]));
    expect(propsOf(def("ThreadTokenUsage"))).toContain("last");
    expect(propsOf(def("TokenUsageBreakdown"))).toEqual(
      expect.arrayContaining(["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"]),
    );
    expect(propsOf(def("TurnCompletedNotification"))).toContain("turn");
    expect(propsOf(def("Turn"))).toEqual(expect.arrayContaining(["id", "status", "error"]));
    expect(enumValues(def("TurnStatus"))).toEqual(expect.arrayContaining(["completed", "interrupted", "failed"]));
    expect(propsOf(def("TurnError"))).toContain("message");
    expect(propsOf(def("ErrorNotification"))).toEqual(expect.arrayContaining(["error", "willRetry"]));
  });

  test("usage, plan limits and the model catalog have the fields the adapter reads", () => {
    expect(propsOf(def("AccountRateLimitsUpdatedNotification"))).toContain("rateLimits");
    expect(propsOf(def("RateLimitSnapshot"))).toEqual(expect.arrayContaining(["primary", "secondary"]));
    expect(propsOf(def("RateLimitWindow"))).toEqual(expect.arrayContaining(["usedPercent", "windowDurationMins", "resetsAt"]));
    expect(propsOf(def("GetAccountRateLimitsResponse"))).toContain("rateLimits");
    expect(propsOf(def("GetAccountResponse"))).toContain("account");
    variant(def("Account"), "apiKey");
    expect(propsOf(variant(def("Account"), "chatgpt"))).toContain("planType");
    expect(propsOf(def("ModelListResponse"))).toEqual(expect.arrayContaining(["data", "nextCursor"]));
    expect(propsOf(def("Model"))).toEqual(expect.arrayContaining(["id", "model", "displayName", "hidden"]));
  });

  test("approvals: the request fields the gate's asks are built from, and the decisions sent back", () => {
    expect(propsOf(schema.requests["CommandExecutionRequestApprovalParams"]!)).toEqual(
      expect.arrayContaining(["threadId", "turnId", "itemId", "command", "cwd", "reason"]),
    );
    expect(propsOf(schema.requests["FileChangeRequestApprovalParams"]!)).toEqual(
      expect.arrayContaining(["threadId", "turnId", "itemId", "reason", "grantRoot"]),
    );
    // The escalation fields a sandboxed turn declines (`commandEscalation`, `fileChangeEscalation`).
    const command = schema.requests["CommandExecutionRequestApprovalParams"]!;
    expect(propsOf(command)).toEqual(expect.arrayContaining(["additionalPermissions", "networkApprovalContext", "kind"]));
    expect(enumValues(command.definitions["CommandExecutionApprovalKind"]!)).toEqual(
      expect.arrayContaining(["command", "writeStdin", "humanCommand"]),
    );
    expect(decisionEnum("CommandExecutionRequestApprovalResponse")).toEqual(expect.arrayContaining(["accept", "decline"]));
    expect(decisionEnum("FileChangeRequestApprovalResponse")).toEqual(expect.arrayContaining(["accept", "decline"]));
  });
});
