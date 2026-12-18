import { describe, expect, it } from "vite-plus/test";
import {
  buildCatalog,
  commandQuery,
  completeCommand,
  type ComposerCommand,
  filterCommands,
  isFillIn,
  mergeAnnounced,
  parseCommand,
} from "./commands.js";

const cmd = (name: string, source: ComposerCommand["source"], description = ""): ComposerCommand => ({
  name,
  description,
  argumentHint: "",
  source,
});

describe("buildCatalog", () => {
  it("offers the /loop fill-in to an agent without a loop of its own", () => {
    const catalog = buildCatalog([cmd("compact", "builtin")]);
    expect(catalog.map((c) => `${c.source}:${c.name}`)).toEqual(["builtin:compact", "fill-in:loop"]);
    expect(isFillIn(catalog, "loop")).toBe(true);
  });

  it("runs the agent's own /loop where it has one: no fill-in", () => {
    const catalog = buildCatalog([cmd("loop", "builtin", "Claude's loop")]);
    expect(catalog).toEqual([cmd("loop", "builtin", "Claude's loop")]);
    expect(isFillIn(catalog, "loop")).toBe(false);
  });

  it("hides terminal-only built-ins and the agent's own terminal list, nothing else", () => {
    const catalog = buildCatalog(
      [cmd("config", "builtin"), cmd("login", "builtin"), cmd("exit", "builtin"), cmd("review", "builtin"), cmd("statusline", "builtin"), cmd("deploy", "project")],
      ["statusline"],
    );
    expect(catalog.map((c) => c.name)).toEqual(["review", "deploy", "loop"]);
  });

  it("keeps a project command even when its name is a terminal one, unchanged", () => {
    expect(buildCatalog([cmd("config", "project")]).map((c) => c.name)).toEqual(["config", "loop"]);
  });

  it("groups by source, then by name, and drops duplicates and leading slashes", () => {
    const catalog = buildCatalog([cmd("zeta", "skill"), cmd("/alpha", "project"), cmd("alpha", "personal"), cmd("beta", "builtin")]);
    expect(catalog.map((c) => `${c.source}:${c.name}`)).toEqual(["builtin:beta", "project:alpha", "skill:zeta", "fill-in:loop"]);
  });
});

describe("mergeAnnounced", () => {
  it("a partial list keeps the descriptions a full list gave", () => {
    const kept = [{ ...cmd("review", "project", "Review the diff"), argumentHint: "<pr>" }];
    const merged = mergeAnnounced(kept, { type: "commands", partial: true, commands: [cmd("review", "builtin"), cmd("new", "builtin")] });
    expect(merged).toEqual([{ ...cmd("review", "project", "Review the diff"), argumentHint: "<pr>" }, cmd("new", "builtin")]);
  });

  it("a full list replaces the kept one", () => {
    expect(mergeAnnounced([cmd("a", "builtin")], { type: "commands", commands: [cmd("b", "builtin")] })).toEqual([cmd("b", "builtin")]);
  });
});

describe("the composer's text", () => {
  it("opens the menu only for a slash at the start, until a space", () => {
    expect(commandQuery("/")).toBe("");
    expect(commandQuery("/rev")).toBe("rev");
    expect(commandQuery("/review ")).toBeNull();
    expect(commandQuery("hi /rev")).toBeNull();
    expect(commandQuery("")).toBeNull();
  });

  it("filters by name prefix, then a plugin's part, then contains, then description", () => {
    const all = [cmd("preview", "project"), cmd("review", "builtin"), cmd("gh:review-pr", "plugin"), cmd("deploy", "project", "ship and review")];
    expect(filterCommands(all, "rev").map((c) => c.name)).toEqual(["review", "gh:review-pr", "preview", "deploy"]);
    expect(filterCommands(all, "REV")[0]!.name).toBe("review");
    expect(filterCommands(all, "zzz")).toEqual([]);
    expect(filterCommands(all, "")).toBe(all);
  });

  it("completes a pick to the command and a space, and parses what is sent", () => {
    expect(completeCommand(cmd("review", "builtin"))).toBe("/review ");
    expect(parseCommand("/review  src/a.ts now ")).toEqual({ name: "review", args: "src/a.ts now" });
    expect(parseCommand("/gh:review-pr")).toEqual({ name: "gh:review-pr", args: "" });
    expect(parseCommand("not /a command")).toBeNull();
    expect(parseCommand("/")).toBeNull();
  });
});
