import { FileBracesIcon, FileCodeIcon, FileCogIcon, FileIcon, FileImageIcon, FileLockIcon, FileTextIcon } from "lucide-react";
import { describe, expect, test } from "vite-plus/test";
import { fileIconOf } from "./file-icon";

describe("fileIconOf", () => {
  test("families by extension", () => {
    expect(fileIconOf("src/app.tsx")).toBe(FileCodeIcon);
    expect(fileIconOf("data/x.json")).toBe(FileBracesIcon);
    expect(fileIconOf("README.md")).toBe(FileTextIcon);
    expect(fileIconOf("img/logo.SVG")).toBe(FileImageIcon);
    expect(fileIconOf(".github/ci.yml")).toBe(FileCogIcon);
  });

  test("lock files, dotfiles and names without an extension", () => {
    expect(fileIconOf("pnpm-lock.yaml")).toBe(FileLockIcon);
    expect(fileIconOf("Cargo.lock")).toBe(FileLockIcon);
    expect(fileIconOf(".env")).toBe(FileCogIcon);
    expect(fileIconOf("Dockerfile")).toBe(FileCogIcon);
    expect(fileIconOf("LICENSE")).toBe(FileIcon);
  });
});
