/** Set by helpers/run-id-reporter.ts at each run's start; a worker inherits it. */
export const RUN_ID_ENV = "AFTERMATH_E2E_RUN_ID";

/**
 * This run's id, as the run-id reporter set it. Without it (a config that leaves the reporter
 * out), the runner process's pid: one per `playwright test` process, the same for the runs of one
 * test server.
 */
export function currentRunId(env: NodeJS.ProcessEnv = process.env): string {
  const id = env[RUN_ID_ENV];
  return id !== undefined && id !== "" ? id : `pid-${process.ppid}`;
}
