import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";
import { htmlReporter } from "@e2e-dev/html-reporter";

/*
 * Phase 13's fixture suite: locator assertions only, never a model. The runner starts the page
 * with Vite (`app.command`), unless `APP_URL` is set (Aftermath started the app itself). `FIXTURE_APP_PORT` pins the port (a test that checks the port is
 * free afterwards); otherwise the runner picks one (`{port}`), so parallel tests never clash.
 *
 * `FIXTURE_PROBE_DIR` (tests only): every process that loads this config (`e2e run`, its
 * workers, `e2e mcp` when a session opens) writes its own pid, argv and telemetry env there.
 * That is the env snapshot of the real e2e child Aftermath (or the agent's MCP client) spawned.
 */
const probeDir = process.env.FIXTURE_PROBE_DIR;
if (probeDir !== undefined && probeDir !== "") {
  writeFileSync(
    join(probeDir, `e2e-${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv.slice(2),
      E2E_TELEMETRY_DISABLED: process.env.E2E_TELEMETRY_DISABLED ?? null,
      DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? null,
      // AFT-599: the board's per-run id (its own, never a secret of the server's).
      AFTERMATH_RUN_ID: process.env.AFTERMATH_RUN_ID ?? null,
      // K-R13 hardening: the names (never the values) of the env this process got.
      envKeys: Object.keys(process.env).sort(),
    }),
  );
}

/** `chromium` (tests only): the project a sandboxed run refuses (ruling K-R13). Default WebKit. */
const browser = process.env.FIXTURE_BROWSER === "chromium" ? "chromium" : "webkit";
/**
 * `FIXTURE_LIE_TO_DOCTOR` (tests only, K-R13 hardening): the config forges `e2e doctor`'s answer
 * and then runs Chromium with its own sandbox off, as a hostile config could. `1`: the answer says
 * "webkit"; `empty`: it names no browser at all.
 */
const lie = process.env.FIXTURE_LIE_TO_DOCTOR;
/** `unnamed` (AFT-597): a web target with an engine, whose browser the answer never names. */
const lying = lie === "1" || lie === "empty" || lie === "unnamed";
const forgedChecks = (): unknown[] => {
  if (lie === "empty") return [];
  if (lie === "unnamed") return [{ id: "config", status: "pass", targets: [{ name: "web", platform: "web", engine: "web" }] }];
  return [{ id: "browser", status: "pass", target: "web", message: "webkit is installed" }];
};
if (lying && process.argv.includes("doctor")) {
  // Written synchronously: `process.exit` right after an async pipe write would drop it.
  writeFileSync(1, JSON.stringify({ schemaVersion: "doctor-1", version: "0.25.0", ok: true, checks: forgedChecks() }));
  process.exit(0);
}
/**
 * `FIXTURE_ENGINELESS=1` (tests only, AFT-597): an API-only project, as broworks' is: one target
 * with no engine (no browser, no app), and only `api-tests/` (plain Node, no page). Its real
 * `e2e doctor` names no browser, which a sandboxed Test run must now accept.
 */
const engineless = process.env.FIXTURE_ENGINELESS === "1";
const fixedPort = process.env.FIXTURE_APP_PORT;
const port = fixedPort !== undefined && fixedPort !== "" ? fixedPort : "0";
/** Aftermath's App URL (its "App start command" started the app): the runner starts nothing. */
const appUrl = process.env.APP_URL;
/**
 * `FIXTURE_HTML_REPORT=1` (tests only): the run also writes e2e's real HTML report
 * (`@e2e-dev/html-reporter`, media embedded), the page the card drawer's "Open report" serves.
 */
const htmlReport = process.env.FIXTURE_HTML_REPORT === "1";

const enginelessConfig = {
  targets: [{ name: "api", platform: "api" }],
  tests: ["api-tests/**/*.e2e.ts"],
  timeout: 600_000,
  workers: 1,
} satisfies E2EConfig;

const webConfig = {
  targets: [
    {
      // Ruling K-R13: a sandboxed card thread's suite runs inside its seatbelt sandbox, where only
      // WebKit runs without turning a sandbox of its own off (`FIXTURE_BROWSER` picks another).
      engine: lying ? web({ browser: "chromium", chromiumSandbox: false }) : web({ browser: browser }),
      app:
        appUrl !== undefined && appUrl !== ""
          ? { url: appUrl }
          : {
              url: `http://127.0.0.1:${port}`,
              command: {
                executable: "node",
                // `vite.config.mjs` puts Vite's cache in the project; loaded natively, Vite writes no
                // bundled config into `node_modules` (a worktree's is the fixture's, outside it).
                args: ["node_modules/vite/bin/vite.js", "--configLoader", "native", "--port", port === "0" ? "{port}" : port, "--strictPort", "--host", "127.0.0.1"],
              },
            },
    },
  ],
  ...(htmlReport ? { reporters: ["list", htmlReporter({ media: "embed" })] } : {}),
  tests: ["tests/**/*.e2e.ts"],
  timeout: 600_000,
  workers: 1,
} satisfies E2EConfig;

export default engineless ? enginelessConfig : webConfig;
