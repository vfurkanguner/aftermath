import { expect, test } from "vite-plus/test";
import { isStored, type PairDraft, pairDrafts, pairInputs } from "./mcp-pairs";

const stored = pairDrafts([
  { key: "TOKEN", secret: true, set: true },
  { key: "MODE", secret: false, value: "fast", set: true },
]);

test("a stored secret left empty is kept, a plain value is sent", () => {
  expect(pairInputs(stored)).toEqual([
    { key: "TOKEN", secret: true },
    { key: "MODE", secret: false, value: "fast" },
  ]);
});

test("unticking then re-ticking Secret on a stored secret still keeps it (never sends an empty value)", () => {
  const unticked: PairDraft = { ...stored[0]!, secret: false };
  expect(isStored(unticked)).toBe(false);
  const reticked: PairDraft = { ...unticked, secret: true };
  expect(isStored(reticked)).toBe(true);
  expect(pairInputs([reticked])).toEqual([{ key: "TOKEN", secret: true }]);
});

test("a renamed secret has nothing stored (no 'leave empty to keep' hint); renaming it back does", () => {
  const renamed: PairDraft = { ...stored[0]!, key: "API_TOKEN" };
  expect(isStored(renamed)).toBe(false);
  expect(pairInputs([renamed])).toEqual([{ key: "API_TOKEN", secret: true, value: "" }]);
  expect(isStored({ ...renamed, key: " TOKEN " })).toBe(true);
});

test("a secret with nothing stored is never kept by an empty value", () => {
  const unset = pairDrafts([{ key: "TOKEN", secret: true, set: false }]);
  expect(isStored(unset[0]!)).toBe(false);
  expect(pairInputs(unset)).toEqual([{ key: "TOKEN", secret: true, value: "" }]);
});
