// Proves the server bundle and the server manifest agree on what the packaged app ships, and
// that the desktop main/preload load nothing the app does not carry.
//
// Usage: node scripts/check-externals.mjs <serverDistDir> <serverPackageJson> [<desktopDistDir>]
//
// Parses each file with the TypeScript parser, so specifiers inside comments and strings are
// not counted, and collects every module load:
//   - static `import … from "x"`, `export … from "x"`;
//   - `import("x")`;
//   - a call through a LOADER: an identifier named `require` or ending in `require`
//     (case-insensitive, so bundler renames like `__require` count), any variable assigned from
//     `createRequire(…)` / `module.createRequire(…)`, or a `createRequire(…)` call itself
//     (`createRequire(import.meta.url)("x")`);
//   - `<loader>.resolve("x")`: it names a package that must ship as surely as a load does.
// A loader call whose specifier is not a string literal is an error: it could load anything.
//
// Server (`main.js`, `boot-*.js`; never `standalone.js`) — exits 1 and names the offender when:
//   - a bare import is not a declared `dependency`;
//   - a bare import is not in RUNTIME_EXTERNALS (the bundle grew an external);
//   - a RUNTIME_EXTERNALS name is never imported (the list is stale);
//   - a declared dependency is never imported and is not a runtime peer;
//   - a runtime peer is not a declared dependency.
// Desktop (`main.js`, `preload.cjs`), when given: any bare import other than DESKTOP_EXTERNALS
// fails, because the packaged app has no node_modules beside the desktop code.
// Node builtins (`node:x` or a bare builtin name) are always allowed.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The only bare imports the server bundle may keep. */
export const RUNTIME_EXTERNALS = ["@anthropic-ai/claude-agent-sdk", "node-pty", "file-type", "ws"];
/** `@anthropic-ai/claude-agent-sdk`'s peer dependencies: declared, never imported by the bundle. */
export const RUNTIME_PEERS = ["zod", "@anthropic-ai/sdk", "@modelcontextprotocol/sdk"];
/** The server chunks the packaged app loads. */
export const RUNTIME_CHUNK = /^(main|boot-[\w-]+)\.js$/;
/** The desktop files the packaged app loads. */
export const DESKTOP_FILES = ["main.js", "preload.cjs"];
/** The only bare import the desktop code may keep: Electron provides it. */
export const DESKTOP_EXTERNALS = ["electron"];

const LOADER_NAME = /require$/i;
const CREATE_REQUIRE = "createRequire";
const RESOLVE = "resolve";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(root, "package.json"))("typescript");
const builtins = new Set(builtinModules);

const isBare = (spec) => !spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("node:");
const packageName = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

const unwrap = (expr) => {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

/** `createRequire(…)` or `<x>.createRequire(…)`. */
const isCreateRequireCall = (expr) => {
  const node = unwrap(expr);
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrap(node.expression);
  return (
    (ts.isIdentifier(callee) && callee.text === CREATE_REQUIRE) ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === CREATE_REQUIRE)
  );
};

/** Bare package names one file loads, plus the line of every non-literal loader call. */
const importsOf = (file) => {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);

  // Pass 1: names bound to a createRequire result.
  const loaderNames = new Set();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (isCreateRequireCall(node.initializer)) loaderNames.add(node.name.text);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      isCreateRequireCall(node.right)
    ) {
      loaderNames.add(node.left.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const isLoader = (expr) => {
    const node = unwrap(expr);
    // `createRequire` itself ends in "require" but makes a loader rather than loading.
    if (ts.isIdentifier(node)) {
      return (node.text !== CREATE_REQUIRE && LOADER_NAME.test(node.text)) || loaderNames.has(node.text);
    }
    return isCreateRequireCall(node);
  };

  // Pass 2: every load.
  const names = new Set();
  const dynamic = [];
  const add = (spec) => {
    if (!isBare(spec)) return;
    const name = packageName(spec);
    if (!builtins.has(name)) names.add(name);
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      add(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const loads =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        isLoader(callee) ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === RESOLVE && isLoader(callee.expression));
      if (loads) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) add(arg.text);
        else dynamic.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { names, dynamic };
};

export const checkExternals = (distDir, packageJsonPath, desktopDistDir) => {
  const chunks = readdirSync(distDir).filter((f) => RUNTIME_CHUNK.test(f)).sort();
  const problems = [];
  if (!chunks.includes("main.js")) problems.push(`no main.js in ${distDir}`);

  const imported = new Set();
  for (const chunk of chunks) {
    const { names, dynamic } = importsOf(join(distDir, chunk));
    for (const name of names) imported.add(name);
    for (const line of dynamic) problems.push(`server ${chunk}:${line}: a module load with a non-literal specifier`);
  }

  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const declared = new Set(Object.keys(manifest.dependencies ?? {}));
  const externals = new Set(RUNTIME_EXTERNALS);
  const peers = new Set(RUNTIME_PEERS);

  for (const name of [...imported].sort()) {
    if (!declared.has(name)) problems.push(`bundle imports "${name}", which is not a declared dependency`);
    if (!externals.has(name)) problems.push(`bundle imports "${name}", which is not in RUNTIME_EXTERNALS`);
  }
  for (const name of RUNTIME_EXTERNALS) {
    if (!imported.has(name)) problems.push(`RUNTIME_EXTERNALS lists "${name}", which the bundle never imports`);
  }
  for (const name of [...declared].sort()) {
    if (!imported.has(name) && !peers.has(name)) {
      problems.push(`declared dependency "${name}" is never imported by the bundle and is not a runtime peer`);
    }
  }
  for (const name of RUNTIME_PEERS) {
    if (!declared.has(name)) problems.push(`runtime peer "${name}" is not a declared dependency`);
  }

  const desktopImported = new Set();
  if (desktopDistDir !== undefined) {
    const allowed = new Set(DESKTOP_EXTERNALS);
    for (const file of DESKTOP_FILES) {
      const path = join(desktopDistDir, file);
      if (!existsSync(path)) {
        problems.push(`no ${file} in ${desktopDistDir}`);
        continue;
      }
      const { names, dynamic } = importsOf(path);
      for (const name of names) {
        desktopImported.add(name);
        if (!allowed.has(name)) problems.push(`desktop ${file} imports "${name}", which the packaged app does not ship`);
      }
      for (const line of dynamic) problems.push(`desktop ${file}:${line}: a module load with a non-literal specifier`);
    }
  }

  return {
    chunks,
    imported: [...imported].sort(),
    declared: [...declared].sort(),
    desktopImported: desktopDistDir === undefined ? undefined : [...desktopImported].sort(),
    problems,
  };
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [distDir, packageJsonPath, desktopDistDir] = process.argv.slice(2);
  if (distDir === undefined || packageJsonPath === undefined) {
    console.error("usage: node scripts/check-externals.mjs <serverDistDir> <serverPackageJson> [<desktopDistDir>]");
    process.exit(2);
  }
  const result = checkExternals(
    resolve(distDir),
    resolve(packageJsonPath),
    desktopDistDir === undefined ? undefined : resolve(desktopDistDir),
  );
  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(`[check-externals] FAIL ${problem}`);
    process.exit(1);
  }
  console.log(
    `[check-externals] ok: ${result.chunks.join(", ")} import exactly ${result.imported.join(", ")}; ` +
      `declared ${result.declared.join(", ")}` +
      (result.desktopImported === undefined
        ? ""
        : `; desktop ${DESKTOP_FILES.join("+")} import only ${result.desktopImported.join(", ") || "builtins"}`),
  );
}
