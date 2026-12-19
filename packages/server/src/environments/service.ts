import { spawn } from "node:child_process";
import {
  ENV_VALUE_MAX_CHARS,
  EnvironmentFailed,
  type EnvironmentSecretInfo,
  type LastSetup,
  type ProjectEnvironment,
  SETUP_OUTPUT_TAIL_BYTES,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import * as Projects from "../db/projects.js";
import { shellEnv } from "../terminal/env.js";
import { BYOK_ENV_NAME, changeProblem, type EnvironmentChange, looksSecret, maskSecrets, type ProjectRunEnv, runtimeEnv, tailBytes } from "./environment.js";

/*
 * Project environments (cloud spec 2026-12-11, UX decision 2), per project on this machine:
 *
 * - Secrets are sealed with the data key (`auth/sealed.ts`) before they are written, opened only
 *   to build a run's env, and never returned (`GetEnvironment` lists names and times), logged or
 *   sent anywhere else (the auth Worker included: nothing here talks to it).
 * - Runtimes are stored and handed to the setup script as `AFTERMATH_RUNTIME_<TOOL>` (Aftermath's
 *   own repo uses neither mise nor asdf, so nothing writes a `.tool-versions`; a script that wants
 *   one runs `mise use node@$AFTERMATH_RUNTIME_NODE` itself). They never reach an agent:
 *   `AFTERMATH_*` is stripped from the Claude child.
 * - `turnEnv` is what an agent turn in the project gets on top of its own env (`TurnContext.projectEnv`):
 *   its vars only (AFT-610). A secret in an agent's env is one `printenv` from its transcript, and
 *   a key read into a transcript cannot be taken back. The one exception is the owner's BYOK key
 *   (`ANTHROPIC_API_KEY`), the CLI's own credential, which the adapter scrubs from its tools.
 * - `runEnv` is what the harness's own runs get (the Test stage's suite, the merge checks): vars
 *   and secrets. The agent never starts those commands with its own env.
 * - `migrateSecretVars` (boot, AFT-610): a var stored before that split that looks like a secret
 *   (`looksSecret`: its name, or a URL with a password) is sealed and moved to the secrets.
 * - The setup script runs with `/bin/sh -c` in the project's directory, with the owner's env (as a
 *   project terminal, minus `AFTERMATH_*`) plus the runtimes, vars and secrets; unsandboxed, like
 *   the owner's own terminal. Its result keeps the output's tail with secret values masked.
 */

const log = (line: string) => Effect.sync(() => console.error(`[environments] ${line}`));

/** A setup run's longest time before it is killed. */

/** AFT-610: the settings row that marks the boot migration of secret-looking vars done (it runs once). */
export const SECRET_VARS_MIGRATED_KEY = "environments.secretVarsMigrated";

/** A grantee's turn never gets the BYOK key, even from a row stored before vars refused it. */
const withoutKey = (vars: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(vars).filter(([name]) => name !== BYOK_ENV_NAME));
export const SETUP_TIMEOUT_MS = 30 * 60_000;
/** Raw output kept while running: the stored tail plus room to mask a secret cut at the edge. */
const RAW_TAIL_BYTES = SETUP_OUTPUT_TAIL_BYTES + 4 * ENV_VALUE_MAX_CHARS;

export interface SetupRequest {
  readonly cwd: string;
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}
export interface SetupOutcome {
  /** `null`: it did not exit by itself (killed, timed out, did not start). */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** The output's tail (stdout and stderr interleaved), at least `SETUP_OUTPUT_TAIL_BYTES`. */
  readonly output: string;
}
export type SetupRunner = (req: SetupRequest) => Promise<SetupOutcome>;

/** The real runner: `/bin/sh -c <script>` in its own process group (a timeout kills the group). */
export const shellSetupRunner: SetupRunner = (req) =>
  new Promise((resolve) => {
    let tail = Buffer.alloc(0);
    const keep = (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > RAW_TAIL_BYTES) tail = tail.subarray(tail.length - RAW_TAIL_BYTES);
    };
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("/bin/sh", ["-c", req.script], { cwd: req.cwd, env: { ...req.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      resolve({ exitCode: null, timedOut: false, output: `setup did not start: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, req.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut, output: `${tail.toString("utf8")}\nsetup did not start: ${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? null : code, timedOut, output: tail.toString("utf8") });
    });
  });

export interface EnvironmentsConfig {
  readonly sql: SqlClient.SqlClient;
  /** The data key's sealer; none: secrets cannot be set, and stored ones are not opened. */
  readonly sealer: Sealer | undefined;
  readonly runner?: SetupRunner;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** The env the setup script starts from (default: the server's, as a project terminal gets it). */
  readonly baseEnv?: () => Record<string, string>;
}

export interface EnvironmentsService {
  readonly get: (projectId: string) => Effect.Effect<ProjectEnvironment, EnvironmentFailed>;
  readonly set: (projectId: string, change: EnvironmentChange) => Effect.Effect<ProjectEnvironment, EnvironmentFailed>;
  readonly runSetup: (projectId: string) => Effect.Effect<ProjectEnvironment, EnvironmentFailed>;
  /**
   * The env an agent turn in the project gets: its vars, never its secrets (AFT-610), except the
   * BYOK key when `byok` is true (the owner's own turns; never a remote grantee's).
   * Never fails: an unreadable row or a secret that does not open gives less, never an error.
   */
  readonly turnEnv: (projectId: string, opts: { readonly byok: boolean }) => Effect.Effect<Readonly<Record<string, string>>>;
  /**
   * The env the harness's own runs in the project get (the Test stage's suite, the merge checks):
   * its vars and secrets, the BYOK key left out (no test needs the owner's model key), and the
   * secret values the run's output is masked of before a card or an agent sees it. Never fails.
   */
  readonly runEnv: (projectId: string) => Effect.Effect<ProjectRunEnv>;
  /**
   * AFT-610, at boot, once per data dir (`SECRET_VARS_MIGRATED_KEY`): every project's vars stored
   * before the split that look like secrets (`looksSecret`) sealed and moved to its secrets. A var
   * the owner saves afterwards stays a var. Without a data key nothing moves and it is not marked
   * done (tried again once there is one). Returns how many moved. Never fails.
   */
  readonly migrateSecretVars: Effect.Effect<number>;
}

interface StoredSecret {
  readonly sealed: string;
  readonly updatedAt: number;
}
interface Stored {
  readonly setupScript: string;
  readonly runtimes: Record<string, string>;
  readonly vars: Record<string, string>;
  readonly secrets: Record<string, StoredSecret>;
  readonly lastSetup: LastSetup | null;
  readonly updatedAt: number | null;
}
const EMPTY: Stored = { setupScript: "", runtimes: {}, vars: {}, secrets: {}, lastSetup: null, updatedAt: null };

interface Row {
  readonly setupScript: string;
  readonly runtimesJson: string;
  readonly varsJson: string;
  readonly secretsJson: string;
  readonly lastSetupJson: string | null;
  readonly updatedAt: number;
}

const failed = (reason: EnvironmentFailed["reason"], detail?: string) =>
  new EnvironmentFailed(detail === undefined ? { reason } : { reason, detail });

export const makeEnvironmentsService = (config: EnvironmentsConfig): EnvironmentsService => {
  const now = config.now ?? Date.now;
  const runner = config.runner ?? shellSetupRunner;
  const baseEnv = config.baseEnv ?? (() => shellEnv(process.env));
  const running = new Set<string>();
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, config.sql);
  /** A database error or defect: the typed `db` failure (the log names the call only). */
  const db =
    (call: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, EnvironmentFailed> =>
      effect.pipe(
        Effect.catchDefect((defect) => Effect.fail(defect)),
        Effect.catch((error) =>
          error instanceof EnvironmentFailed ? Effect.fail(error) : log(`${call} failed (db)`).pipe(Effect.andThen(Effect.fail(failed("db")))),
        ),
      );

  const projectPath = (projectId: string) =>
    withSql(Projects.get(projectId)).pipe(
      Effect.flatMap((p) => (Option.isSome(p) ? Effect.succeed(p.value.path) : Effect.fail(failed("not-found")))),
    );

  const read = (projectId: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<Row>`SELECT setup_script AS "setupScript", runtimes_json AS "runtimesJson", vars_json AS "varsJson",
          secrets_sealed_json AS "secretsJson", last_setup_json AS "lastSetupJson", updated_at AS "updatedAt"
          FROM project_environments WHERE project_id = ${projectId}`;
        const row = rows[0];
        if (row === undefined) return EMPTY;
        return {
          setupScript: row.setupScript,
          runtimes: JSON.parse(row.runtimesJson) as Record<string, string>,
          vars: JSON.parse(row.varsJson) as Record<string, string>,
          secrets: JSON.parse(row.secretsJson) as Record<string, StoredSecret>,
          lastSetup: row.lastSetupJson === null ? null : (JSON.parse(row.lastSetupJson) as LastSetup),
          updatedAt: Number(row.updatedAt),
        } satisfies Stored;
      }),
    );

  const write = (projectId: string, s: Stored, updatedAt: number) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runtimes = JSON.stringify(s.runtimes);
        const vars = JSON.stringify(s.vars);
        const secrets = JSON.stringify(s.secrets);
        const last = s.lastSetup === null ? null : JSON.stringify(s.lastSetup);
        yield* sql`INSERT INTO project_environments (project_id, setup_script, runtimes_json, vars_json, secrets_sealed_json, last_setup_json, updated_at)
          VALUES (${projectId}, ${s.setupScript}, ${runtimes}, ${vars}, ${secrets}, ${last}, ${updatedAt})
          ON CONFLICT(project_id) DO UPDATE SET setup_script = excluded.setup_script, runtimes_json = excluded.runtimes_json,
            vars_json = excluded.vars_json, secrets_sealed_json = excluded.secrets_sealed_json,
            last_setup_json = excluded.last_setup_json, updated_at = excluded.updated_at`;
      }),
    );

  const view = (projectId: string, s: Stored): ProjectEnvironment => ({
    projectId,
    setupScript: s.setupScript,
    runtimes: { ...s.runtimes },
    vars: { ...s.vars },
    secrets: Object.entries(s.secrets)
      .map(([name, secret]): EnvironmentSecretInfo => ({ name, updatedAt: secret.updatedAt }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    lastSetup: s.lastSetup,
    setupRunning: running.has(projectId),
    updatedAt: s.updatedAt,
  });

  /** The secrets' plaintext, by name; one that does not open is left out (and counted in the log). */
  const openSecrets = (s: Stored): Effect.Effect<Record<string, string>> =>
    Effect.gen(function* () {
      const out: Record<string, string> = {};
      const names = Object.keys(s.secrets);
      if (names.length === 0) return out;
      const sealer = config.sealer;
      if (sealer === undefined) {
        yield* log(`${names.length} secret(s) not opened: no data key`);
        return out;
      }
      let unopened = 0;
      for (const name of names) {
        try {
          out[name] = Buffer.from(sealer.open(s.secrets[name]?.sealed ?? "")).toString("utf8");
        } catch {
          unopened += 1;
        }
      }
      if (unopened > 0) yield* log(`${unopened} secret(s) do not open with this data key; set them again`);
      return out;
    });

  const get: EnvironmentsService["get"] = (projectId) =>
    Effect.gen(function* () {
      yield* projectPath(projectId);
      return view(projectId, yield* read(projectId));
    }).pipe(db("GetEnvironment"));

  const set: EnvironmentsService["set"] = (projectId, change) =>
    Effect.gen(function* () {
      yield* projectPath(projectId);
      const stored = yield* read(projectId);
      const vars = change.vars === undefined ? stored.vars : { ...change.vars };
      const secretPatch = change.secrets ?? {};
      const secretNames = new Set(Object.keys(stored.secrets));
      for (const [name, value] of Object.entries(secretPatch)) {
        if (value === null) secretNames.delete(name);
        else secretNames.add(name);
      }
      const problem = changeProblem(change, { vars, secretNames: [...secretNames] });
      if (problem !== null) return yield* failed("invalid", problem.detail);
      const setting = Object.entries(secretPatch).filter((entry): entry is [string, string] => entry[1] !== null);
      const sealer = config.sealer;
      if (setting.length > 0 && sealer === undefined) return yield* failed("unavailable");
      const at = now();
      const secrets: Record<string, StoredSecret> = { ...stored.secrets };
      for (const [name, value] of Object.entries(secretPatch)) {
        if (value === null) delete secrets[name];
        else if (sealer !== undefined) secrets[name] = { sealed: sealer.seal(new Uint8Array(Buffer.from(value, "utf8"))), updatedAt: at };
      }
      const next: Stored = {
        setupScript: change.setupScript ?? stored.setupScript,
        runtimes: change.runtimes === undefined ? stored.runtimes : { ...change.runtimes },
        vars,
        secrets,
        lastSetup: stored.lastSetup,
        updatedAt: at,
      };
      yield* write(projectId, next, at);
      return view(projectId, next);
    }).pipe(db("SetEnvironment"));

  const runSetup: EnvironmentsService["runSetup"] = (projectId) =>
    Effect.gen(function* () {
      const cwd = yield* projectPath(projectId);
      if (running.has(projectId)) return yield* failed("running");
      const stored = yield* read(projectId);
      if (stored.setupScript.trim() === "") return yield* failed("invalid", "setupScript");
      running.add(projectId);
      return yield* Effect.gen(function* () {
        const secrets = yield* openSecrets(stored);
        const env = { ...baseEnv(), ...runtimeEnv(stored.runtimes), ...stored.vars, ...secrets };
        const started = now();
        yield* log("setup started");
        const outcome = yield* Effect.promise(() => runner({ cwd, script: stored.setupScript, env, timeoutMs: config.timeoutMs ?? SETUP_TIMEOUT_MS }));
        const finishedAt = now();
        const lastSetup: LastSetup = {
          exitCode: outcome.exitCode,
          finishedAt,
          durationMs: Math.max(0, finishedAt - started),
          timedOut: outcome.timedOut,
          outputTail: tailBytes(maskSecrets(outcome.output, Object.values(secrets)), SETUP_OUTPUT_TAIL_BYTES),
        };
        yield* log(`setup finished: ${outcome.timedOut ? "timed out" : `exit ${outcome.exitCode ?? "none"}`}`);
        // Re-read: a SetEnvironment while it ran keeps its change; only the result is written.
        const latest = yield* read(projectId);
        const next: Stored = { ...latest, lastSetup };
        yield* write(projectId, next, latest.updatedAt ?? finishedAt);
        running.delete(projectId);
        return view(projectId, next);
      }).pipe(Effect.ensuring(Effect.sync(() => running.delete(projectId))));
    }).pipe(db("RunSetup"));

  const turnEnv: EnvironmentsService["turnEnv"] = (projectId, opts) =>
    read(projectId).pipe(
      Effect.flatMap((s) =>
        opts.byok && Object.hasOwn(s.secrets, BYOK_ENV_NAME)
          ? openSecrets({ ...s, secrets: { [BYOK_ENV_NAME]: s.secrets[BYOK_ENV_NAME] as StoredSecret } }).pipe(
              Effect.map((key) => ({ ...withoutKey(s.vars), ...key })),
            )
          : Effect.succeed(withoutKey(s.vars)),
      ),
      Effect.catchCause(() => log("a project environment did not read; the turn runs without it").pipe(Effect.as({}))),
    );

  const runEnv: EnvironmentsService["runEnv"] = (projectId) =>
    read(projectId).pipe(
      Effect.flatMap((s) =>
        openSecrets(s).pipe(
          Effect.map((secrets): ProjectRunEnv => {
            const opened = withoutKey(secrets);
            return { env: withoutKey({ ...s.vars, ...opened }), secretValues: Object.values(opened) };
          }),
        ),
      ),
      Effect.catchCause(() =>
        log("a project environment did not read; the run goes without it").pipe(Effect.as<ProjectRunEnv>({ env: {}, secretValues: [] })),
      ),
    );

  const migrateSecretVars: EnvironmentsService["migrateSecretVars"] = withSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const done = yield* sql<{ readonly value: string }>`SELECT value FROM settings WHERE key = ${SECRET_VARS_MIGRATED_KEY}`;
      if (done.length > 0) return 0;
      const rows = yield* sql<{ readonly projectId: string }>`SELECT project_id AS "projectId" FROM project_environments`;
      let moved = 0;
      let deferred = false;
      for (const { projectId } of rows) {
        const stored = yield* read(projectId);
        const secretLike = Object.entries(stored.vars).filter(([name, value]) => looksSecret(name, value) || name === BYOK_ENV_NAME);
        if (secretLike.length === 0) continue;
        const sealer = config.sealer;
        if (sealer === undefined) {
          yield* log(`${secretLike.length} secret-looking var(s) not moved to secrets: no data key`);
          deferred = true;
          continue;
        }
        const vars = { ...stored.vars };
        const secrets: Record<string, StoredSecret> = { ...stored.secrets };
        const at = now();
        for (const [name, value] of secretLike) {
          delete vars[name];
          // A secret of the same name already set wins (a name is never both: `changeProblem`).
          if (!Object.hasOwn(secrets, name)) secrets[name] = { sealed: sealer.seal(new Uint8Array(Buffer.from(value, "utf8"))), updatedAt: at };
        }
        yield* write(projectId, { ...stored, vars, secrets }, stored.updatedAt ?? at);
        moved += secretLike.length;
      }
      if (moved > 0) yield* log(`${moved} secret-looking var(s) moved to secrets`);
      // Once: a var the owner saves from now on (a secret-looking name kept on purpose) stays a var.
      if (!deferred) {
        yield* sql`INSERT INTO settings (key, value) VALUES (${SECRET_VARS_MIGRATED_KEY}, ${String(now())})
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
      }
      return moved;
    }),
  ).pipe(Effect.catchCause(() => log("the secret-var migration did not run").pipe(Effect.as(0))));

  return { get, set, runSetup, turnEnv, runEnv, migrateSecretVars };
};
