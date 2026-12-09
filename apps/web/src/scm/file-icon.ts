import {
  FileBracesIcon,
  FileCodeIcon,
  FileCogIcon,
  FileIcon,
  FileImageIcon,
  FileLockIcon,
  FileTextIcon,
  type LucideIcon,
} from "lucide-react";

/*
 * UI 2 (pure): a file row's icon from its name. A few families, not one icon per language: code,
 * data, text, images, config and lock files; anything else is a plain file.
 */

const CODE = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "py", "rb", "go", "rs", "swift", "kt", "java", "c", "h", "cc",
  "cpp", "hpp", "m", "mm", "cs", "php", "sh", "zsh", "bash", "sql", "html", "css", "scss", "vue", "svelte", "lua", "dart",
]);
const DATA = new Set(["json", "jsonc", "json5", "xml", "csv", "graphql", "proto"]);
const TEXT = new Set(["md", "mdx", "txt", "rst", "adoc", "log"]);
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif", "heic"]);
const CONFIG = new Set(["yml", "yaml", "toml", "ini", "conf", "cfg", "env", "plist", "editorconfig", "gitignore", "npmrc"]);
const LOCK = new Set(["lock"]);
const LOCK_NAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock", "gemfile.lock", "podfile.lock"]);

export const fileIconOf = (path: string): LucideIcon => {
  const name = (path.split("/").at(-1) ?? path).toLowerCase();
  if (LOCK_NAMES.has(name)) return FileLockIcon;
  const dot = name.lastIndexOf(".");
  // A dotfile's name is its kind (`.env`, `.gitignore`).
  const ext = dot < 0 ? "" : name.slice(dot + 1);
  if (LOCK.has(ext)) return FileLockIcon;
  if (CODE.has(ext)) return FileCodeIcon;
  if (DATA.has(ext)) return FileBracesIcon;
  if (TEXT.has(ext)) return FileTextIcon;
  if (IMAGE.has(ext)) return FileImageIcon;
  if (CONFIG.has(ext) || name === "dockerfile" || name === "makefile") return FileCogIcon;
  return FileIcon;
};
