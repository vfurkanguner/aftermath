// A bot's GitHub in e2e: `gh` as the app calls it, and the issues that were open before it started.
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface State {
  readonly auth: boolean;
  readonly issues: ReadonlyArray<readonly [number, string]>;
}
/** `gh` as the app calls it: signed out until `auth`, and every change written down. */
export const standInGh = (dirs: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  dirs.push(dir);
  const [bin, data, log] = [join(dir, "gh"), join(dir, "state.json"), join(dir, "changes.log")];
  const set = (s: State) => writeFileSync(data, JSON.stringify(s));
  appendFileSync(log, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const args = argv.join(" ");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, "utf8"));
if (!s.auth) { process.stderr.write("To get started with GitHub CLI, please run:  gh auth login"); process.exit(4); }
const url = (n) => "https://github.com/acme/atlas-web/issues/" + n;
if (args.startsWith("repo view")) process.stdout.write("acme/atlas-web\\n");
else if (args.includes("/labels")) process.stdout.write("bug\\nidea\\n");
else if (args.startsWith("api user")) process.stdout.write("ada\\n");
else if (args.includes("/issues?")) process.stdout.write(JSON.stringify(s.issues.map(([number, title]) => ({ number, title, url: url(number), body: "It happens every time.", login: "lena-k", role: "NONE", at: new Date().toISOString() }))));
else if (args.startsWith("issue list")) process.stdout.write(JSON.stringify(s.issues.map(([number, title]) => ({ number, title, body: "It happens every time." }))));
else if (args.startsWith("issue view")) { const i = s.issues.find(([n]) => n === Number(argv[2])); process.stdout.write(JSON.stringify({ number: i[0], title: i[1], body: "", state: "OPEN", author: { login: "lena-k" }, labels: [], comments: [] })); }
else if (/^issue (edit|close|comment)/.test(args)) fs.appendFileSync(${JSON.stringify(log)}, args + "\\n");
else process.stdout.write("[]");
`,
  );
  chmodSync(bin, 0o755);
  return { bin, set, changes: () => readFileSync(log, "utf8").trim() };
};
export const OLD: State["issues"] = [
  [484, "Cart crashes when empty"],
  [483, "Dark mode on the receipt"],
  [482, "Crash on an empty cart"],
];
