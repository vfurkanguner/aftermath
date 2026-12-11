import { describe, expect, it } from "vite-plus/test";
import { openArgs } from "./media.js";

describe("OpenAttachment's opener", () => {
  it("opens an inert file in its default app, or reveals it when asked", () => {
    expect(openArgs("/data/attachments/t1/a.pdf", false)).toEqual(["/data/attachments/t1/a.pdf"]);
    expect(openArgs("/data/attachments/t1/a.pdf", true)).toEqual(["-R", "/data/attachments/t1/a.pdf"]);
  });

  it("only ever reveals an archive, so nothing is extracted into the attachments store", () => {
    for (const ext of ["zip", "gz", "tgz", "tar", "bz2", "xz", "7z", "zst", "ZIP"]) {
      expect(openArgs(`/data/attachments/t1/a.${ext}`, false)).toEqual(["-R", `/data/attachments/t1/a.${ext}`]);
    }
  });
});
