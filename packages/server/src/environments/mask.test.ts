import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, expect, test } from "vite-plus/test";
import { MASK, maskSecrets, maskSecretsDeep } from "./environment.js";
import { maskSecretFiles } from "./mask-files.js";

/*
 * AFT-615: a secret reached a fix agent in encoded form (a basic-auth header, a URL-encoded DSN)
 * or in the files a failing suite left in the worktree (error-context.md, records).
 */

const SECRET = "sk_live_51HxQ+pw/=x";
const dir = mkdtempSync(join(tmpdir(), "aft615-mask-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a secret's base64 at any offset (a basic-auth header) and its URL-encoded form are masked", () => {
  for (const user of ["a", "ab", "abc", "app-user"]) {
    const header = `Authorization: Basic ${Buffer.from(`${user}:${SECRET}`).toString("base64")}`;
    const masked = maskSecrets(header, [SECRET]);
    expect(masked).toContain(MASK);
    // What is left cannot give the secret back.
    const left = masked.replace("Authorization: Basic ", "").split(MASK).join("");
    expect(Buffer.from(left, "base64").toString("utf8")).not.toContain(SECRET.slice(0, 8));
  }
  const url = `postgres://app:${encodeURIComponent(SECRET)}@db/app`;
  expect(maskSecrets(url, [SECRET])).toBe(`postgres://app:${MASK}@db/app`);
  const urlSafe = Buffer.from(SECRET).toString("base64url");
  expect(maskSecretsDeep({ m: `token ${urlSafe}` }, [SECRET]).m).toContain(MASK);
  // Plain text without the secret is left alone.
  expect(maskSecrets("all good here", [SECRET])).toBe("all good here");
});

test("the text a suite left on disk is masked in place; binary files are left", async () => {
  const out = join(dir, "test-results", "spec-1");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "error-context.md"), `expected ${SECRET} to equal x\n`);
  writeFileSync(join(out, "records.jsonl"), `{"msg":"${Buffer.from(`u:${SECRET}`).toString("base64")}"}\n`);
  writeFileSync(join(out, "shot.png"), SECRET);
  const changed = await Effect.runPromise(maskSecretFiles([join(dir, "test-results"), join(dir, "missing")], [SECRET]));
  expect(changed).toBe(2);
  expect(readFileSync(join(out, "error-context.md"), "utf8")).toBe(`expected ${MASK} to equal x\n`);
  expect(readFileSync(join(out, "records.jsonl"), "utf8")).toContain(MASK);
  expect(readFileSync(join(out, "shot.png"), "utf8")).toBe(SECRET);
  expect(await Effect.runPromise(maskSecretFiles([out], []))).toBe(0);
});
