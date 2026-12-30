// electron-builder's configuration for the Windows app (scripts/package-windows.mjs): the window alone.
// Its server is a Linux one, carried as an archive and unpacked into Windows' own Linux (`src/wsl-setup.ts`).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { builderConfig, STAGE_DIR } from "./electron-builder.config.mjs";

/** @returns {import("electron-builder").Configuration} */
export const windowsConfig = (arch, linuxDir) => {
  // The Mac's own Electron folder is one system's: Windows' is fetched by electron-builder.
  const { mac: _mac, extraResources: _helpers, electronDist: _dist, asarUnpack: _unpack, afterPack: _after, ...shared } = builderConfig({});
  const icon = join(STAGE_DIR, "../build/icon.png");
  return {
    ...shared,
    extraResources: [
      { from: icon, to: "icon.png" },
      { from: linuxDir, to: "linux" },
    ],
    win: {
      target: [{ target: "nsis", arch: [arch] }],
      icon,
      artifactName: "Aftermath-${version}-${arch}.${ext}",
      verifyUpdateCodeSignature: false,
    },
    // The server in it is an archive already.
    compression: "normal",
    // For this person only, so Windows asks for no permission; it asks once, for Linux.
    nsis: { oneClick: true, perMachine: false, deleteAppDataOnUninstall: false, differentialPackage: false },
    afterPack: async ({ appOutDir }) => {
      rmSync(join(appOutDir, "resources/default_app.asar"), { force: true });
    },
  };
};
