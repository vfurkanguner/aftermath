import { runEntry } from "./boot.js";
import { TOKEN_ENV } from "./config.js";

// Runnable without Electron: the token comes from AFTERMATH_TOKEN and is removed from
// the environment at once, so nothing this process spawns later can inherit it.
// SERVER_READY goes to stdout as one JSON line; the promise resolves when the write
// has been flushed, so an exit may follow.
const token = process.env[TOKEN_ENV];
delete process.env[TOKEN_ENV];

runEntry(
  { token },
  (message) =>
    new Promise<void>((resolve) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
    }),
);
