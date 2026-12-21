import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * AFT-598: a failing check names the Node the board ran when it is far from the one the project
 * asks for. Node 26's global `localStorage` broke a project's jsdom suites while its `.nvmrc` said
 * 20: the failure read as the card's, and nothing pointed at Node.
 *
 * - What the project asks for: `.nvmrc`, else `.node-version`, else package.json `engines.node`.
 *   Only majors are compared; an alias (`lts/iron`, `node`) or a range this does not read is no
 *   hint (never a false one).
 * - The board's Node: `node --version` on the PATH the checks get.
 */

export interface NodeWant {
  /** Where it was read: `.nvmrc`, `.node-version` or `engines.node`. */
  readonly source: string;
  /** As written (`20`, `>=18 <21`). */
  readonly spec: string;
}

const readText = (path: string) => readFile(path, "utf8").then((t) => t, () => null);

/** What the tree at `root` asks for, or null when nothing (or nothing readable). */
export const readNodeWant = async (root: string): Promise<NodeWant | null> => {
  for (const source of [".nvmrc", ".node-version"]) {
    const text = await readText(join(root, source));
    const spec = text?.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#"));
    if (spec !== undefined) return { source, spec };
  }
  const pkg = await readText(join(root, "package.json"));
  if (pkg === null) return null;
  try {
    const node = (JSON.parse(pkg) as { engines?: { node?: unknown } }).engines?.node;
    return typeof node === "string" && node.trim() !== "" ? { source: "engines.node", spec: node.trim() } : null;
  } catch {
    return null;
  }
};

const majorOf = (v: string): number | null => {
  const m = /^v?(\d+)(?:\.(?:\d+|x|\*))?(?:\.(?:\d+|x|\*))?(?:-[0-9A-Za-z.-]+)?$/.exec(v);
  return m === null ? null : Number(m[1]);
};

/** One comparator (`>=20`, `^20.1`, `20.x`) against a major; null when it is not one this reads. */
const comparatorHolds = (c: string, major: number): boolean | null => {
  const m = /^(>=|<=|>|<|\^|~|=)?\s*(.+)$/.exec(c);
  if (m === null) return null;
  const want = majorOf(m[2] ?? "");
  if (want === null) return null;
  switch (m[1]) {
    case ">=":
    case ">":
      return major >= want;
    case "<":
      return major < want || (major === want && /\.\d*[1-9]/.test(m[2] ?? ""));
    case "<=":
      return major <= want;
    default:
      return major === want;
  }
};

/**
 * Whether Node `major` is what `spec` asks for, at the major's grain: true, false, or null when the
 * spec is not one this reads (an alias, a hyphen range).
 */
export const nodeMajorSatisfies = (spec: string, major: number): boolean | null => {
  const alternatives = spec.split("||").map((a) => a.trim()).filter((a) => a !== "");
  if (alternatives.length === 0) return null;
  let any = false;
  for (const alt of alternatives) {
    if (alt.includes(" - ")) return null;
    const parts = alt.replace(/([<>=^~])\s+/g, "$1").split(/\s+/);
    let all = true;
    for (const part of parts) {
      const holds = comparatorHolds(part, major);
      if (holds === null) return null;
      all &&= holds;
    }
    any ||= all;
  }
  return any;
};

/** The hint's words, or null when the board's Node is what the project asks for (or unknown). */
export const nodeMismatchHint = (want: NodeWant | null, boardNode: string | null): string | null => {
  if (want === null || boardNode === null) return null;
  const major = majorOf(boardNode.trim());
  if (major === null) return null;
  if (nodeMajorSatisfies(want.spec, major) !== false) return null;
  return (
    `Hint: the board ran Node ${boardNode.trim().replace(/^v/, "")}, and the project asks for ${want.spec} (${want.source}). ` +
    "A Node this far from the project's is a likely cause (Node 25 and later, for one, have a global localStorage that breaks jsdom tests). " +
    "Put the project's Node first on the owner's login-shell PATH, then Retry."
  );
};

/** The version of `node` on the PATH (`v26.8.0`), or null when it does not run. */
export const pathNodeVersion = (env: NodeJS.ProcessEnv = process.env): Promise<string | null> =>
  new Promise((resolve) => {
    execFile("node", ["--version"], { env, timeout: 10_000 }, (error, stdout) => {
      const v = String(stdout).trim().split("\n").pop()?.trim() ?? "";
      resolve(error === null && /^v?\d+\./.test(v) ? v : null);
    });
  });

/** The hint for a check that failed in the tree at `root`, or null. Never throws. */
export const nodeHintFor = async (root: string): Promise<string | null> => {
  try {
    const want = await readNodeWant(root);
    if (want === null) return null;
    return nodeMismatchHint(want, await pathNodeVersion());
  } catch {
    return null;
  }
};
