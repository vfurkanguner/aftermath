import { describe, expect, it } from "vite-plus/test";
import {
  ATTACHMENT_DEFAULTS,
  IMAGE_MAX_BYTES,
  PDF_DOCUMENT_THREAD_BYTES,
  TEXT_INLINE_TURN_BYTES,
  VIDEO_MAX_BYTES,
  attachmentMaxBytes,
  declaredKindOf,
  isTextName,
  planAttachmentDelivery,
  textLanguageOf,
} from "./media.js";

describe("declaredKindOf", () => {
  it("keeps the media allow-list as image and video", () => {
    expect(declaredKindOf("image/png", "a.png")).toBe("image");
    expect(declaredKindOf("video/webm", "a.webm")).toBe("video");
  });
  it("names a PDF by mime or extension", () => {
    expect(declaredKindOf("application/pdf", "doc")).toBe("pdf");
    expect(declaredKindOf("", "Report.PDF")).toBe("pdf");
  });
  it("names text by mime or by a text extension or file name", () => {
    expect(declaredKindOf("application/json", "x")).toBe("text");
    expect(declaredKindOf("text/csv", "x")).toBe("text");
    expect(declaredKindOf("", "server.log")).toBe("text");
    expect(declaredKindOf("", "main.rs")).toBe("text");
    expect(declaredKindOf("", "Dockerfile")).toBe("text");
  });
  it("treats media outside the allow-list and everything else as a file", () => {
    expect(declaredKindOf("video/quicktime", "clip.mov")).toBe("file");
    expect(declaredKindOf("image/heic", "a.heic")).toBe("file");
    expect(declaredKindOf("application/zip", "a.zip")).toBe("file");
    expect(declaredKindOf("", "noext")).toBe("file");
  });
});

describe("attachmentMaxBytes", () => {
  it("fixes images and videos and reads the owner's caps for the rest", () => {
    const prefs = { pdfMaxBytes: 10, textInlineMaxBytes: 20, fileMaxBytes: 30 };
    expect(attachmentMaxBytes("image", prefs)).toBe(IMAGE_MAX_BYTES);
    expect(attachmentMaxBytes("video", prefs)).toBe(VIDEO_MAX_BYTES);
    expect(attachmentMaxBytes("pdf", prefs)).toBe(10);
    // Text past the inline cap still uploads (it goes as a path): its cap is the file cap.
    expect(attachmentMaxBytes("text", prefs)).toBe(30);
    expect(attachmentMaxBytes("file", prefs)).toBe(30);
  });
  it("has the card's defaults", () => {
    expect(ATTACHMENT_DEFAULTS).toEqual({ pdfMaxBytes: 25 * 1024 * 1024, textInlineMaxBytes: 2 * 1024 * 1024, fileMaxBytes: 100 * 1024 * 1024 });
  });
});

describe("textLanguageOf", () => {
  it("picks a fence language by extension or name, else none", () => {
    expect(textLanguageOf("a.json")).toBe("json");
    expect(textLanguageOf("a.TS")).toBe("typescript");
    expect(textLanguageOf("Makefile")).toBe("makefile");
    expect(textLanguageOf("a.log")).toBe("");
    expect(textLanguageOf("a.weird")).toBe("");
    expect(isTextName("a.weird")).toBe(false);
  });
});

describe("planAttachmentDelivery", () => {
  it("hands each kind over in its form", () => {
    expect(
      planAttachmentDelivery([
        { kind: "image", size: 1, inline: true },
        { kind: "video", size: 1, inline: false },
        { kind: "pdf", size: 1, inline: true },
        { kind: "pdf", size: 1, inline: false },
        { kind: "text", size: 1, inline: true },
        { kind: "text", size: 1, inline: false },
        { kind: "file", size: 1, inline: false },
      ]),
    ).toEqual(["image", "path", "document", "path", "inline", "path", "path"]);
  });
  it("shares one document budget per turn, first come first served", () => {
    const half = PDF_DOCUMENT_THREAD_BYTES / 2;
    expect(
      planAttachmentDelivery([
        { kind: "pdf", size: half, inline: true },
        { kind: "pdf", size: half + 1, inline: true },
        { kind: "pdf", size: half, inline: true },
      ]),
    ).toEqual(["document", "path", "document"]);
  });
  it("shares one inline text budget per turn, first come first served", () => {
    const half = TEXT_INLINE_TURN_BYTES / 2;
    expect(
      planAttachmentDelivery([
        { kind: "text", size: half, inline: true },
        { kind: "text", size: half + 1, inline: true },
        { kind: "text", size: half, inline: true },
        { kind: "text", size: 1, inline: true },
      ]),
    ).toEqual(["inline", "path", "inline", "path"]);
  });
});
