import { describe, expect, it } from "vite-plus/test";
import { accountRateLimit, classifyFailure, FAILURE_CLASSES } from "./failure-class.js";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const FUTURE = "2026-12-05T13:00:00.000Z";
const PAST = "2026-12-05T11:00:00.000Z";

const text = (t: string) => classifyFailure(t, null, null, NOW);

describe("classifyFailure", () => {
  it("lists the five classes", () => {
    expect(FAILURE_CLASSES).toEqual(["transient", "overloaded", "rate-limit", "login", "permanent"]);
  });

  it("transient: the CLI's connection and 5xx errors", () => {
    expect(text("API Error: Connection lost while your computer was asleep")).toBe("transient");
    expect(text("API Error: 503 Service Unavailable")).toBe("transient");
    expect(text("API Error: 500 {\"type\":\"error\"}")).toBe("transient");
    expect(text("API Error: Connection error.")).toBe("transient");
    expect(text("Connection lost")).toBe("transient");
    expect(text("Request failed: your computer was asleep")).toBe("transient");
  });

  it("transient: errno codes as whole words", () => {
    expect(text("read ECONNRESET")).toBe("transient");
    expect(text("connect ETIMEDOUT 1.2.3.4:443")).toBe("transient");
    expect(text("getaddrinfo ENOTFOUND api.anthropic.com")).toBe("transient");
    expect(text("getaddrinfo EAI_AGAIN api.anthropic.com")).toBe("transient");
    expect(text("Error: socket hang up")).toBe("transient");
    expect(text("XECONNRESETX")).toBe("permanent");
    expect(text("ECONNRESETTING")).toBe("permanent");
  });

  it("never a bare network or 5xx", () => {
    expect(text("FAIL network.spec.ts:503")).toBe("permanent");
    expect(text("network error in the test")).toBe("permanent");
    expect(text("Expected 503 to equal 200")).toBe("permanent");
    expect(text("Tool failed. API Error: 503")).toBe("permanent");
    expect(text("API Error: 5030")).toBe("permanent");
    expect(text("API Error: 404 not_found_error")).toBe("permanent");
  });

  it("overloaded: 529 and overloaded_error", () => {
    expect(text("API Error: 529 overloaded_error")).toBe("overloaded");
    expect(text("API Error: 529")).toBe("overloaded");
    expect(text('{"type":"overloaded_error","message":"Overloaded"}')).toBe("overloaded");
  });

  it("rate-limit: 429, rate_limit_error, usage limit", () => {
    expect(text("API Error: 429 rate_limit_error")).toBe("rate-limit");
    expect(text("API Error: 429")).toBe("rate-limit");
    expect(text('{"type":"rate_limit_error"}')).toBe("rate-limit");
    expect(text("Claude AI usage limit reached|1764936000")).toBe("rate-limit");
    expect(text("FAIL limits.spec.ts:429")).toBe("permanent");
  });

  it("rate-limit: the account is rejected until a future resetsAt", () => {
    expect(classifyFailure("Something broke", null, { status: "rejected", resetsAt: FUTURE }, NOW)).toBe("rate-limit");
    expect(classifyFailure(null, null, { status: "rejected", resetsAt: FUTURE }, NOW)).toBe("rate-limit");
  });

  it("not rate-limit: rejected with a past, missing or unparsable resetsAt", () => {
    expect(classifyFailure("Something broke", null, { status: "rejected", resetsAt: PAST }, NOW)).toBe("permanent");
    expect(classifyFailure("Something broke", null, { status: "rejected", resetsAt: null }, NOW)).toBe("permanent");
    expect(classifyFailure("Something broke", null, { status: "rejected", resetsAt: "soon" }, NOW)).toBe("permanent");
    expect(classifyFailure("Something broke", null, { status: "rejected", resetsAt: new Date(NOW).toISOString() }, NOW)).toBe(
      "permanent",
    );
    expect(classifyFailure("Something broke", null, { status: "warning", resetsAt: FUTURE }, NOW)).toBe("permanent");
    expect(classifyFailure("read ECONNRESET", null, { status: "rejected", resetsAt: PAST }, NOW)).toBe("transient");
  });

  it("login: the account reasons, whatever the text", () => {
    expect(classifyFailure("API Error: 503", "account-login-required", null, NOW)).toBe("login");
    expect(classifyFailure(null, "account-removed", { status: "rejected", resetsAt: FUTURE }, NOW)).toBe("login");
  });

  it("watchdog interrupts are transient", () => {
    expect(classifyFailure(null, "watchdog-idle", null, NOW)).toBe("transient");
    expect(classifyFailure(null, "watchdog-total", null, NOW)).toBe("transient");
  });

  it("permanent: everything else", () => {
    expect(classifyFailure(null, null, null, NOW)).toBe("permanent");
    expect(classifyFailure("", null, null, NOW)).toBe("permanent");
    expect(classifyFailure("Sandbox unavailable", "sandbox-unavailable", null, NOW)).toBe("permanent");
    expect(text("Tests failed")).toBe("permanent");
  });
});

describe("accountRateLimit", () => {
  const limit = (status: "allowed" | "warning" | "rejected" | "unknown", resetsAt: string | null) => ({ status, resetsAt });

  it("picks the rejected window with the latest future reset", () => {
    const later = "2026-12-05T15:00:00.000Z";
    expect(accountRateLimit([limit("allowed", null), limit("rejected", FUTURE), limit("rejected", later)], NOW)).toEqual(
      limit("rejected", later),
    );
  });

  it("falls back to a rejected window without a future reset, else null", () => {
    expect(accountRateLimit([limit("rejected", PAST)], NOW)).toEqual(limit("rejected", PAST));
    expect(accountRateLimit([limit("allowed", FUTURE), limit("warning", FUTURE)], NOW)).toBeNull();
    expect(accountRateLimit([], NOW)).toBeNull();
  });
});
