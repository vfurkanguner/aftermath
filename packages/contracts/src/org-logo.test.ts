import { describe, expect, test } from "vite-plus/test";
import { ORG_LOGO_MAX_BYTES, logoBytesMatch, orgLogoProblem, parseOrgLogoDataUrl } from "./org-logo.js";
import { inviteLinkToken } from "./teams.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe("org logo", () => {
  test("accepts a PNG whose bytes are a PNG", () => {
    expect(orgLogoProblem("image/png", PNG)).toBeNull();
    expect(parseOrgLogoDataUrl(`data:image/png;base64,${PNG}`)).toEqual({ type: "image/png", data: PNG });
  });
  test("checks the bytes against the type", () => {
    expect(orgLogoProblem("image/jpeg", PNG)).not.toBeNull();
    expect(logoBytesMatch("image/jpeg", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    const webp = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
    expect(orgLogoProblem("image/webp", b64(webp))).toBeNull();
  });
  test("refuses SVG, GIF, bad base64, empty and oversized logos", () => {
    expect(orgLogoProblem("image/svg+xml", btoa("<svg/>"))).not.toBeNull();
    expect(orgLogoProblem("image/gif", btoa("GIF89a"))).not.toBeNull();
    expect(orgLogoProblem("image/png", "not base64!")).not.toBeNull();
    expect(orgLogoProblem("image/png", "")).not.toBeNull();
    const big = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) + "\u0000".repeat(ORG_LOGO_MAX_BYTES));
    expect(orgLogoProblem("image/png", big)).not.toBeNull();
    expect(parseOrgLogoDataUrl(`data:image/svg+xml;base64,${btoa("<svg/>")}`)).toBeNull();
    expect(parseOrgLogoDataUrl("https://example.com/logo.png")).toBeNull();
  });
});

describe("invite link token", () => {
  const token = `l-${"a".repeat(16)}.${"B".repeat(32)}`;
  test("reads the token from a pasted link or the token alone", () => {
    expect(inviteLinkToken(token)).toBe(token);
    expect(inviteLinkToken(`  https://auth.getaftermath.co/join/${token}  `)).toBe(token);
    expect(inviteLinkToken(`https://auth.getaftermath.co/join/${token}?x=1`)).toBe(token);
  });
  test("refuses anything else", () => {
    expect(inviteLinkToken("https://auth.getaftermath.co/join/../../cloud")).toBeNull();
    expect(inviteLinkToken(`https://auth.getaftermath.co/other/${token}`)).toBeNull();
    expect(inviteLinkToken("l-short.x")).toBeNull();
    expect(inviteLinkToken("")).toBeNull();
  });
});
