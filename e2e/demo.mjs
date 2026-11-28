#!/usr/bin/env node
// The owner's eyeball tool (phase 10, Task 5 Step 5; not part of the suite): builds a scratch home
// and data dir under $TMPDIR, seeds the demo workspace (3 projects, ~40 threads over the markdown
// corpora, a 500-turn thread with bookmarks, cards in every column, two accounts, usage history,
// a fake ~/.claude.json), and launches the unpackaged built app VISIBLY on that home with the
// scripted agent. The scratch dir is printed, and deleted when the app quits or on Ctrl-C.
//
//   vp run build && node e2e/demo.mjs
//
// Safety: HOME, every XDG_*, ZDOTDIR and the git config point into the scratch dir; the account CLI
// is phase 9's stand-in (preflight F12), so "Check" or an account terminal never runs the real
// `claude auth login`; the scripted agent spawns no CLI. It refuses to run when the scratch home
// would be (or be inside) the real home.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const MAIN = join(repoRoot, "apps/desktop/dist/main.js");
const FAKE_CLAUDE_AUTH = join(here, "fixtures/bin/fake-claude-auth.sh");
const SERVER_READY_LINE = "[desktop] server ready";
const FIRST_BOOT_TIMEOUT_MS = 60_000;
const SCRATCH_GITCONFIG_TEXT =
  "[user]\n\tname = Aftermath E2E\n\temail = e2e@aftermath.invalid\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n";

// The helpers are TypeScript with extensionless relative imports: Node strips the types; this
// hook only adds the `.ts` a relative specifier lacks.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});

if (!existsSync(MAIN)) {
  console.error("demo: no built app at apps/desktop/dist/main.js; run `vp run build` first");
  process.exit(1);
}

const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aftermath-demo-"));
const home = join(root, "home");
const dataDir = join(root, "data");
mkdirSync(home, { recursive: true });
const realHome = realpathSync(homedir());
const scratchHome = realpathSync(home);
if (scratchHome === realHome || scratchHome.startsWith(`${realHome}/`)) {
  rmSync(root, { recursive: true, force: true });
  console.error("demo: refusing to run: the scratch home would be the real home (or inside it); set TMPDIR elsewhere");
  process.exit(1);
}

let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  rmSync(root, { recursive: true, force: true });
  console.log(`demo: removed ${root}`);
};

writeFileSync(join(home, ".gitconfig"), SCRATCH_GITCONFIG_TEXT);
writeFileSync(join(home, ".zshrc"), "PS1='%1~ %# '\n");
const xdg = (rel) => {
  const p = join(home, rel);
  mkdirSync(p, { recursive: true });
  return p;
};
const { buildP10Fixtures } = await import("./helpers/markdown.ts");
const fixtures = buildP10Fixtures(join(root, "fixtures"));
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: xdg(".config"),
  XDG_DATA_HOME: xdg(".local/share"),
  XDG_CACHE_HOME: xdg(".cache"),
  XDG_STATE_HOME: xdg(".local/state"),
  ZDOTDIR: home,
  BASH_ENV: "",
  ENV: "",
  GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  AFTERMATH_DATA_DIR: dataDir,
  AFTERMATH_TEST_SCRIPTED_AGENT: fixtures,
  AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH,
};
delete env.AFTERMATH_E2E_HIDDEN;
const electron = createRequire(join(repoRoot, "apps/desktop/package.json"))("electron");

/** First boot, hidden, only to create the database; quits once the server is ready. */
function firstBoot() {
  return new Promise((resolveBoot, reject) => {
    const child = spawn(electron, [MAIN], { env: { ...env, AFTERMATH_E2E_HIDDEN: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let seen = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("demo: the first boot never reported server ready"));
    }, FIRST_BOOT_TIMEOUT_MS);
    const onData = (chunk) => {
      seen += chunk.toString("utf8");
      if (seen.includes(SERVER_READY_LINE)) child.kill("SIGTERM");
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", () => {
      clearTimeout(timer);
      if (seen.includes(SERVER_READY_LINE)) resolveBoot();
      else reject(new Error("demo: the first boot exited before server ready"));
    });
  });
}

try {
  await firstBoot();
  const { seedDemoWorkspace } = await import("./helpers/demo-seed.ts");
  const seed = seedDemoWorkspace(dataDir, home);
  console.log(`demo: scratch dir ${root}`);
  console.log(`demo: ${Object.keys(seed.projectIds).length} projects, ${Object.keys(seed.threadIds).length} threads, ${Object.keys(seed.cardIds).length} cards`);
  console.log("demo: cards titled hang …/ask … pick the scripted fixtures; drag them to In Progress for the live badges");
} catch (error) {
  cleanup();
  throw error;
}

const app = spawn(electron, [MAIN], { env, stdio: "inherit" });
const stop = () => app.kill("SIGTERM");
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
app.on("exit", (code) => {
  cleanup();
  process.exit(code ?? 0);
});
