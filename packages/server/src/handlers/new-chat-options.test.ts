import { type Account, CLAUDE_MODELS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { Effect } from "effect";
import { Caller, LOCAL_CALLER, remoteCallerOf } from "../remote/caller.js";
import { getNewChatOptions, newChatOptions } from "./chat.js";

const account = (over: Partial<Account>): Account => ({
  id: "acc-1",
  kind: "claude",
  name: "Default",
  configDir: "/secret/path",
  managed: false,
  shareSetup: false,
  status: "ok",
  statusAt: null,
  credentialWarning: false,
  links: [],
  mcpShare: null,
  identity: null,
  isDefault: true,
  createdAt: "2026-12-08T00:00:00.000Z",
  ...over,
});

const claude = { id: "claude" as const, label: "Claude", models: CLAUDE_MODELS, scripted: false };

describe("GetNewChatOptions (iPhone new chat, contract 1.2)", () => {
  it("answers the Mac composer's defaults: first agent and model, auto, no worktree", () => {
    const out = newChatOptions([claude], [account({})], false);
    expect(out.defaults).toEqual({ agent: "claude", model: CLAUDE_MODELS[0]!.id, permissionMode: "auto", worktree: false });
    expect(out.agents).toEqual([claude]);
  });

  it("labels accounts as the Mac does and leaves out paths and identity", () => {
    const out = newChatOptions(
      [claude],
      [
        account({ id: "a", isDefault: true }),
        account({ id: "b", name: "Work", isDefault: false, status: "needs-login", identity: { name: null, email: "w@example.com", orgName: null, plan: null, authMethod: null } }),
      ],
      false,
    );
    expect(out.accounts).toEqual([
      { id: "a", kind: "claude", label: "Default", isDefault: true, status: "ok" },
      { id: "b", kind: "claude", label: "w@example.com", isDefault: false, status: "needs-login" },
    ]);
    expect(JSON.stringify(out)).not.toContain("/secret/path");
  });

  it("gives a remote non-owner no accounts and ask, as CreateThread makes its chat", () => {
    const out = newChatOptions([claude], [], true);
    expect(out.accounts).toEqual([]);
    expect(out.defaults.permissionMode).toBe("ask");
  });

  it("starts the owner's chat in their Approvals setting, a non-owner's always in ask", () => {
    expect(newChatOptions([claude], [], false, "ask").defaults.permissionMode).toBe("ask");
    expect(newChatOptions([claude], [], true, "auto").defaults.permissionMode).toBe("ask");
    const owner = Effect.runSync(getNewChatOptions([claude], Effect.succeed([]), "ask").pipe(Effect.provideService(Caller, LOCAL_CALLER)));
    expect(owner.defaults.permissionMode).toBe("ask");
  });

  it("drops accounts of an agent kind that is not offered", () => {
    const out = newChatOptions([claude], [account({ id: "x", kind: "codex" as Account["kind"] })], false);
    expect(out.accounts).toEqual([]);
  });
});

describe("GetNewChatOptions handler: who is asking", () => {
  const remote = (isOwner: boolean) =>
    Effect.provideService(Caller, remoteCallerOf({ deviceId: "d", accountId: "r", name: "Phone", isOwner }));

  const run = (provide: <A, E>(e: Effect.Effect<A, E>) => Effect.Effect<A, E>) => {
    let listed = 0;
    const list = Effect.sync(() => {
      listed++;
      return [account({ id: "owner-acc" })];
    });
    const out = Effect.runSync(provide(getNewChatOptions([claude], list)));
    return { out, listed };
  };

  it("never lists the owner's accounts for a grantee", () => {
    const { out, listed } = run(remote(false));
    expect(listed).toBe(0);
    expect(out.accounts).toEqual([]);
    expect(out.defaults.permissionMode).toBe("ask");
  });

  it("lists them for this Mac's window and for the owner's phone", () => {
    for (const provide of [Effect.provideService(Caller, LOCAL_CALLER), remote(true)]) {
      const { out, listed } = run(provide);
      expect(listed).toBe(1);
      expect(out.accounts.map((a) => a.id)).toEqual(["owner-acc"]);
      expect(out.defaults.permissionMode).toBe("auto");
    }
  });
});
