import { fileURLToPath } from "node:url";
import { runCli } from "./main.js";
import { realSystem } from "./system.js";

/* The `aftermath` command's entry (`dist/cli.js`); the install script's wrapper runs it with Node. */

void runCli(process.argv.slice(2), { sys: realSystem(), selfPath: fileURLToPath(import.meta.url), node: process.execPath, arch: process.arch }).then((code) => {
  process.exitCode = code;
});
