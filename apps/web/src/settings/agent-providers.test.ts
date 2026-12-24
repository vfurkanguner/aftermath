import { ACCOUNT_KINDS, type AccountIdentity } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { AGENT_PROVIDERS, methodLabel } from "./agent-providers";

const identity = (authMethod: string | null): AccountIdentity => ({ name: null, email: null, orgName: null, plan: null, authMethod });

describe("AGENT_PROVIDERS", () => {
  it("lists every account kind as a live provider with at least one sign-in method", () => {
    for (const kind of ACCOUNT_KINDS) {
      const p = AGENT_PROVIDERS.find((x) => x.kind === kind);
      expect(p, kind).toBeDefined();
      expect(p!.methods.length).toBeGreaterThan(0);
    }
  });

  it("offers Antigravity's sign-ins: Google account (or with a code), Gemini API key, Vertex AI", () => {
    const p = AGENT_PROVIDERS.find((x) => x.id === "antigravity")!;
    expect(p.kind).toBe("antigravity");
    expect(p.methods.map((m) => m.label)).toEqual(["Google account", "Google account, with a code", "Gemini API key", "Vertex AI"]);
  });

  it("never asks for a password, token or key in its copy", () => {
    for (const m of AGENT_PROVIDERS.flatMap((p) => p.methods)) {
      expect(m.hint).not.toMatch(/\b(enter|paste|type) (your|a|the)\b/i);
    }
  });
});

describe("methodLabel", () => {
  it("names the sign-in method the agent reports", () => {
    expect(methodLabel(null)).toBeNull();
    expect(methodLabel(identity(null))).toBeNull();
    expect(methodLabel(identity("claude.ai"))).toBe("Subscription");
    expect(methodLabel(identity("api_key"))).toBe("API key");
    expect(methodLabel(identity("console"))).toBe("API key");
  });
});
