import { describe, expect, test } from "vite-plus/test";
import {
  environmentErrorCopy,
  environmentPatch,
  envNameHint,
  fieldLabel,
  formatDuration,
  formHint,
  isEmptyPatch,
  lastSetupView,
  newSecretHint,
  recordOf,
  rowsOf,
  runtimeRowHints,
  varRowHints,
} from "./environment";

const stored = { setupScript: "pnpm install", runtimes: { node: "22" }, vars: { FOO: "1", BAR: "two" } };
const formOf = (s: typeof stored) => ({ setupScript: s.setupScript, runtimes: rowsOf(s.runtimes), vars: rowsOf(s.vars) });

describe("environment: rows", () => {
  test("rowsOf sorts by name; recordOf trims names, drops blank rows", () => {
    expect(rowsOf({ b: "2", a: "1" })).toEqual([
      { name: "a", value: "1" },
      { name: "b", value: "2" },
    ]);
    expect(recordOf([{ name: " A ", value: " x " }, { name: "", value: "" }])).toEqual({ A: " x " });
    expect(recordOf([{ name: "node", value: " 22 " }], true)).toEqual({ node: "22" });
  });
});

describe("environment: the SetEnvironment patch", () => {
  test("nothing changed: an empty patch", () => {
    const patch = environmentPatch(stored, formOf(stored));
    expect(patch).toEqual({});
    expect(isEmptyPatch(patch)).toBe(true);
  });

  test("only the changed parts, whole records replaced", () => {
    const form = { ...formOf(stored), vars: [{ name: "FOO", value: "1" }] };
    expect(environmentPatch(stored, form)).toEqual({ vars: { FOO: "1" } });
    expect(environmentPatch(stored, { ...formOf(stored), setupScript: "make" })).toEqual({ setupScript: "make" });
    expect(environmentPatch(stored, { ...formOf(stored), runtimes: [] })).toEqual({ runtimes: {} });
  });

  test("a blank new row is not a change; the order of rows is not either", () => {
    const form = { ...formOf(stored), vars: [...formOf(stored).vars].reverse().concat({ name: "", value: "" }) };
    expect(environmentPatch(stored, form)).toEqual({});
  });

  test("the patch never holds secrets", () => {
    expect("secrets" in environmentPatch(stored, { ...formOf(stored), setupScript: "x" })).toBe(false);
  });
});

describe("environment: hints", () => {
  test("names the server refuses", () => {
    expect(envNameHint("1A", "var")).toMatch(/Letters/);
    expect(envNameHint("PATH", "var")).toMatch(/shell/);
    expect(envNameHint("AFTERMATH_X", "secret")).toMatch(/Aftermath/);
    expect(envNameHint("AWS_SECRET_ACCESS_KEY", "secret")).toMatch(/Credential/);
    expect(envNameHint("ANTHROPIC_BASE_URL", "secret")).toMatch(/Credential/);
    expect(envNameHint("", "var")).toBe("Add a name.");
    expect(envNameHint("DATABASE_URL", "var")).toBeNull();
  });

  test("ANTHROPIC_API_KEY: a secret only (BYOK)", () => {
    expect(envNameHint("ANTHROPIC_API_KEY", "secret")).toBeNull();
    expect(envNameHint("ANTHROPIC_API_KEY", "var")).toMatch(/secret/);
  });

  test("variable rows: duplicates, a secret's name, blank rows", () => {
    const rows = [
      { name: "A", value: "1" },
      { name: "A", value: "2" },
      { name: "TOKEN", value: "x" },
      { name: "", value: "" },
    ];
    expect(varRowHints(rows, ["TOKEN"])).toEqual(["Listed twice.", "Listed twice.", "Already a secret.", null]);
  });

  test("runtime rows", () => {
    expect(runtimeRowHints([{ name: "Node", value: "22" }])[0]).toMatch(/tool name/);
    expect(runtimeRowHints([{ name: "node", value: "22 beta" }])[0]).toMatch(/version/);
    expect(runtimeRowHints([{ name: "python", value: "3.12" }, { name: "", value: "" }])).toEqual([null, null]);
  });

  test("a new secret", () => {
    expect(newSecretHint("TOKEN", "", [])).toBe("Add a value.");
    expect(newSecretHint("FOO", "x", ["FOO"])).toBe("Already a variable.");
    expect(newSecretHint("ANTHROPIC_API_KEY", "sk-ant-x", [])).toBeNull();
  });

  test("formHint: the first problem, or null", () => {
    expect(formHint(formOf(stored), [])).toBeNull();
    expect(formHint({ ...formOf(stored), vars: [{ name: "HOME", value: "/x" }] }, [])).toMatch(/shell/);
  });
});

describe("environment: last setup", () => {
  const base = { exitCode: 0, finishedAt: 1_000, durationMs: 65_000, timedOut: false, outputTail: "done\n" };
  const at = (ms: number) => `t${ms}`;

  test("success, failure, timeout, no exit", () => {
    expect(lastSetupView(base, at)).toEqual({ status: "Succeeded", ok: true, when: "Finished t1000, took 1 min 5 s", output: "done\n" });
    expect(lastSetupView({ ...base, exitCode: 2 }, at)).toMatchObject({ status: "Failed with exit code 2", ok: false });
    expect(lastSetupView({ ...base, exitCode: null, timedOut: true }, at)).toMatchObject({ status: "Timed out", ok: false });
    expect(lastSetupView({ ...base, exitCode: null }, at)).toMatchObject({ status: "Stopped before it finished", ok: false });
  });

  test("durations", () => {
    expect(formatDuration(300)).toBe("under 1 s");
    expect(formatDuration(2_345)).toBe("2.3 s");
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(120_000)).toBe("2 min");
  });
});

describe("environment: errors", () => {
  const err = (reason: string, detail?: string) => ({ _tag: "EnvironmentFailed", reason, ...(detail === undefined ? {} : { detail }) });

  test("a refused field is named", () => {
    expect(environmentErrorCopy(err("invalid", "vars.PATH"))).toBe("Not saved: the variable PATH is not allowed.");
    expect(environmentErrorCopy(err("invalid", "secrets.AWS_KEY"))).toBe("Not saved: the secret AWS_KEY is not allowed.");
    expect(environmentErrorCopy(err("invalid", "runtimes.Node"))).toBe("Not saved: the runtime Node is not allowed.");
    expect(environmentErrorCopy(err("invalid", "setupScript"))).toBe("Not saved: the setup script is not allowed.");
    expect(fieldLabel("vars")).toBe("the variables (too many)");
  });

  test("run: an empty script, already running; other reasons", () => {
    expect(environmentErrorCopy(err("invalid", "setupScript"), "run")).toMatch(/Add a setup script/);
    expect(environmentErrorCopy(err("running"), "run")).toBe("Setup is already running.");
    expect(environmentErrorCopy(err("unavailable"))).toMatch(/cannot store secrets/);
  });

  test("not an EnvironmentFailed: null", () => {
    expect(environmentErrorCopy({ _tag: "Disconnected" })).toBeNull();
    expect(environmentErrorCopy(null)).toBeNull();
  });
});
