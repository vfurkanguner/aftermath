// electron-builder's configuration for the Linux app (scripts/package-linux.mjs): an AppImage and a
// .deb of the same staged payload. The macOS configuration is `electron-builder.config.mjs`.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { builderConfig, STAGE_DIR, URL_SCHEMES } from "./electron-builder.config.mjs";

/** The command and the folder under /opt. */
export const EXECUTABLE = "aftermath";
/** electron-builder's and Node's names of the same processors. */
export const LINUX_ARCHES = ["x64", "arm64"];

/** @returns {import("electron-builder").Configuration} */
export const linuxConfig = (arch) => {
  const { mac: _mac, extraResources: _helpers, files, protocols: _protocols, ...shared } = builderConfig({});
  const notThis = LINUX_ARCHES.filter((a) => a !== arch);
  return {
    ...shared,
    files: [
      ...files.filter((f) => !f.includes("node-pty/prebuilds/")),
      "!**/node_modules/node-pty/prebuilds/{darwin,win32}-*/**",
      ...notThis.map((a) => `!**/node_modules/node-pty/prebuilds/linux-${a}/**`),
    ],
    // `window.ts` gives it to the window; a .desktop file's icon is not every desktop's.
    extraResources: [{ from: join(STAGE_DIR, "../build/icon.png"), to: "icon.png" }],
    asarUnpack: ["**/node_modules/node-pty/**", "**/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/**"],
    linux: {
      target: ["AppImage", "deb"].map((target) => ({ target, arch: [arch] })),
      executableName: EXECUTABLE,
      icon: join(STAGE_DIR, "../build/icon.png"),
      category: "Development",
      synopsis: "Run coding agents on a board",
      description: "Aftermath runs coding agents in threads and on a board.",
      maintainer: "Aftermath <support@getaftermath.co>",
      vendor: "Aftermath",
      mimeTypes: URL_SCHEMES.map((s) => `x-scheme-handler/${s}`),
      syncDesktopName: true,
      artifactName: "Aftermath-${version}-${arch}.${ext}",
    },
    deb: {
      // What Electron links to, then the sandbox agents run their commands in, and git.
      depends: ["libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6", "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0", "bubblewrap", "socat", "git"],
    },
    afterPack: async ({ appOutDir }) => {
      rmSync(join(appOutDir, "resources/default_app.asar"), { force: true });
    },
  };
};
