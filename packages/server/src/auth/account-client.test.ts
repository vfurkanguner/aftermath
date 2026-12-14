import { describe, expect, it } from "vite-plus/test";
import { refusedToken } from "./account-client.js";

describe("refusedToken", () => {
  it("an OAuth invalid_grant or invalid_client refusal ends the connection", () => {
    expect(refusedToken(400, "invalid_grant")).toBe(true);
    expect(refusedToken(401, "invalid_client")).toBe(true);
  });

  it("a rate limit, a timeout, a proxy's page or a garbled answer keeps the token for a retry", () => {
    expect(refusedToken(429, undefined)).toBe(false);
    expect(refusedToken(408, undefined)).toBe(false);
    expect(refusedToken(403, undefined)).toBe(false);
    expect(refusedToken(400, undefined)).toBe(false);
    expect(refusedToken(400, "invalid_request")).toBe(false);
    expect(refusedToken(200, undefined)).toBe(false);
  });
});
