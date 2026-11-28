// Proves the server bundle and the server manifest agree on what the packaged app ships.
//
// Usage: node scripts/check-externals.mjs <serverDistDir> <serverPackageJson>
//
// Parses every runtime chunk (`main.js`, `boot-*.js`; never `standalone.js`) with the
// TypeScript parser, so specifiers inside comments and strings are not counted, and collects
// every bare import: static `import`/`export … from`, `import("…")` and `require("…")`.
// Exits 1 and names the offender when:
//   - a bare import is not a declared `dependency`;
//   - a bare import is not in RUNTIME_EXTERNALS (the bundle grew an external);
//   - a RUNTIME_EXTERNALS name is never imported (the list is stale);
//   - a declared dependency is never imported and is not a runtime peer;
//   - a runtime peer is not a declared dependency;
//   - an `import()`/`require()` takes a non-literal specifier (it could load anything).
import { readFileSync, readdirSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The only bare imports the server bundle may keep. */
export const RUNTIME_EXTERNALS = ["@anthropic-ai/claude-agent-sdk", "node-pty", "file-type", "ws"];
/** `@anthropic-ai/claude-agent-sdk`'s peer dependencies: declared, never imported by the bundle. */
export const RUNTIME_PEERS = ["zod", "@anthropic-ai/sdk", "@modelcontextprotocol/sdk"];
/** The chunks the packaged app loads. */
export const RUNTIME_CHUNK = /^(main|boot-[\w-]+)\.js$/;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(root, "package.json"))("typescript");
const builtins = new Set(builtinModules);

const isBare = (spec) => !spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("node:");
const packageName = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

/** Bare package names imported by one chunk, plus every non-literal dynamic load. */
const importsOf = (file) => {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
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
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteralLike(arg)) add(arg.text);
      else dynamic.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { names, dynamic };
};

export const checkExternals = (distDir, packageJsonPath) => {
  const chunks = readdirSync(distDir).filter((f) => RUNTIME_CHUNK.test(f)).sort();
  const problems = [];
  if (!chunks.includes("main.js")) problems.push(`no main.js in ${distDir}`);

  const imported = new Set();
  for (const chunk of chunks) {
    const { names, dynamic } = importsOf(join(distDir, chunk));
    for (const name of names) imported.add(name);
    for (const line of dynamic) problems.push(`${chunk}:${line}: import()/require() with a non-literal specifier`);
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
  return { chunks, imported: [...imported].sort(), declared: [...declared].sort(), problems };
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [distDir, packageJsonPath] = process.argv.slice(2);
  if (distDir === undefined || packageJsonPath === undefined) {
    console.error("usage: node scripts/check-externals.mjs <serverDistDir> <serverPackageJson>");
    process.exit(2);
  }
  const result = checkExternals(resolve(distDir), resolve(packageJsonPath));
  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(`[check-externals] FAIL ${problem}`);
    process.exit(1);
  }
  console.log(
    `[check-externals] ok: ${result.chunks.join(", ")} import exactly ${result.imported.join(", ")}; ` +
      `declared ${result.declared.join(", ")}`,
  );
}
