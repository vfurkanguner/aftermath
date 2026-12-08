import { describe, expect, it } from "vite-plus/test";
import { type ManagedMcpServerInput, mcpInputProblem, placeholderName, shareEntry } from "./mcp-servers.js";

const base: ManagedMcpServerInput = { name: "x", transport: "stdio", command: "node", args: [], url: "", env: [], headers: [] };

describe("mcpInputProblem", () => {
  it("accepts a plain stdio server and an http one", () => {
    expect(mcpInputProblem(base)).toBeNull();
    expect(mcpInputProblem({ ...base, transport: "http", command: "", url: "https://h/mcp" })).toBeNull();
  });
  it("refuses bad names, reserved names, missing commands, bad URLs and bad pairs", () => {
    expect(mcpInputProblem({ ...base, name: "" })).not.toBeNull();
    expect(mcpInputProblem({ ...base, name: "e2e" })).toContain("Aftermath uses itself");
    expect(mcpInputProblem({ ...base, command: " " })).toBe("A command is needed.");
    expect(mcpInputProblem({ ...base, transport: "sse", url: "ftp://x" })).toBe("The URL must be http or https.");
    expect(mcpInputProblem({ ...base, env: [{ key: "1BAD", secret: false, value: "v" }] })).toContain("not a valid env var");
    expect(mcpInputProblem({ ...base, env: [{ key: "A", secret: false }] })).toBe("A needs a value.");
    // An empty secret is refused (it would store, or overwrite the Keychain value with, ""); no value keeps a stored one.
    expect(mcpInputProblem({ ...base, env: [{ key: "A", secret: true, value: "" }] })).toBe("A needs a value.");
    expect(mcpInputProblem({ ...base, env: [{ key: "A", secret: true }] })).toBeNull();
    expect(mcpInputProblem({ ...base, env: [{ key: "A", secret: false, value: "" }] })).toBeNull();
    expect(
      mcpInputProblem({
        ...base,
        env: [
          { key: "A", secret: true },
          { key: "A", secret: true },
        ],
      }),
    ).toBe("A is listed twice.");
  });
});

describe("shareEntry", () => {
  it("writes secrets as ${NAME} placeholders and plain values as they are", () => {
    expect(
      shareEntry({
        transport: "stdio",
        command: "npx",
        args: ["-y", "srv"],
        url: "",
        env: [
          { key: "TOKEN", secret: true, set: true },
          { key: "MODE", secret: false, value: "fast", set: true },
        ],
        headers: [],
      }),
    ).toEqual({ entry: { command: "npx", args: ["-y", "srv"], env: { TOKEN: "${TOKEN}", MODE: "fast" } }, placeholders: ["TOKEN"] });
    expect(
      shareEntry({ transport: "http", command: "", args: [], url: "https://h", env: [], headers: [{ key: "Authorization", secret: true, set: true }] }),
    ).toEqual({ entry: { type: "http", url: "https://h", headers: { Authorization: "${AUTHORIZATION}" } }, placeholders: ["AUTHORIZATION"] });
  });
  it("names a header's placeholder in upper case", () => {
    expect(placeholderName("header", "X-Api-Key")).toBe("X_API_KEY");
    expect(placeholderName("env", "my_key")).toBe("my_key");
  });
});
