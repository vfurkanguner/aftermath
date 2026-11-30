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
    }),
  );
}

const fixedPort = process.env.FIXTURE_APP_PORT;
const port = fixedPort !== undefined && fixedPort !== "" ? fixedPort : "0";
/** Aftermath's App URL (its "App start command" started the app): the runner starts nothing. */
const appUrl = process.env.APP_URL;
/**
 * `FIXTURE_HTML_REPORT=1` (tests only): the run also writes e2e's real HTML report
 * (`@e2e-dev/html-reporter`, media embedded), the page the card drawer's "Open report" serves.
 */
const htmlReport = process.env.FIXTURE_HTML_REPORT === "1";

export default {
  targets: [
    {
      engine: web(),
      app:
        appUrl !== undefined && appUrl !== ""
          ? { url: appUrl }
          : {
              url: `http://127.0.0.1:${port}`,
              command: {
                executable: "node",
                args: ["node_modules/vite/bin/vite.js", "--port", port === "0" ? "{port}" : port, "--strictPort", "--host", "127.0.0.1"],
              },
            },
    },
  ],
  ...(htmlReport ? { reporters: ["list", htmlReporter({ media: "embed" })] } : {}),
  tests: ["tests/**/*.e2e.ts"],
  timeout: 600_000,
  workers: 1,
} satisfies E2EConfig;
