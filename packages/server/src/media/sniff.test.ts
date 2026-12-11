import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_DEFAULTS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { inlineFor, secretsIn } from "./attachment-store.js";
import { classifyHead, looksLikeText, pdfPageCount, safeExtension } from "./sniff.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const pdf = (pages: number): Buffer =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count ${pages} >> endobj\n` +
      Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n`).join("") +
      "trailer << /Root 1 0 R >>\n%%EOF\n",
    "latin1",
  );
// A minimal zip: an empty archive's end-of-central-directory record behind a local header.
const ZIP = Buffer.concat([Buffer.from("504b0304140000000000", "hex"), Buffer.alloc(40)]);

describe("classifyHead", () => {
  it("keeps media as image or video", async () => {
    expect(await classifyHead(PNG, "x.bin", false)).toEqual({ kind: "image", mime: "image/png", ext: "png" });
  });
  it("names a PDF by its bytes, whatever its name", async () => {
    expect(await classifyHead(pdf(2), "notes.txt", false)).toEqual({ kind: "pdf", mime: "application/pdf", ext: "pdf" });
  });
  it("sniffs text by content and keeps the name's extension", async () => {
    expect(await classifyHead(Buffer.from('{"a": 1}\n'), "data.json", false)).toEqual({ kind: "text", mime: "application/json", ext: "json" });
    expect(await classifyHead(Buffer.from("plain words"), "README", false)).toEqual({ kind: "text", mime: "text/plain", ext: "txt" });
    // A text file with a binary-looking name is still text.
    expect((await classifyHead(Buffer.from("a,b\n1,2\n"), "export.dat", false)).kind).toBe("text");
  });
  it("calls archives and binaries files", async () => {
    expect((await classifyHead(ZIP, "a.zip", false)).kind).toBe("file");
    const binary = await classifyHead(Buffer.from([0, 1, 2, 3, 255, 0, 7]), "blob.weird", false);
    expect(binary).toEqual({ kind: "file", mime: "application/octet-stream", ext: "bin" });
    expect((await classifyHead(Buffer.from([0, 1, 2]), "noext", false)).ext).toBe("bin");
  });
  it("stores only inert extensions, so Open never runs a file", async () => {
    expect((await classifyHead(Buffer.from("echo hi\n"), "run.command", false)).ext).toBe("txt");
    expect((await classifyHead(Buffer.from("<html></html>"), "page.html", false)).ext).toBe("txt");
    expect((await classifyHead(Buffer.from("<plist/>"), "x.terminal", false)).ext).toBe("txt");
    expect((await classifyHead(Buffer.from([0, 1, 2]), "x.jar", false)).ext).toBe("bin");
    expect((await classifyHead(ZIP, "a.zip", false)).ext).toBe("zip");
    expect((await classifyHead(Buffer.from("a,b\n"), "t.csv", false)).ext).toBe("csv");
  });
  it("never trusts a name's extension with path characters", () => {
    expect(safeExtension("a.tar.gz")).toBe("gz");
    expect(safeExtension("a./../x")).toBe("");
    expect(safeExtension(".env")).toBe("");
  });
});

describe("looksLikeText", () => {
  it("accepts UTF-8 and ANSI escapes, refuses NULs and invalid UTF-8", () => {
    expect(looksLikeText(Buffer.from("héllo \u001b[31mred\u001b[0m\n"), false)).toBe(true);
    expect(looksLikeText(Buffer.from([104, 0, 105]), false)).toBe(false);
    expect(looksLikeText(Buffer.from([0xff, 0xfe, 0x41]), false)).toBe(false);
    expect(looksLikeText(new Uint8Array(0), false)).toBe(true);
  });
  it("forgives a sequence cut by the end of a head, only when cut", () => {
    const cut = Buffer.from("aé").subarray(0, 2);
    expect(looksLikeText(cut, true)).toBe(true);
    expect(looksLikeText(cut, false)).toBe(false);
  });
});

describe("pdfPageCount", () => {
  it("counts page objects and the page tree's count", () => {
    expect(pdfPageCount(pdf(3))).toBe(3);
    expect(pdfPageCount(Buffer.from("%PDF-1.7 compressed"))).toBe(0);
  });
  it("never counts an outline's bookmarks as pages", () => {
    const outline = Buffer.concat([pdf(10), Buffer.from("9 0 obj << /Type /Outlines /First 10 0 R /Count 150 >> endobj\n", "latin1")]);
    expect(pdfPageCount(outline)).toBe(10);
  });
  it("reads a page tree node's /Count past a nested /Resources dictionary, before or after /Type", () => {
    // Page objects in compressed object streams: only the tree's /Count tells the pages.
    const after = Buffer.from("%PDF-1.7\n2 0 obj << /Type /Pages /Resources << /Font 5 0 R >> /Kids [3 0 R] /Count 120 >> endobj\n", "latin1");
    const before = Buffer.from("%PDF-1.7\n2 0 obj << /Resources << /Font << /F1 6 0 R >> >> /Type /Pages /Kids [3 0 R] /Count 120 >> endobj\n", "latin1");
    expect(pdfPageCount(after)).toBe(120);
    expect(pdfPageCount(before)).toBe(120);
    // A /Count inside the nested dictionary is not the node's.
    const nested = Buffer.from("%PDF-1.7\n2 0 obj << /Type /Pages /Resources << /Count 999 >> /Count 4 >> endobj\n", "latin1");
    expect(pdfPageCount(nested)).toBe(4);
  });
});

describe("inlineFor", () => {
  const dir = mkdtempSync(join(tmpdir(), "inline-for-"));
  const file = (name: string, bytes: Buffer): string => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  it("inlines text within the cap and whose whole content is text", async () => {
    const ok = file("a.json", Buffer.from('{"a":1}'));
    expect(await inlineFor("text", 7, ok, ATTACHMENT_DEFAULTS)).toBe(true);
    expect(await inlineFor("text", 7, ok, { ...ATTACHMENT_DEFAULTS, textInlineMaxBytes: 6 })).toBe(false);
    const late = file("late.log", Buffer.concat([Buffer.from("text".repeat(2000)), Buffer.from([0])]));
    expect(await inlineFor("text", 8001, late, ATTACHMENT_DEFAULTS)).toBe(false);
  });
  it("sends a PDF as a document within the page limit only", async () => {
    expect(await inlineFor("pdf", 100, file("small.pdf", pdf(2)), ATTACHMENT_DEFAULTS)).toBe(true);
    expect(await inlineFor("pdf", 100, file("long.pdf", pdf(101)), ATTACHMENT_DEFAULTS)).toBe(false);
  });
  it("never inlines a video or a file, and a missing file goes as a path", async () => {
    expect(await inlineFor("video", 1, join(dir, "none"), ATTACHMENT_DEFAULTS)).toBe(false);
    expect(await inlineFor("file", 1, join(dir, "none"), ATTACHMENT_DEFAULTS)).toBe(false);
    expect(await inlineFor("text", 1, join(dir, "none"), ATTACHMENT_DEFAULTS)).toBe(false);
    expect(await inlineFor("image", 1, join(dir, "none"), ATTACHMENT_DEFAULTS)).toBe(true);
  });
});

describe("secretsIn", () => {
  it("reports masked secrets once each, never the value", () => {
    const key = `sk-ant-api03-${"a".repeat(90)}`;
    const hits = secretsIn(`token=${key}\nagain=${key}\n`);
    expect(hits.length).toBe(1);
    expect(JSON.stringify(hits)).not.toContain(key);
    expect(secretsIn("nothing here")).toEqual([]);
  });
});
