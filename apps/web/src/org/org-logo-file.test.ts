import { describe, expect, it } from "vite-plus/test";
import { LOGO_COPY, dataUrlBytes, pickProblem, squareCrop } from "./org-logo-file";

describe("org logo file (P8c)", () => {
  it("crops the centred square", () => {
    expect(squareCrop(400, 200)).toEqual({ x: 100, y: 0, side: 200 });
    expect(squareCrop(120, 300)).toEqual({ x: 0, y: 90, side: 120 });
    expect(squareCrop(64, 64)).toEqual({ x: 0, y: 0, side: 64 });
  });
  it("takes raster images only, up to 10 MB", () => {
    expect(pickProblem({ type: "image/png", size: 1000 })).toBeNull();
    expect(pickProblem({ type: "image/gif", size: 1000 })).toBeNull();
    expect(pickProblem({ type: "image/svg+xml", size: 100 })).toBe(LOGO_COPY.wrongType);
    expect(pickProblem({ type: "application/pdf", size: 100 })).toBe(LOGO_COPY.wrongType);
    expect(pickProblem({ type: "image/jpeg", size: 11 * 1024 * 1024 })).toBe(LOGO_COPY.tooLarge);
  });
  it("counts a data URL's bytes", () => {
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abcd")}`)).toBe(4);
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abcde")}`)).toBe(5);
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abcdef")}`)).toBe(6);
  });
});
