import type { AgentCliStatus, AgentId, AgentInfo } from "@aftermath/contracts";

/*
 * Keeps the agents' own CLIs, and so their model lists, up to date. A CLI that is out of date
 * hides new models: Codex and Antigravity list only what the installed version knows.
 *
 * Each is updated by its own `update` command, which knows how it was installed (npm, Homebrew,
 * its installer): at start, then once a day, and only while no turn uses it. A turn that starts
 * meanwhile waits for the update (at most `GATE_MAX_MS`). Then the model list is read again and
 * each thread's next turn starts on the new version.
 *
 * An update that fails without a connection is not a failure: it is tried again within the hour.
 */

export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const OFFLINE_RETRY_MS = 60 * 60 * 1000;
/** A turn waits this long for an update in progress, then starts anyway. */
export const GATE_MAX_MS = 60_000;
const MESSAGE_MAX = 300;

export interface UpdatableCli {
  readonly agent: AgentId;
  readonly label: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The env name with which the owner turned the CLI's own updates off: respected. */
  readonly optOutEnv?: string;
}

export const UPDATABLE_CLIS: ReadonlyArray<UpdatableCli> = [
  { agent: "codex", label: "Codex", command: "codex", args: ["update"] },
  { agent: "antigravity", label: "Antigravity", command: "agy", args: ["update"], optOutEnv: "AGY_CLI_DISABLE_AUTO_UPDATE" },
];

/** The agents whose list can be read without a turn. */
const LISTED_AGENTS: ReadonlyArray<AgentId> = ["claude", "codex"];

export interface CliUpdaterDeps {
  readonly enabled: () => boolean;
  /** The installed CLI to update, or null (not installed, or an app keeps it up to date itself). */
  readonly find: (command: string) => string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly version: (path: string) => Promise<string | null>;
  /** Runs the updater to its end; `output` is what it printed. */
  readonly update: (agent: AgentId, path: string, args: ReadonlyArray<string>) => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly online: () => Promise<boolean>;
  readonly busy: (agent: AgentId) => boolean;
  /** The CLI on disk changed. */
  readonly replaced: (agent: AgentId) => void;
  readonly refreshModels: (agent: AgentId) => Promise<void>;
  readonly agents: () => ReadonlyArray<AgentInfo>;
  readonly publish: (status: AgentCliStatus) => void;
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** An update the previous run of the app left going (it outlives a quit): waited for like our own. */
  readonly leftover?: { readonly agent: AgentId; readonly done: Promise<void> } | null;
}

export interface CliUpdater {
  /** One pass: whatever is due and idle. Never rejects; a pass already running is left to finish. */
  readonly tick: () => Promise<void>;
  /** Resolves once no update of `agent` is in progress (or after `GATE_MAX_MS`). */
  readonly gate: (agent: AgentId) => Promise<void>;
  /** The server is closing: the pass going on starts nothing more. */
  readonly stop: () => void;
}

/** What the updater said last, without colours: the reason of a failure. */
export const lastLine = (output: string): string => {
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim());
  return (lines.filter((l) => l !== "").at(-1) ?? "").slice(0, MESSAGE_MAX);
};

const modelsKey = (agents: ReadonlyArray<AgentInfo>): string => JSON.stringify(agents.map((a) => [a.id, a.models]));

export const makeCliUpdater = (deps: CliUpdaterDeps): CliUpdater => {
  type Cli = AgentCliStatus["clis"][number];
  const states = new Map<AgentId, Cli>();
  const updateDue = new Map<AgentId, number>();
  const listDue = new Map<AgentId, number>();
  const updating = new Map<AgentId, Promise<void>>();
  let seenModels = modelsKey(deps.agents());
  let revision = 0;
  let running = false;
  let stopped = false;
  if (deps.leftover) {
    const { agent, done } = deps.leftover;
    updating.set(agent, done.finally(() => updating.delete(agent)));
  }

  const publish = (): void => {
    const key = modelsKey(deps.agents());
    if (key !== seenModels) {
      seenModels = key;
      revision++;
    }
    deps.publish({ clis: [...states.values()], modelsRevision: revision });
  };
  const nameOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, MESSAGE_MAX);

  const runUpdate = async (cli: UpdatableCli, path: string): Promise<void> => {
    const { agent, label } = cli;
    const before = await deps.version(path);
    if (stopped) return;
    states.set(agent, { agent, label, state: "updating", ...(before === null ? {} : { version: before }) });
    publish();
    const result = await deps.update(agent, path, cli.args).catch((error: unknown) => ({ ok: false, output: nameOf(error) }));
    // Even a failed update may have replaced files.
    const after = (await deps.version(deps.find(cli.command) ?? path)) ?? before;
    const version = after === null ? {} : { version: after };
    if (after !== before) {
      deps.log(`${label}: ${before ?? "?"} -> ${after ?? "?"}`);
      deps.replaced(agent);
      listDue.set(agent, 0);
    }
    if (result.ok) {
      states.set(agent, { agent, label, state: "current", ...version });
    } else if (await deps.online()) {
      const message = lastLine(result.output);
      deps.log(`${label}: update failed: ${message}`);
      states.set(agent, { agent, label, state: "failed", ...version, ...(message === "" ? {} : { message }) });
    } else {
      states.delete(agent);
      updateDue.set(agent, deps.now() + OFFLINE_RETRY_MS);
    }
  };

  const updateClis = async (): Promise<void> => {
    for (const cli of UPDATABLE_CLIS) {
      const { agent } = cli;
      if (!deps.enabled()) {
        // Turned on again: checked at once.
        updateDue.delete(agent);
        states.delete(agent);
        continue;
      }
      if (deps.now() < (updateDue.get(agent) ?? 0)) continue;
      const optedOut = cli.optOutEnv !== undefined && /^(1|true)$/i.test(deps.env[cli.optOutEnv] ?? "");
      const path = optedOut ? null : deps.find(cli.command);
      if (path === null) {
        states.delete(agent);
        continue;
      }
      if (stopped || updating.has(agent) || deps.busy(agent)) continue;
      updateDue.set(agent, deps.now() + CHECK_EVERY_MS);
      // The gate closes in the same step as the busy check: no turn can slip in between.
      const work = runUpdate(cli, path)
        .catch((error: unknown) => {
          states.delete(agent);
          deps.log(`${cli.label}: ${nameOf(error)}`);
        })
        .finally(() => updating.delete(agent));
      updating.set(agent, work);
      await work;
    }
  };

  const readLists = async (): Promise<void> => {
    for (const agent of LISTED_AGENTS) {
      if (stopped) return;
      if (deps.now() < (listDue.get(agent) ?? 0)) continue;
      const cli = UPDATABLE_CLIS.find((c) => c.agent === agent);
      if (cli !== undefined && deps.find(cli.command) === null) continue;
      listDue.set(agent, deps.now() + CHECK_EVERY_MS);
      await deps.refreshModels(agent).catch((error: unknown) => {
        listDue.set(agent, deps.now() + OFFLINE_RETRY_MS);
        deps.log(`${agent}: model list not read: ${nameOf(error)}`);
      });
    }
  };

  return {
    tick: async () => {
      if (running || stopped) return;
      running = true;
      try {
        await updateClis();
        await readLists();
        publish();
      } catch (error) {
        deps.log(nameOf(error));
      } finally {
        running = false;
      }
    },
    gate: async (agent) => {
      const work = updating.get(agent);
      if (work === undefined) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, GATE_MAX_MS);
        }),
      ]);
      clearTimeout(timer);
    },
    stop: () => {
      stopped = true;
    },
  };
};
