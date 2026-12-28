import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type Account, bundleProblem, isMovePartName, isSessionRel, type ThreadBundleV1 } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { AccountServiceShape } from "../accounts/account-service.js";
import { appendAt, verifyPart } from "./staging.js";
import { accountNamed } from "../accounts/named-account.js";
import { remapIds } from "./target.js";

/*
 * Thread move, the pieces that guard an untrusted bundle and a resumable transfer: the manifest's
 * own checks (part names, session paths, references), the staging's append-at-offset and hash
 * check, the attachment id remap and the account match.
 */

const SID = "4b0c6a2e-0d5c-4b8e-9d0a-7c1e2f3a4b5c";
const HASH = "a".repeat(64);
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aftermath-move-units-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bundle = (over: Partial<ThreadBundleV1> = {}): ThreadBundleV1 => ({
  version: 1,
  moveId: "0f1e2d3c-4b5a-4968-8776-655443322110",
  createdAt: "2026-12-07T00:00:00.000Z",
  source: { name: "A", hostId: null },
  repo: { rootCommits: [], originUrl: null, name: "repo" },
  git: null,
  threads: [
    {
      id: "t1",
      title: "t",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      sandbox: "on",
      alwaysAllowedTools: [],
      sessionId: SID,
      accountName: null,
      accountIsDefault: true,
      parentId: null,
      hidden: false,
      pinned: false,
      origin: null,
      createdAt: "x",
      updatedAt: "x",
      messagesPart: "messages-0",
      messageCount: 0,
    },
  ],
  card: null,
  attachments: [],
  sessions: [{ sessionId: SID, files: [{ rel: `${SID}.jsonl`, part: "session-0" }] }],
  parts: [
    { name: "messages-0", size: 0, sha256: HASH },
    { name: "session-0", size: 0, sha256: HASH },
  ],
  ...over,
});

test("part names: only the four shapes, nothing path-like", () => {
  for (const ok of ["repo.bundle", `att-${HASH}`, "session-12", "messages-3"]) expect(isMovePartName(ok)).toBe(true);
  for (const bad of ["../repo.bundle", "repo.bundle/x", "att-xyz", "session-", "messages-12345", "manifest.json", "session-1/../../x", ""]) {
    expect(isMovePartName(bad)).toBe(false);
  }
});

test("session paths: relative, under the session id, no dot segments", () => {
  expect(isSessionRel(`${SID}.jsonl`, SID)).toBe(true);
  expect(isSessionRel(`${SID}/subagents/agent-1.jsonl`, SID)).toBe(true);
  for (const bad of [`/${SID}.jsonl`, `${SID}/../x`, `${SID}/./x`, "other.jsonl", `other/${SID}.jsonl`, `${SID}//x`, `${SID}/a/b/c/d/e/f/g/h/i`]) {
    expect(isSessionRel(bad, SID)).toBe(false);
  }
  expect(isSessionRel("x.jsonl", "../x")).toBe(false);
});

test("the manifest's own consistency is checked", () => {
  expect(bundleProblem(bundle())).toBeNull();
  expect(bundleProblem(bundle({ parts: [...bundle().parts, { name: "messages-0", size: 0, sha256: HASH }] }))).toBe("duplicate part");
  expect(bundleProblem(bundle({ parts: [{ name: "session-0", size: 0, sha256: HASH }] }))).toBe("missing messages part");
  expect(bundleProblem(bundle({ threads: [] }))).toBe("no thread");
  const first = bundle().threads[0]!;
  expect(bundleProblem(bundle({ threads: [{ ...first, parentId: "x" }] }))).toBe("first thread is not a root");
  expect(bundleProblem(bundle({ threads: [first, { ...first, id: "t2", parentId: "elsewhere" }] }))).toBe("parent outside the bundle");
  expect(bundleProblem(bundle({ sessions: [{ sessionId: SID, files: [{ rel: `${SID}/../../etc/x`, part: "session-0" }] }] }))).toBe("unsafe session path");
  expect(bundleProblem(bundle({ sessions: [{ sessionId: SID, files: [{ rel: `${SID}.jsonl`, part: "session-9" }] }] }))).toBe("missing session part");
  expect(bundleProblem(bundle({ git: { slug: "../x", baseSha: "a".repeat(40), tipSha: "a".repeat(40), wipSha: null, bundlePart: null, origin: "chat", baseDirty: false } }))).toBe("unsafe slug");
  expect(bundleProblem(bundle({ git: { slug: "ok", baseSha: "a".repeat(40), tipSha: "a".repeat(40), wipSha: null, bundlePart: "repo.bundle", origin: "chat", baseDirty: false } }))).toBe("missing git part");
});

test("staging: a part grows only at its end, never past its size; a short source keeps what it sent", async () => {
  const path = join(dir, "part");
  expect(await appendAt(path, 0, 10, Readable.from([Buffer.from("hello")]))).toEqual({ ok: true, size: 5 });
  // Resume at the bytes on disk; a wrong offset changes nothing.
  expect(await appendAt(path, 3, 10, Readable.from([Buffer.from("zz")]))).toEqual({ ok: false, size: 5, why: "offset" });
  expect(await appendAt(path, 5, 10, Readable.from([Buffer.from("world!!")]))).toEqual({ ok: false, size: 5, why: "too-large" });
  expect(await appendAt(path, 5, 10, Readable.from([Buffer.from("world")]))).toEqual({ ok: true, size: 10 });
  expect(readFileSync(path, "utf8")).toBe("helloworld");
});

test("staging: a complete part with the wrong hash is deleted; a short one is left to resume", async () => {
  const path = join(dir, "part");
  writeFileSync(path, "hello");
  const sha = createHash("sha256").update("hello").digest("hex");
  expect(await verifyPart(path, 10, sha)).toBe("short");
  expect(await verifyPart(path, 5, sha)).toBe("ok");
  expect(await verifyPart(path, 5, HASH)).toBe("bad");
  expect(await appendAt(path, 0, 5, Readable.from([Buffer.from("hello")]))).toEqual({ ok: true, size: 5 });
});

test("attachment ids are remapped wherever a string equals one, and nowhere else", () => {
  const ids = new Map([["old-1", "new-1"]]);
  const body = { type: "user-message", text: "old-1 stays in text", attachments: [{ id: "old-1", name: "old-1x" }], nested: { list: ["old-1", 3, null] } };
  expect(remapIds(body, ids)).toEqual({ type: "user-message", text: "old-1 stays in text", attachments: [{ id: "new-1", name: "old-1x" }], nested: { list: ["new-1", 3, null] } });
});

test("the account: the same name here, else the default", async () => {
  const make = (id: string, name: string, kind = "claude") => ({ id, kind, name, configDir: null }) as unknown as Account;
  const all = [make("claude-default", "Claude (default)"), make("acc-w", "Work"), make("acc-x", "Other", "codex")];
  const accounts = { list: () => Effect.succeed(all), defaultFor: () => Effect.succeed(all[0]!) } as unknown as AccountServiceShape;
  expect((await Effect.runPromise(accountNamed(accounts, "claude", "Work"))).id).toBe("acc-w");
  expect((await Effect.runPromise(accountNamed(accounts, "claude", "Missing"))).id).toBe("claude-default");
  expect((await Effect.runPromise(accountNamed(accounts, "claude", "Other"))).id).toBe("claude-default");
  expect((await Effect.runPromise(accountNamed(accounts, "claude", null))).id).toBe("claude-default");
});
