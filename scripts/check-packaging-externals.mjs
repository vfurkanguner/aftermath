// The packaging externals check without the `.app`: what `npm run package` refuses, caught before a
// card merges (the merge queue's `packaging-externals` check, and the board's test turn when a card
// touches a package.json, the lockfile or a Vite config: scripts/board-e2e.mjs).
//
// Usage: node scripts/check-packaging-externals.mjs [--no-build]
//
//   1. Builds the server and the desktop dists (`vp run --no-cache build` in each), unless
//      --no-build (the caller just built them).
//   2. The bundling rule, read from the sources (`unbundledDependencies`): every package the
//      server's runtime source imports, and every server `dependency`, is either bundled (matches
//      `ssr.noExternal` in packages/server/vite.config.ts) or a shipped runtime external
//      (`RUNTIME_EXTERNALS`); a `dependency` may also be a runtime peer the source never imports
//      (`RUNTIME_PEERS`). A peer the source does import must be bundled: the app ships no peers.
//   3. scripts/check-externals.mjs against the built dists, as scripts/package.mjs runs it on its
//      stage (which copies these dists and this package.json unchanged).
//
// Exit 0: both pass; 1: a problem (each printed as `[check-packaging-externals] FAIL …`); 2: the
// build failed.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkExternals, RUNTIME_EXTERNALS, RUNTIME_PEERS } from "./check-externals.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(root, "package.json"))("typescript");
const builtins = new Set(builtinModules);

export const SERVER_DIR = "packages/server";
export const DESKTOP_DIR = "apps/desktop";
const TAG = "[check-packaging-externals]";
/** Source files that never run in the server process: tests, and declaration files. */
const NOT_RUNTIME = /\.(test|spec)\.[cm]?tsx?$|\.d\.[cm]?ts$/;
const SOURCE = /\.[cm]?tsx?$/;

const packageName = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};
const isBare = (spec) => !spec.startsWith(".") && !spec.startsWith("/") && !/^[a-z]+:/.test(spec);

/** Whether a package (or one of its subpaths) is bundled by an `ssr.noExternal` list. */
export const matchesNoExternal = (noExternal, name) =>
  noExternal.some((entry) => (entry instanceof RegExp ? entry.test(name) || entry.test(`${name}/`) : entry === name));

/**
 * The bare package names one source file loads at run time: import/export declarations and
 * `import("x")` with a literal, type-only imports and re-exports left out. Parsed, not grepped.
 */
export const runtimeImportsOf = (path) => {
  const sf = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set();
  const add = (spec) => {
    if (!isBare(spec)) return;
    const name = packageName(spec);
    if (!builtins.has(name)) names.add(name);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly !== true) add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) add(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
};

const sourceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && SOURCE.test(e.name) && !NOT_RUNTIME.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();

/**
 * The bundling rule (pure over its inputs). `imports`: package name → the source files that load
 * it at run time. Returns one problem line per offender, sorted.
 */
export const unbundledDependencies = ({ dependencies, devDependencies, noExternal, imports, externals = RUNTIME_EXTERNALS, peers = RUNTIME_PEERS }) => {
  const external = new Set(externals);
  const peer = new Set(peers);
  const deps = new Set(dependencies);
  const declared = new Set([...dependencies, ...devDependencies]);
  const bundled = (name) => matchesNoExternal(noExternal, name);
  const problems = [];
  for (const name of [...dependencies].sort()) {
    if (external.has(name) || bundled(name)) continue;
    if (peer.has(name) && !imports.has(name)) continue;
    problems.push(
      peer.has(name)
        ? `server dependency "${name}" is a runtime peer the source imports (${imports.get(name).join(", ")}), and is not in ssr.noExternal: bundle it (packages/server/vite.config.ts)`
        : `server dependency "${name}" is neither in ssr.noExternal (packages/server/vite.config.ts) nor in RUNTIME_EXTERNALS (scripts/check-externals.mjs)`,
    );
  }
  for (const [name, files] of [...imports].sort(([a], [b]) => a.localeCompare(b))) {
    if (!declared.has(name) || deps.has(name)) continue;
    if (external.has(name) || bundled(name)) continue;
    problems.push(`server source imports "${name}" (${files.join(", ")}), which is neither in ssr.noExternal nor in RUNTIME_EXTERNALS`);
  }
  return problems;
};

/** The bundling rule against the repository as it is on disk. */
export const checkBundlingRule = async (repoRoot = root) => {
  const serverDir = join(repoRoot, SERVER_DIR);
  const manifest = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8"));
  const config = await import(pathToFileURL(join(serverDir, "vite.config.ts")).href);
  const noExternal = config.default?.ssr?.noExternal ?? [];
  const browserEntries = new Set((config.BROWSER_ENTRIES ?? []).map((p) => resolve(p)));
  const imports = new Map();
  for (const file of sourceFiles(join(serverDir, "src"))) {
    if (browserEntries.has(resolve(file))) continue;
    for (const name of runtimeImportsOf(file)) {
      const rel = relative(serverDir, file).split(sep).join("/");
      imports.set(name, [...(imports.get(name) ?? []), rel]);
    }
  }
  return unbundledDependencies({
    dependencies: Object.keys(manifest.dependencies ?? {}),
    devDependencies: Object.keys(manifest.devDependencies ?? {}),
    noExternal: Array.isArray(noExternal) ? noExternal : [noExternal],
    imports,
  });
};

const build = (dir) => {
  console.log(`${TAG} building ${dir}`);
  const r = spawnSync("npx", ["vp", "run", "--no-cache", "build"], { cwd: join(root, dir), stdio: "inherit" });
  return r.status === 0;
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const noBuild = process.argv.slice(2).includes("--no-build");
  if (!noBuild) {
    for (const dir of [SERVER_DIR, DESKTOP_DIR]) {
      if (!build(dir)) {
        console.error(`${TAG} FAIL the ${dir} build failed`);
        process.exit(2);
      }
    }
  }
  const problems = [
    ...(await checkBundlingRule()),
    ...checkExternals(join(root, SERVER_DIR, "dist"), join(root, SERVER_DIR, "package.json"), join(root, DESKTOP_DIR, "dist")).problems,
  ];
  if (problems.length > 0) {
    for (const p of problems) console.error(`${TAG} FAIL ${p}`);
    process.exit(1);
  }
  console.log(`${TAG} ok: every server dependency is bundled or a runtime external; the built server and desktop load only what the app ships`);
}
