import { runEntry } from "./boot.js";
import { takeControlToken } from "./cloud-host/control-token.js";
import { TOKEN_ENV } from "./config.js";
import { noopShellPort } from "./notify/shell-port.js";

// Runnable without Electron: the token comes from AFTERMATH_TOKEN and is removed from
// the environment at once, so nothing this process spawns later can inherit it.
// SERVER_READY goes to stdout as one JSON line; the promise resolves when the write
// has been flushed, so an exit may follow.
//
// Standalone is a dev/test path only. Removing the variable does not erase the original exec
// environment: on macOS any same-user process (a terminal's shell included, via `ps -E $PPID`)
// can still read it. That is not an escalation, since such a process already runs as the owner;
// the desktop app never uses this path (its token arrives over `parentPort`, never env or argv).
const token = process.env[TOKEN_ENV];
delete process.env[TOKEN_ENV];
// A stand-in cloud host (`e2e/helpers/cloud-box.ts`): its control token and data key, which the
// headless entry reads from its secrets folder.
takeControlToken(process.env);
const dataKey = process.env.AFTERMATH_TEST_DATA_KEY;
delete process.env.AFTERMATH_TEST_DATA_KEY;

// No desktop hands this entry a profile: it is always a dev server, with the data dir from
// `AFTERMATH_DATA_DIR` or the dev default, and the test switches read from env as before. No
// desktop shows notifications either: the shell port is the no-op one (nothing notifies).
runEntry(
  { token, profile: "dev", ...(dataKey === undefined ? {} : { dataKey }) },
  (message) =>
    new Promise<void>((resolve) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
    }),
  noopShellPort,
);
