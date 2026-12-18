import { describe, expect, it } from "vite-plus/test";
import { clampLoopDelay, LOOP_SELF_DEFAULT_S, parseLoopCommand } from "./loop.js";

describe("parseLoopCommand (AFT-586)", () => {
  it("is null for anything but /loop", () => {
    expect(parseLoopCommand("check the board")).toBeNull();
    expect(parseLoopCommand("/looper 5m x")).toBeNull();
    expect(parseLoopCommand("/review")).toBeNull();
  });

  it("reads a leading interval token", () => {
    expect(parseLoopCommand("/loop 10m check the board")).toMatchObject({ kind: "interval", cron: "*/10 * * * *", scheduleText: "10m", prompt: "check the board" });
    expect(parseLoopCommand("/loop 1h /review")).toMatchObject({ kind: "interval", cron: "0 */1 * * *", prompt: "/review" });
    expect(parseLoopCommand("/loop 1m say hi")).toMatchObject({ kind: "interval", cron: "*/1 * * * *", prompt: "say hi" });
    expect(parseLoopCommand("/loop 30s ping")).toMatchObject({ kind: "interval", cron: "*/1 * * * *" });
    expect(parseLoopCommand("/loop 1d sum up")).toMatchObject({ kind: "interval", cron: "0 0 * * *" });
    expect(parseLoopCommand("/loop 90m x")).toMatchObject({ kind: "invalid" });
    expect(parseLoopCommand("/loop 5m")).toMatchObject({ kind: "invalid" });
  });

  it("reads plain words before or after the prompt", () => {
    expect(parseLoopCommand("/loop every 15 minutes check the board")).toMatchObject({
      kind: "interval",
      cron: "*/15 * * * *",
      scheduleText: "every 15 minutes",
      prompt: "check the board",
    });
    expect(parseLoopCommand("/loop check the deploy every 20 minutes")).toMatchObject({ kind: "interval", cron: "*/20 * * * *", prompt: "check the deploy" });
    expect(parseLoopCommand("/loop run tests every 2 hours")).toMatchObject({ kind: "interval", cron: "0 */2 * * *", prompt: "run tests" });
    expect(parseLoopCommand("/loop every weekday at 9:00 summarise the board")).toMatchObject({ kind: "interval", cron: "0 9 * * 1-5", prompt: "summarise the board" });
  });

  it("reads Turkish schedules", () => {
    expect(parseLoopCommand("/loop panoya bak her 10 dakikada bir")).toMatchObject({ kind: "interval", cron: "*/10 * * * *", prompt: "panoya bak" });
    expect(parseLoopCommand("/loop her 2 saatte bir testleri çalıştır")).toMatchObject({ kind: "interval", cron: "0 */2 * * *", prompt: "testleri çalıştır" });
  });

  it("is self-paced with no interval", () => {
    expect(parseLoopCommand("/loop check the deploy")).toEqual({ kind: "self", prompt: "check the deploy" });
    // "every" not followed by a time: part of the prompt.
    expect(parseLoopCommand("/loop check every PR")).toEqual({ kind: "self", prompt: "check every PR" });
  });

  it("is autonomous when bare", () => {
    expect(parseLoopCommand("/loop")).toEqual({ kind: "self", prompt: null });
    expect(parseLoopCommand("  /loop   ")).toEqual({ kind: "self", prompt: null });
  });

  it("clamps a self-paced delay to 60 s – 1 h", () => {
    expect(clampLoopDelay(5)).toBe(60);
    expect(clampLoopDelay(99_999)).toBe(3600);
    expect(clampLoopDelay(600)).toBe(600);
    expect(clampLoopDelay(undefined)).toBe(LOOP_SELF_DEFAULT_S);
    expect(clampLoopDelay("300")).toBe(300);
  });
});
