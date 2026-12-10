import { describe, expect, it } from "vite-plus/test";
import { fileIconOf, formatBytes } from "./attachment-kind";
import { rejectionCopy, secretWarning } from "./attachments";

describe("fileIconOf", () => {
  it("draws each kind with its file icon", () => {
    expect(fileIconOf("image", "a.png")).toBe("fileImage");
    expect(fileIconOf("video", "a.webm")).toBe("fileVideo");
    expect(fileIconOf("pdf", "a.pdf")).toBe("filePdf");
    expect(fileIconOf("text", "a.json")).toBe("fileData");
    expect(fileIconOf("text", "a.ts")).toBe("fileCode");
    expect(fileIconOf("text", "server.log")).toBe("fileText");
    expect(fileIconOf("text", ".env")).toBe("fileConfig");
    expect(fileIconOf("file", "a.zip")).toBe("fileZip");
    expect(fileIconOf("file", "a.xlsx")).toBe("file");
    expect(fileIconOf(null, "x")).toBe("file");
  });
});

describe("formatBytes", () => {
  it("shows bytes, KB and MB", () => {
    expect(formatBytes(12)).toBe("12 B");
    expect(formatBytes(3_482)).toBe("3.4 KB");
    expect(formatBytes(26_214_400)).toBe("25 MB");
    expect(formatBytes(2_097_152)).toBe("2 MB");
  });
});

describe("rejectionCopy", () => {
  it("keeps the image and video copy", () => {
    expect(rejectionCopy("too-large", "image", "")).toBe("Too large — images up to 3.75 MB");
    expect(rejectionCopy("too-large", "video", "")).toBe("Too large — videos up to 100 MB");
  });
  it("names the cap the server reported for any other kind", () => {
    expect(rejectionCopy("too-large", "pdf", "", 26_214_400)).toBe("Too large — PDFs up to 25 MB");
    expect(rejectionCopy("too-large", "file", "", 104_857_600)).toBe("Too large — files up to 100 MB");
    expect(rejectionCopy("too-large", "text", "", 104_857_600)).toBe("Too large — text files up to 100 MB");
    // No judged kind: the declared one, from the file's type and name.
    expect(rejectionCopy("too-large", null, "", 1_048_576, "a.pdf")).toBe("Too large — PDFs up to 1 MB");
  });
});

describe("secretWarning", () => {
  it("names the file and the masked secrets only", () => {
    expect(secretWarning({ name: ".env", secrets: [{ kind: "Anthropic API key", masked: "sk-a…" }] })).toBe(
      ".env looks like it holds a secret (Anthropic API key sk-a…)",
    );
  });
});
