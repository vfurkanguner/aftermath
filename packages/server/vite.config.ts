import { defineConfig } from "vite-plus";

export default defineConfig({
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
    ],
  },
});
