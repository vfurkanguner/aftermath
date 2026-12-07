import { expect, test } from "vite-plus/test";
import { isPaused, pausedGroup } from "./paused-runs";

type Row = Parameters<typeof pausedGroup>[0][number];
const row = (accountId: string, waitingFor: Row["waitingFor"], badge: Row["badge"] = "queued"): Row => ({ accountId, waitingFor, badge });

test("a queued run waiting on a retry or a rate limit is paused; a login or a test slot is not", () => {
  expect(isPaused(row("a", "retry"))).toBe(true);
  expect(isPaused(row("a", "rate-limit"))).toBe(true);
  expect(isPaused(row("a", "account-login"))).toBe(false);
  expect(isPaused(row("a", "test-run"))).toBe(false);
  expect(isPaused(row("a", null))).toBe(false);
  expect(isPaused(row("a", "retry", "running"))).toBe(false);
});

test("Resume all paused is offered for two or more paused runs of one account", () => {
  expect(pausedGroup([])).toBeNull();
  expect(pausedGroup([row("a", "retry")])).toBeNull();
  expect(pausedGroup([row("a", "retry"), row("b", "rate-limit")])).toBeNull();
  expect(pausedGroup([row("a", "retry"), row("a", "rate-limit")])).toEqual({ accountId: "a", count: 2 });
  expect(pausedGroup([row("b", "retry"), row("b", "retry"), row("a", "retry"), row("a", "retry"), row("a", "rate-limit")])).toEqual({
    accountId: "a",
    count: 3,
  });
  expect(pausedGroup([row("a", "retry"), row("a", "account-login")])).toBeNull();
});
