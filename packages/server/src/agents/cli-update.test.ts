import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCliStatus, AgentId, AgentInfo } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { cliVersion, findCli, leftoverUpdate, runCliUpdate } from "./cli-update-boot.js";
import { CHECK_EVERY_MS, type CliUpdaterDeps, lastLine, makeCliUpdater, OFFLINE_RETRY_MS } from "./cli-update.js";

const setup = (over: Partial<CliUpdaterDeps> = {}) => {
  const s = {
    now: 1_000,
    enabled: true,
    busy: new Set<AgentId>(),
    versions: { codex: "0.150.0", agy: "1.6.1" } as Record<string, string>,
    latest: { codex: "0.180.0", agy: "1.6.1" } as Record<string, string>,
    models: ["old"],
    runs: [] as string[],
    replaced: [] as AgentId[],
    read: [] as AgentId[],
    published: [] as AgentCliStatus[],
  };
  const updater = makeCliUpdater({
    enabled: () => s.enabled,
    find: (command) => (command in s.versions ? command : null),
    env: {},
    version: async (path) => s.versions[path] ?? null,
    update: async (_agent, path, args) => {
      s.runs.push([path, ...args].join(" "));
      s.versions[path] = s.latest[path]!;
      return { ok: true, output: "" };
    },
    online: async () => true,
    busy: (agent) => s.busy.has(agent),
    replaced: (agent) => void s.replaced.push(agent),
    refreshModels: async (agent) => {
      s.read.push(agent);
      if (agent === "codex" && s.versions["codex"] === "0.180.0") s.models = ["new", "old"];
    },
    agents: () => [{ id: "codex", label: "Codex", scripted: false, models: s.models.map((id) => ({ id, label: id })) }] satisfies AgentInfo[],
    publish: (status) => void s.published.push(status),
    now: () => s.now,
    log: () => {},
    ...over,
  });
  return { s, updater, last: () => s.published.at(-1)! };
};

test("an old CLI is updated by its own command, its models read again and the apps told", async () => {
  const { s, updater, last } = setup();
  await updater.tick();
  expect(s.runs).toEqual(["codex update", "agy update"]);
  // Only the one that changed starts fresh children.
  expect(s.replaced).toEqual(["codex"]);
  expect(s.read).toEqual(["claude", "codex"]);
  expect(last()).toEqual({
    clis: [
      { agent: "codex", label: "Codex", state: "current", version: "0.180.0" },
      { agent: "antigravity", label: "Antigravity", state: "current", version: "1.6.1" },
    ],
    modelsRevision: 1,
  });
});

test("once a day, not every tick", async () => {
  const { s, updater } = setup();
  await updater.tick();
  await updater.tick();
  expect(s.runs).toHaveLength(2);
  s.now += CHECK_EVERY_MS;
  await updater.tick();
  expect(s.runs).toHaveLength(4);
});

test("a CLI in use is left alone until its turn ends", async () => {
  const { s, updater } = setup();
  s.busy.add("codex");
  await updater.tick();
  expect(s.runs).toEqual(["agy update"]);
  s.busy.clear();
  await updater.tick();
  expect(s.runs).toEqual(["agy update", "codex update"]);
});

test("a turn that starts during an update waits for it", async () => {
  let finish: (r: { ok: boolean; output: string }) => void = () => {};
  const { updater, last } = setup({
    update: (_agent, path) => (path === "codex" ? new Promise((resolve) => (finish = resolve)) : Promise.resolve({ ok: true, output: "" })),
  });
  const pass = updater.tick();
  await new Promise((r) => setTimeout(r, 5));
  expect(last().clis[0]).toMatchObject({ agent: "codex", state: "updating" });
  let started = false;
  const turn = updater.gate("codex").then(() => (started = true));
  await updater.gate("antigravity"); // another agent's turn does not wait
  await new Promise((r) => setTimeout(r, 5));
  expect(started).toBe(false);
  finish({ ok: true, output: "" });
  await turn;
  expect(started).toBe(true);
  await pass;
});

test("switched off, nothing is updated; on again, at once", async () => {
  const { s, updater, last } = setup();
  s.enabled = false;
  await updater.tick();
  expect(s.runs).toEqual([]);
  expect(last().clis).toEqual([]);
  s.enabled = true;
  await updater.tick();
  expect(s.runs).toHaveLength(2);
});

test("a failed update says why; without a connection it is quietly tried again", async () => {
  let online = true;
  const { s, updater, last } = setup({ update: async (_agent, path) => (s.runs.push(path), { ok: false, output: "npm\nEACCES: permission denied\n" }), online: async () => online });
  await updater.tick();
  expect(last().clis[0]).toEqual({ agent: "codex", label: "Codex", state: "failed", version: "0.150.0", message: "EACCES: permission denied" });
  online = false;
  s.now += CHECK_EVERY_MS;
  await updater.tick();
  expect(last().clis).toEqual([]);
  s.runs.length = 0;
  s.now += OFFLINE_RETRY_MS;
  await updater.tick();
  expect(s.runs).toEqual(["codex", "agy"]);
});

test("the owner's own opt-out of a CLI's updates holds", async () => {
  const { s, updater } = setup({ env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
  await updater.tick();
  expect(s.runs).toEqual(["codex update"]);
});

test("a real CLI: found on the PATH, its version read, its update run and its output kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-cli-"));
  const cli = join(dir, "codex");
  writeFileSync(cli, '#!/bin/sh\nif [ "$1" = --version ]; then echo "codex-cli 0.150.0"; else echo "updating"; echo "no network" >&2; exit 3; fi\n');
  chmodSync(cli, 0o755);
  expect(findCli("codex", ["/nonexistent", dir])).toBe(cli);
  expect(await cliVersion(cli)).toBe("0.150.0");
  const result = await runCliUpdate(cli, ["update"], join(dir, "out.log"));
  expect(result.ok).toBe(false);
  expect(lastLine(result.output)).toBe("no network");
});

test("a hung update is ended", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-cli-"));
  const cli = join(dir, "codex");
  writeFileSync(cli, "#!/bin/sh\nsleep 30\n");
  chmodSync(cli, 0o755);
  expect((await runCliUpdate(cli, [], join(dir, "out.log"), { timeoutMs: 100 })).ok).toBe(false);
});

test("a CLI that lives inside an app is that app's to update", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-cli-"));
  const inside = join(dir, "ChatGPT.app/Contents/Resources");
  mkdirSync(inside, { recursive: true });
  writeFileSync(join(inside, "codex"), "#!/bin/sh\n");
  chmodSync(join(inside, "codex"), 0o755);
  symlinkSync(join(inside, "codex"), join(dir, "codex"));
  expect(findCli("codex", [dir])).toBeNull();
});

test("an update the app's last run left going holds that agent's turns and its next update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-cli-"));
  const file = join(dir, "running.json");
  const child = spawn("/bin/sleep", ["30"]);
  writeFileSync(file, JSON.stringify({ agent: "codex", pid: child.pid, at: Date.now() }));
  // Too old to be that update: the pid is another program's.
  expect(leftoverUpdate(file, Date.now() + CHECK_EVERY_MS)).toBeNull();
  const { s, updater } = setup({ leftover: leftoverUpdate(file) });
  await updater.tick();
  expect(s.runs).toEqual(["agy update"]);
  let open = false;
  const turn = updater.gate("codex").then(() => (open = true));
  await new Promise((r) => setTimeout(r, 20));
  expect(open).toBe(false);
  child.kill();
  await turn;
  await updater.tick();
  expect(s.runs).toEqual(["agy update", "codex update"]);
  expect(leftoverUpdate(join(dir, "none.json"))).toBeNull();
});

test("a closing server starts nothing more", async () => {
  const { s, updater } = setup();
  updater.stop();
  await updater.tick();
  expect([s.runs, s.read]).toEqual([[], []]);
});
