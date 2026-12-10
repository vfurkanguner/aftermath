// node --test scripts/board-e2e/slot.test.mjs
//
// The board's slot handshake (owner 2026-12-08): the run writes its plan and waits for the go; with
// no handshake env (an older board, a run by hand) it never waits.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { awaitSlot, GO_FILE_ENV, PLAN_FILE_ENV, readGo, slotNote } from "./slot.mjs";

const PLAN = { wholeSuite: true, tests: 300, suiteTests: 300, reserveMs: 900_000 };

test("no handshake env: no plan written, no wait", async () => {
  assert.equal(await awaitSlot({}, PLAN), null);
});

test("writes the plan, waits for the go, and says once that it waits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slot-"));
  try {
    const env = { [PLAN_FILE_ENV]: join(dir, "out", "board-plan.json"), [GO_FILE_ENV]: join(dir, "out", "board-go.json") };
    let waits = 0;
    const pending = awaitSlot(env, PLAN, { onWait: () => waits++, pollMs: 10 });
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(JSON.parse(readFileSync(env[PLAN_FILE_ENV], "utf8")), PLAN);
    assert.equal(existsSync(`${env[PLAN_FILE_ENV]}.${process.pid}.tmp`), false);
    writeFileSync(env[GO_FILE_ENV], JSON.stringify({ slot: "whole-suite", workers: 2, deadlineMs: 123, queuedMs: 600_000 }));
    const go = await pending;
    assert.deepEqual(go, { slot: "whole-suite", workers: 2, deadlineMs: 123, queuedMs: 600_000 });
    assert.equal(waits, 1);
    assert.equal(slotNote(go), "Ran in the whole-suite slot on 2 worker(s), after waiting 10 min for it.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a go left by an earlier run that died is not this run's answer: it waits for a fresh go", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slot-"));
  try {
    const env = { [PLAN_FILE_ENV]: join(dir, "out", "board-plan.json"), [GO_FILE_ENV]: join(dir, "out", "board-go.json") };
    mkdirSync(join(dir, "out"));
    writeFileSync(env[GO_FILE_ENV], JSON.stringify({ slot: "test", workers: 4, deadlineMs: 1, queuedMs: 0 }));
    let answered = null;
    const pending = awaitSlot(env, PLAN, { pollMs: 10 }).then((go) => (answered = go));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answered, null);
    writeFileSync(env[GO_FILE_ENV], JSON.stringify({ slot: "whole-suite", workers: 2, deadlineMs: 456, queuedMs: 0 }));
    assert.deepEqual(await pending, { slot: "whole-suite", workers: 2, deadlineMs: 456, queuedMs: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a go is read strictly", () => {
  const dir = mkdtempSync(join(tmpdir(), "slot-"));
  try {
    const path = join(dir, "go.json");
    assert.equal(readGo(path), null);
    writeFileSync(path, "{half");
    assert.equal(readGo(path), null);
    writeFileSync(path, JSON.stringify({ slot: "x", workers: 0, deadlineMs: -1 }));
    assert.deepEqual(readGo(path), { slot: "test", workers: null, deadlineMs: null, queuedMs: 0 });
    assert.equal(slotNote(readGo(path)), "Ran in a test slot.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
