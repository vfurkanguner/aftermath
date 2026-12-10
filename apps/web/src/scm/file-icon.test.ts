import { describe, expect, test } from "vite-plus/test";
import { fileIconOf } from "./file-icon";

describe("fileIconOf", () => {
  test("families by extension", () => {
    expect(fileIconOf("src/app.tsx")).toBe("fileCode");
    expect(fileIconOf("data/x.json")).toBe("fileData");
    expect(fileIconOf("README.md")).toBe("fileText");
    expect(fileIconOf("img/logo.SVG")).toBe("fileImage");
    expect(fileIconOf(".github/ci.yml")).toBe("fileConfig");
  });

  test("lock files, dotfiles and names without an extension", () => {
    expect(fileIconOf("pnpm-lock.yaml")).toBe("fileLock");
    expect(fileIconOf("Cargo.lock")).toBe("fileLock");
    expect(fileIconOf(".env")).toBe("fileConfig");
    expect(fileIconOf("Dockerfile")).toBe("fileConfig");
    expect(fileIconOf("LICENSE")).toBe("file");
  });
});
