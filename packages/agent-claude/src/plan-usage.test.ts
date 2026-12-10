import { describe, expect, test } from "vite-plus/test";
import { planUsageFromSdk } from "./plan-usage.js";

const RESET = "2099-01-03T00:00:00.000Z";

describe("planUsageFromSdk: the SDK's experimental /usage data, read defensively", () => {
  test("plain windows, per-model windows and extra usage", () => {
    const report = planUsageFromSdk({
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 30, resets_at: "2099-01-01T15:40:00Z" },
        seven_day: { utilization: 38, resets_at: RESET },
        seven_day_opus: null,
        seven_day_sonnet: { utilization: 150, resets_at: RESET },
        model_scoped: [{ display_name: "Fable", utilization: 12, resets_at: RESET }, { display_name: "", utilization: 1, resets_at: RESET }],
        extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25, currency: "EUR" },
      },
    });
    expect(report.available).toBe(true);
    expect(report.windows).toEqual([
      { window: "five_hour", usedPct: 30, resetsAt: "2099-01-01T15:40:00.000Z" },
      { window: "seven_day", usedPct: 38, resetsAt: RESET },
      { window: "seven_day_sonnet", usedPct: 100, resetsAt: RESET },
      { window: "seven_day_model:Fable", usedPct: 12, resetsAt: RESET },
    ]);
    // Pins the UNVERIFIED cents assumption (plan-usage.ts `toMajor`): the SDK states no unit, and
    // `utilization` (1250 / 5000 = 25) fits either. To confirm once against a real Max login with
    // extra usage on: if claude.ai shows $12.50 of $50 there, this is right.
    expect(report.extraUsage).toEqual({ enabled: true, spent: 12.5, limit: 50, currency: "EUR" });
  });

  test("an API-key login: not available", () => {
    expect(planUsageFromSdk({ rate_limits_available: false, rate_limits: null })).toEqual({
      available: false,
      windows: [],
      extraUsage: null,
    });
  });

  test("another shape: not available, nothing guessed", () => {
    expect(planUsageFromSdk(null).available).toBe(false);
    expect(planUsageFromSdk("x").available).toBe(false);
    const odd = planUsageFromSdk({
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: "30", resets_at: "soon" }, extra_usage: { monthly_limit: 1 } },
    });
    expect(odd).toEqual({ available: true, windows: [], extraUsage: null });
  });

  test("extra usage off, amounts missing, an odd currency", () => {
    const report = planUsageFromSdk({
      rate_limits_available: true,
      rate_limits: { extra_usage: { is_enabled: false, monthly_limit: null, used_credits: -1, currency: "dollars" } },
    });
    expect(report.extraUsage).toEqual({ enabled: false, spent: null, limit: null, currency: "USD" });
  });
});
