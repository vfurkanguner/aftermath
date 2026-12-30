// Proves the server bundle and the server manifest agree on what the packaged app ships, and
// that the desktop main/preload load nothing the app does not carry.
//
// Usage: node scripts/check-externals.mjs <serverDistDir> <serverPackageJson> [<desktopDistDir>]
//
// Each file is parsed and bound by the TypeScript compiler (already a root devDependency), so
// specifiers inside comments and strings are not counted and identifiers are resolved to their
// declarations rather than matched by name. A module load is:
//   - ESM syntax: `import … from "x"`, `export … from "x"`, `import("x")`;
//   - a call through a LOADER, where a loader is decided by binding, not by name:
//       - the free (undeclared) identifier `require`;
//       - a `createRequire(…)` call, where `createRequire` is bound to the `createRequire` export
//         of "node:module"/"module" (named import under any alias, `m.createRequire` on a
//         namespace/default import of that module, or a `require("node:module")` result);
//       - a variable whose initializer is a loader (`const q = require`, `const r = cr(url)`),
//         followed through any chain of such aliases;
//   - `<loader>.resolve("x")`: it names a package that must ship as surely as a load does.
// A loader call whose specifier is not a string literal is an error: it could load anything.
// A function that merely has "require" in its name (`lazyRequire(n)`), or a bundler shim whose
// value is computed at run time (esbuild's `var __require = (…)(function (x) {…})`), is not a
// loader, because its binding is not one of the above. Known limit: a loader reached only by a
// later reassignment (`let q; q = require`) or through an object property is not followed;
// rolldown/vite output uses `createRequire(import.meta.url)(…)`, which is.
//
// Server (`main.js` and every chunk it reaches through relative imports, `serverRuntimeChunks`;
// never `standalone.js`) — exits 1 when a relative import does not resolve inside the dist, or and names the offender when:
//   - a bare import is not a declared `dependency`;
//   - a bare import is not in RUNTIME_EXTERNALS (the bundle grew an external);
//   - a RUNTIME_EXTERNALS name is never imported (the list is stale);
//   - a declared dependency is never imported and is not a runtime peer;
//   - a runtime peer is not a declared dependency.
// Desktop (`main.js`, `preload.cjs`), when given: any bare import other than DESKTOP_EXTERNALS
// fails, because the packaged app has no node_modules beside the desktop code.
// Node builtins (`node:x` or a bare builtin name) and ELECTRON_BUILTINS are always allowed.
import { existsSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The only bare imports the server bundle may keep. */
// `zod` (also the SDK's peer): the agent card tools' input schemas (phase 13) are built with the
// same zod the SDK's `tool()` converts, so it stays external, one copy for both.
export const RUNTIME_EXTERNALS = ["@anthropic-ai/claude-agent-sdk", "node-pty", "file-type", "ws", "zod"];
/** `@anthropic-ai/claude-agent-sdk`'s peer dependencies: declared, never imported by the bundle. */
export const RUNTIME_PEERS = ["@anthropic-ai/sdk", "@modelcontextprotocol/sdk"];
/** The server entry the packaged app loads; every chunk it ships is what this file reaches. */
export const SERVER_ENTRY = "main.js";
/** The desktop files the packaged app loads. */
export const DESKTOP_FILES = ["main.js", "preload.cjs"];
/** The only bare import the desktop code may keep: Electron provides it. */
export const DESKTOP_EXTERNALS = ["electron"];

const REQUIRE = "require";
const CREATE_REQUIRE = "createRequire";
const RESOLVE = "resolve";
const NODE_MODULE_SPECIFIERS = new Set(["module", "node:module"]);
/** Alias chains longer than this are not followed (a cycle guard). */
const MAX_ALIAS_DEPTH = 16;
/** What an expression is, as far as module loading goes. */
const KIND = { LOADER: "loader", CREATE_REQUIRE: "createRequire", MODULE_NS: "moduleNamespace" };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(root, "package.json"))("typescript");
/**
 * Electron's own builtins, present in every Electron process the bundles run in (the server's
 * utilityProcess, the desktop main): `original-fs` is Node's fs without Electron's `.asar` reading
 * (the harness's recursive deletes need it, see packages/server/src/kanban/plain-rm.ts).
 */
export const ELECTRON_BUILTINS = ["original-fs"];
const builtins = new Set([...builtinModules, ...ELECTRON_BUILTINS]);

const isBare = (spec) => !spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("node:");
const isRelative = (spec) => spec.startsWith("./") || spec.startsWith("../");
const packageName = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

const unwrap = (expr) => {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

/** `(0, x)` → `x`: bundlers call imports this way to drop the receiver. */
const unwrapComma = (expr) => {
  let current = unwrap(expr);
  while (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    current = unwrap(current.right);
  }
  return current;
};

/** The string a module specifier node names, if it is a literal. */
const literalSpecifier = (node) => (node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined);

/**
 * Bare package names one file loads, plus the line of every non-literal loader call.
 * Exported so a probe can run the loader rule on a planted file.
 */
export const importsOf = (file) => {
  const program = ts.createProgram({
    rootNames: [file],
    options: { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest },
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  if (sf === undefined) throw new Error(`cannot parse ${file}`);

  /** The declaration an identifier is bound to, or undefined for a free (global) name. */
  const declarationOf = (id) => {
    const symbol = checker.getSymbolAtLocation(id);
    return symbol?.declarations?.[0];
  };

  /** Classifies an expression as a loader, `createRequire`, the node:module namespace, or nothing. */
  const classify = (expr, depth = 0) => {
    if (depth > MAX_ALIAS_DEPTH) return undefined;
    const node = unwrapComma(expr);

    if (ts.isIdentifier(node)) {
      const decl = declarationOf(node);
      if (decl === undefined) return node.text === REQUIRE ? KIND.LOADER : undefined;
      if (ts.isImportSpecifier(decl)) {
        const from = literalSpecifier(decl.parent.parent.parent.moduleSpecifier);
        const imported = (decl.propertyName ?? decl.name).text;
        return NODE_MODULE_SPECIFIERS.has(from) && imported === CREATE_REQUIRE ? KIND.CREATE_REQUIRE : undefined;
      }
      if (ts.isNamespaceImport(decl) || ts.isImportClause(decl)) {
        const importDecl = ts.isNamespaceImport(decl) ? decl.parent.parent : decl.parent;
        return NODE_MODULE_SPECIFIERS.has(literalSpecifier(importDecl.moduleSpecifier)) ? KIND.MODULE_NS : undefined;
      }
      if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
        return classify(decl.initializer, depth + 1);
      }
      return undefined;
    }

    if (ts.isCallExpression(node)) {
      const calleeKind = classify(node.expression, depth + 1);
      // createRequire(url) makes a loader; a loader called with "node:module" yields the namespace.
      if (calleeKind === KIND.CREATE_REQUIRE) return KIND.LOADER;
      if (calleeKind === KIND.LOADER && NODE_MODULE_SPECIFIERS.has(literalSpecifier(node.arguments[0]))) {
        return KIND.MODULE_NS;
      }
      return undefined;
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === CREATE_REQUIRE) {
      return classify(node.expression, depth + 1) === KIND.MODULE_NS ? KIND.CREATE_REQUIRE : undefined;
    }
    return undefined;
  };

  const isLoaderCall = (call) => {
    if (call.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
    const callee = unwrapComma(call.expression);
    if (classify(callee) === KIND.LOADER) return true;
    return ts.isPropertyAccessExpression(callee) && callee.name.text === RESOLVE && classify(callee.expression) === KIND.LOADER;
  };

  const names = new Set();
  const dynamic = [];
  const relativeSpecs = new Set();
  const add = (spec) => {
    if (isRelative(spec)) relativeSpecs.add(spec);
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
      if (isLoaderCall(node)) {
        const arg = node.arguments[0];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) add(arg.text);
        else dynamic.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { names, dynamic, relative: relativeSpecs };
};

/**
 * The one definition of which server chunks the packaged app ships (A-I1): `main.js` and every
 * file it reaches through relative imports (static, re-export or `import("./x.js")`), followed
 * transitively and parsed with the same binder as the externals check. Paths are relative to
 * `distDir`, `/`-separated and sorted. Throws when a relative import does not resolve to a file
 * inside `distDir`, so a new lazy chunk can never be left out of the app silently.
 */
export const serverRuntimeChunks = (distDir, entries = [SERVER_ENTRY]) => {
  const root = resolve(distDir);
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    const path = join(root, file);
    if (!existsSync(path)) throw new Error(`server chunk ${file} (imported in ${distDir}) does not exist`);
    seen.add(file);
    for (const spec of importsOf(path).relative) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      const inside = relative(root, join(root, target));
      if (inside.startsWith("..") || inside.split(sep).join("/") !== target) {
        throw new Error(`server ${file} imports ${spec}, which resolves outside ${distDir}`);
      }
      queue.push(target);
    }
  }
  return [...seen].sort();
};

export const checkExternals = (distDir, packageJsonPath, desktopDistDir) => {
  const problems = [];
  let chunks = [];
  try {
    chunks = serverRuntimeChunks(distDir);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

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
