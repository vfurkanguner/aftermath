import { keyHostOf, keyOnlyReads, keySecretProblem } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { addressOf, authHeader, without } from "./keys.js";

describe("a key's address", () => {
  it("is read from what was pasted, and is never an IP, a port or a lone name", () => {
    expect(keyHostOf(" https://API.Stripe.com/v1/charges ")).toBe("api.stripe.com");
    for (const bad of ["localhost", "127.0.0.1", "10.0.0.1", "[::1]", "api.stripe.com:8080", "http://api.stripe.com", "a@b.com", "*.stripe.com", "api..com", "-a.com", "", "0x7f.1"]) expect(keyHostOf(bad), bad).toBeNull();
  });
  it("holds whatever the path says", () => {
    expect(addressOf("api.stripe.com", "/v1/charges?limit=3")?.href).toBe("https://api.stripe.com/v1/charges?limit=3");
    expect(addressOf("api.stripe.com", "//evil.com/x")?.host).toBe("api.stripe.com");
    for (const bad of ["v1", "@evil.com/", ".evil.com/", ":8443/v1", "/a b", "/a\\b", "/a\nHost: x", "https://evil.com/"]) expect(addressOf("api.stripe.com", bad), bad).toBeNull();
  });
});

describe("where the key goes", () => {
  it("is a header, in the form the service takes", () => {
    expect(authHeader("Authorization: Bearer KEY", "s3")).toEqual(["Authorization", "Bearer s3"]);
    expect(authHeader("X-Api-Key: KEY", "s3")).toEqual(["X-Api-Key", "s3"]);
    expect(authHeader("Authorization: Basic KEY", "s3")).toEqual(["Authorization", `Basic ${Buffer.from("s3:").toString("base64")}`]);
    for (const bad of ["Host: KEY", "Cookie: KEY", "Authorization: Bearer", "X-A: KEY and more", "KEY", "X-A: a\nX-B: KEY"]) expect(authHeader(bad, "s3"), bad).toBeNull();
  });
  it("is taken out of what comes back, in every form it was sent", () => {
    const secret = "sk_live/4kQ2+a=";
    const echoed = [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(`${secret}:`).toString("base64")];
    for (const e of echoed) expect(without(`you sent <${e}>`, secret)).toMatch(/^you sent <\[key\]=*>$/);
  });
});

it("knows a key when it sees one, and what only reads", () => {
  expect(keySecretProblem("sk_live_1")).toBeNull();
  for (const bad of ["", "two words", "a\nb", "ş", "x".repeat(4_001)]) expect(keySecretProblem(bad)).not.toBeNull();
  expect(keyOnlyReads({ method: "GET" })).toBe(true);
  for (const input of [{ method: "get" }, { method: "POST" }, { method: ["GET"] }, {}, null]) expect(keyOnlyReads(input)).toBe(false);
});
