import { readFileSync } from "node:fs";
import { defineConfig } from "vite-plus";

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

export default defineConfig({
  plugins: [protoNotices, literalNodeSqlite],
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    emptyOutDir: true,
    lib: {
      entry: { main: "src/main.ts", standalone: "src/standalone.ts" },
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
      "@aftermath/agent-scripted",
      "@effect/sql-sqlite-node",
      // Pure JS: bundled, so the packaged app's runtime externals stay the four in
      // scripts/check-externals.mjs (RUNTIME_EXTERNALS).
      "fractional-indexing",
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
    ],
  },
});
