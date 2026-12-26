import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { downloadModel } from "./whisper-download.js";
import { MODEL_FILES, type ModelFile } from "./whisper-files.js";

const CONTENT: Record<string, string> = { "/a.bin": "first file", "/deep/b.bin": "second file" };
let server: Server;
let base = "";
let folder = "";
let asked: string[] = [];

beforeEach(async () => {
  asked = [];
  folder = mkdtempSync(path.join(tmpdir(), "aftermath-whisper-"));
  server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const body = CONTENT[req.url ?? ""];
    if (req.url === "/slow.bin") {
      res.write("some");
      return;
    }
    res.statusCode = body === undefined ? 404 : 200;
    res.end(body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(folder, { recursive: true, force: true });
});

const file = (at: string, content = CONTENT[at] ?? ""): ModelFile => ({
  path: at.slice(1),
  url: `${base}${at}`,
  size: Buffer.byteLength(content),
  sha256: createHash("sha256").update(content).digest("hex"),
});
const run = (files: readonly ModelFile[], signal = new AbortController().signal, onProgress: (n: number) => void = () => undefined) =>
  downloadModel(folder, files, { fetcher: fetch, signal, onProgress });

test("every file lands in its place, with the bytes counted", async () => {
  const progress: number[] = [];
  await run([file("/a.bin"), file("/deep/b.bin")], undefined, (n) => progress.push(n));
  expect(readFileSync(path.join(folder, "deep/b.bin"), "utf8")).toBe("second file");
  expect(progress.at(-1)).toBe(21);
});

test("a second run keeps what is right and replaces what isn't", async () => {
  await run([file("/a.bin"), file("/deep/b.bin")]);
  writeFileSync(path.join(folder, "a.bin"), "FIRST file");
  asked = [];
  await run([file("/a.bin"), file("/deep/b.bin")]);
  expect(asked).toEqual(["/a.bin"]);
  expect(readFileSync(path.join(folder, "a.bin"), "utf8")).toBe("first file");
});

test("a file that isn't the pinned one is refused and not kept", async () => {
  await expect(run([{ ...file("/a.bin"), sha256: "0".repeat(64) }])).rejects.toMatchObject({ reason: "check" });
  await expect(run([{ ...file("/a.bin"), size: 3 }])).rejects.toMatchObject({ reason: "check" });
  expect(existsSync(path.join(folder, "a.bin"))).toBe(false);
  expect(existsSync(path.join(folder, "a.bin.part"))).toBe(false);
});

test("a missing file and a stop are failures of the network", async () => {
  await expect(run([file("/gone.bin", "x")])).rejects.toMatchObject({ reason: "network" });
  const stop = new AbortController();
  const slow = run([file("/slow.bin", "something long")], stop.signal);
  setTimeout(() => stop.abort(), 50);
  await expect(slow).rejects.toMatchObject({ reason: "network" });
  expect(existsSync(path.join(folder, "slow.bin.part"))).toBe(false);
});

test("the pinned list: safe paths, one each, from pinned commits", () => {
  expect(new Set(MODEL_FILES.map((f) => f.path)).size).toBe(MODEL_FILES.length);
  for (const f of MODEL_FILES) {
    expect(f.path).toMatch(/^[A-Za-z][\w.]*(\/[\w.]+)*$/);
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(f.url).toMatch(/^https:\/\/huggingface\.co\/.+\/resolve\/[0-9a-f]{40}\//);
  }
});
