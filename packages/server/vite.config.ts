import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, defineConfig } from "vite-plus";
import { osWords } from "../../scripts/os-words.mjs";

/**
 * The vendored `emulator_controller.proto` is inlined into the bundle (`?raw`); its Apache-2.0
 * LICENSE and NOTICE ship beside the bundle in `dist/licenses/emulator_controller.proto/`, which
 * the packaged app carries in its asar with the rest of `dist`.
 */
const PROTO_NOTICES = ["LICENSE", "NOTICE"] as const;
const protoNotices = {
  name: "aftermath-proto-notices",
  generateBundle(this: { emitFile: (file: { type: "asset"; fileName: string; source: string }) => string }) {
    for (const name of PROTO_NOTICES) {
      this.emitFile({
        type: "asset",
        fileName: `licenses/emulator_controller.proto/${name}`,
        source: readFileSync(new URL(`./src/device/proto/${name}`, import.meta.url), "utf8"),
      });
    }
  },
};

/**
 * Better Auth's Kysely adapter loads `node:sqlite` through a variable (so bundlers skip it), which
 * the externals check rightly refuses: a module load it cannot read. This rewrites that one load to
 * the literal `import("node:sqlite")` (a builtin), and fails the build if the source changed shape.
 */
const KYSELY_ADAPTER = /@better-auth\/kysely-adapter\/dist\/index\.mjs$/;
const NODE_SQLITE_LOAD = /await import\(\s*\/\* @vite-ignore \*\/\s*\/\* webpackIgnore: true \*\/\s*nodeSqlite\s*\)/;
const literalNodeSqlite = {
  name: "aftermath-literal-node-sqlite",
  transform(code: string, id: string) {
    if (!KYSELY_ADAPTER.test(id)) return null;
    if (!NODE_SQLITE_LOAD.test(code)) throw new Error("aftermath-literal-node-sqlite: the adapter's node:sqlite load changed; review it");
    return code.replace(NODE_SQLITE_LOAD, 'await import("node:sqlite")');
  },
};

/**
 * The passkey ceremony page's script (remote access, Task 3): a second entry, built for the
 * browser (no Node, no SSR externals) and handed to the server bundle as one string
 * (`import ceremonyScript from "virtual:aftermath-ceremony-bundle"`), which `/auth/assets/ceremony.js`
 * serves. Inlined rather than emitted beside `main.js`: the packaged app ships only `main.js` and
 * the chunks it imports.
 */
const CEREMONY_MODULE = "virtual:aftermath-ceremony-bundle";
const CEREMONY_RESOLVED = `\0${CEREMONY_MODULE}`;
const CEREMONY_ENTRY = fileURLToPath(new URL("./src/auth/ceremony-client.ts", import.meta.url));
const CEREMONY_TARGET = "es2022";
/**
 * The PDF worker (`src/pdf/worker.ts`) with pdf.js, and pdf.js's character tables: strings in chunks
 * of their own, loaded with the first PDF. pdf.js's licence ships beside the bundle.
 */
const PDF_WORKER_MODULE = "virtual:aftermath-pdf-worker";
const PDF_CMAPS_MODULE = "virtual:aftermath-pdf-cmaps";
const PDF_WORKER_ENTRY = fileURLToPath(new URL("./src/pdf/worker.ts", import.meta.url));
const PDFJS = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
/**
 * Server sources built apart from it, never loaded by the server process itself: the bundling rule
 * (scripts/check-packaging-externals.mjs) leaves their imports out.
 */
export const BROWSER_ENTRIES: ReadonlyArray<string> = [CEREMONY_ENTRY, PDF_WORKER_ENTRY];
const ceremonyBundle = {
  name: "aftermath-ceremony-bundle",
  resolveId(id: string) {
    return id === CEREMONY_MODULE ? CEREMONY_RESOLVED : null;
  },
  async load(this: { addWatchFile: (file: string) => void }, id: string) {
    if (id !== CEREMONY_RESOLVED) return null;
    this.addWatchFile(CEREMONY_ENTRY);
    const result = await build({
      configFile: false,
      logLevel: "warn",
      build: {
        write: false,
        target: CEREMONY_TARGET,
        minify: true,
        sourcemap: false,
        lib: { entry: CEREMONY_ENTRY, formats: ["es"], fileName: "ceremony" },
      },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((o) => ("output" in o ? o.output : [])).filter((c) => c.type === "chunk");
    if (chunks.length !== 1 || chunks[0]?.type !== "chunk") throw new Error(`aftermath-ceremony-bundle: expected one chunk, got ${chunks.length}`);
    return `export default ${JSON.stringify(chunks[0].code)};`;
  },
};

const pdfBundles = {
  name: "aftermath-pdf-bundles",
  resolveId(id: string) {
    return id === PDF_WORKER_MODULE || id === PDF_CMAPS_MODULE ? `\0${id}` : null;
  },
  async load(this: { addWatchFile: (file: string) => void }, id: string) {
    if (id === `\0${PDF_CMAPS_MODULE}`) {
      const dir = join(PDFJS, "cmaps");
      const names = readdirSync(dir).filter((n) => n.endsWith(".bcmap"));
      return `export default ${JSON.stringify(Object.fromEntries(names.map((n) => [n, readFileSync(join(dir, n)).toString("base64")])))};`;
    }
    if (id !== `\0${PDF_WORKER_MODULE}`) return null;
    for (const name of ["worker.ts", "worker-quiet.ts"]) this.addWatchFile(join(dirname(PDF_WORKER_ENTRY), name));
    const result = await build({
      configFile: false,
      logLevel: "error",
      ssr: { noExternal: true },
      build: { write: false, ssr: true, target: "node22", minify: true, sourcemap: false, lib: { entry: PDF_WORKER_ENTRY, formats: ["cjs"], fileName: "worker" } },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((o) => ("output" in o ? o.output : [])).filter((c) => c.type === "chunk");
    if (chunks.length !== 1 || chunks[0]?.type !== "chunk") throw new Error(`aftermath-pdf-bundles: expected one chunk, got ${chunks.length}`);
    return `export default ${JSON.stringify(chunks[0].code)};`;
  },
  generateBundle(this: { emitFile: (file: { type: "asset"; fileName: string; source: string }) => string }) {
    this.emitFile({ type: "asset", fileName: "licenses/pdfjs-dist/LICENSE", source: readFileSync(join(PDFJS, "LICENSE"), "utf8") });
  },
};

/** The app's version, built in: a cloud host or own server has no desktop to tell it (`src/config.ts`). */
const APP_VERSION = (JSON.parse(readFileSync(new URL("../../apps/desktop/package.json", import.meta.url), "utf8")) as { version: string }).version;
const buildVersion = {
  name: "aftermath-build-version",
  // Not in tests: they run the sources, where no version is known.
  config: (_config: unknown, { mode }: { mode: string }) => (mode === "test" ? {} : { define: { __AFTERMATH_BUILD_VERSION__: JSON.stringify(APP_VERSION) } }),
};

export default defineConfig({
  plugins: [osWords(), buildVersion, protoNotices, literalNodeSqlite, ceremonyBundle, pdfBundles],
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    emptyOutDir: true,
    minify: true,
    lib: {
      entry: { main: "src/main.ts", wsl: "src/wsl.ts", standalone: "src/standalone.ts", headless: "src/headless.ts", cli: "src/cli/entry.ts" },
      formats: ["es"],
    },
    rollupOptions: { output: { entryFileNames: "[name].js" } },
  },
  ssr: {
    // node-pty loads `../prebuilds/<platform>-<arch>/pty.node` and runs its `spawn-helper`
    // relative to its own package folder: it must never be bundled.
    external: ["node-pty"],
    noExternal: [
      "effect",
      "@aftermath/contracts",
      "@effect/platform-node",
      "@effect/platform-node-shared",
      "@aftermath/agent-claude",
      "@aftermath/agent-codex",
      "@aftermath/agent-acp",
      "@aftermath/agent-antigravity",
      "@aftermath/agent-muse",
      "@aftermath/agent-cli",
      "@aftermath/agent-scripted",
      // AFT-546: the relay protocol (its Node service, `@aftermath/relay/node`, is not imported here).
      "@aftermath/relay",
      "@effect/sql-sqlite-node",
      // Pure JS: bundled, so the packaged app's runtime externals stay the four in
      // scripts/check-externals.mjs (RUNTIME_EXTERNALS).
      "fractional-indexing",
      // Excel files (contracts `sheet-xlsx.ts`).
      "fflate",
      // A screen's HTML, read to change one element of it (`artifacts/screen-html.ts`).
      "parse5",
      "entities",
      // The emulator's gRPC client (device panel): pure JS, bundled with its whole tree.
      "@grpc/grpc-js",
      "@grpc/proto-loader",
      "@js-sdsl/ordered-map",
      "protobufjs",
      "@protobufjs/aspromise",
      "@protobufjs/base64",
      "@protobufjs/codegen",
      "@protobufjs/eventemitter",
      "@protobufjs/fetch",
      "@protobufjs/float",
      "@protobufjs/inquire",
      "@protobufjs/path",
      "@protobufjs/pool",
      "@protobufjs/utf8",
      "long",
      "lodash.camelcase",
      // Sign-in (remote access): Better Auth and its pure-JS tree, bundled.
      /^better-auth(\/|$)/,
      /^@better-auth\//,
      /^@better-fetch\//,
      /^@noble\//,
      "better-call",
      "kysely",
      "jose",
      "defu",
      "nanostores",
      "rou3",
      "set-cookie-parser",
      "uncrypto",
      // MCP Apps proxy client (`mcp-apps/proxy.ts`): pure JS, bundled with the transports it
      // uses (stdio, SSE, streamable HTTP) and their pure-JS tree. The SDK stays a declared
      // dependency only as the agent SDK's runtime peer (RUNTIME_PEERS).
      /^@modelcontextprotocol\//,
    ],
  },
  test: {
    // Many server tests drive real git (fixture repos, worktrees, fetches). The merge queue runs the
    // whole suite on a loaded machine, where those took over the default 5s and failed one run after
    // another (sync, merge-revert, thread-move; 2026-12-08). A hang still fails, just later.
    testTimeout: 30_000,
    // A bare `git` in a test runs the developer dir's git, not the 3-exec `/usr/bin/git` shim.
    // Resolved once per run (globalSetup) and inherited by the workers; the per-file setup reads it.
    globalSetup: ["./src/test-support/direct-git-global.ts"],
    setupFiles: ["./src/test-support/direct-git.ts"],
  },
});
