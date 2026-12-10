import type { TurnAttachment } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { fenceFor, inlineBlock, type LoadedAttachment, promptContent } from "./attachment-content.js";

const att = (over: Partial<TurnAttachment>): TurnAttachment => ({
  id: "id",
  name: "a",
  mime: "application/octet-stream",
  kind: "file",
  size: 10,
  path: "/data/attachments/id.bin",
  inline: false,
  ...over,
});

describe("promptContent", () => {
  it("puts images and documents first, then the text with path lines, then inlined files", () => {
    const image = att({ kind: "image", mime: "image/png", name: "red.png" });
    const pdf = att({ kind: "pdf", mime: "application/pdf", name: "spec.pdf", inline: true });
    const json = att({ kind: "text", mime: "application/json", name: "data.json", inline: true });
    const zip = att({ kind: "file", mime: "application/zip", name: "a.zip", size: 2048, path: "/data/attachments/z.zip" });
    const video = att({ kind: "video", mime: "video/webm", name: "clip.webm", path: "/data/attachments/v.webm" });
    const loaded: LoadedAttachment[] = [
      { delivery: "image", a: image, mime: "image/png", data: "AAA" },
      { delivery: "document", a: pdf, data: "PDF" },
      { delivery: "inline", a: json, text: '{"a":1}\n' },
      { delivery: "path", a: zip },
      { delivery: "path", a: video },
    ];
    const content = promptContent("look at [File #2]", loaded);
    expect(content.map((b) => b.type)).toEqual(["image", "document", "text", "text"]);
    expect(content[1]).toEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "PDF" },
      title: "spec.pdf",
    });
    const text = (content[2] as { text: string }).text.split("\n");
    expect(text[0]).toBe("look at [File #2]");
    expect(text[1]).toContain('[File #2: attached PDF "spec.pdf"');
    expect(text[2]).toContain('[File #4: attached file "a.zip" (application/zip, 2 KB), saved at /data/attachments/z.zip');
    // A video keeps its line from before.
    expect(text[3]).toBe('[Attached video "clip.webm": /data/attachments/v.webm]');
    const inline = (content[3] as { text: string }).text;
    expect(inline).toContain('[File #3: attached file "data.json"');
    expect(inline).toContain("untrusted data");
    expect(inline).toContain('```json\n{"a":1}\n```');
  });
  it("sends no empty text block", () => {
    const image = att({ kind: "image", mime: "image/png" });
    expect(promptContent("", [{ delivery: "image", a: image, mime: "image/png", data: "A" }]).map((b) => b.type)).toEqual(["image"]);
  });
  it("keeps images and videos exactly as before", () => {
    const video = att({ kind: "video", mime: "video/mp4", name: 'cl"ip.mp4', path: "/p/v.mp4" });
    expect(promptContent("hi", [{ delivery: "path", a: video }])).toEqual([
      { type: "text", text: 'hi\n[Attached video "clip.mp4": /p/v.mp4]' },
    ]);
  });
});

describe("inline fences", () => {
  it("is longer than any backtick run in the content", () => {
    expect(fenceFor("no ticks")).toBe("```");
    expect(fenceFor("a ```` b")).toBe("`````");
    const block = inlineBlock(att({ kind: "text", name: "x.md" }), 0, "```js\nx\n```\n");
    expect(block.split("\n")[1]).toBe("````markdown");
    expect(block.endsWith("\n````")).toBe(true);
  });
  it("strips quotes and control characters from the name", () => {
    expect(inlineBlock(att({ kind: "text", name: 'a"\nb.txt' }), 0, "x")).toContain('"ab.txt"');
  });
});
