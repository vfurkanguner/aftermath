import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { CardPermissionMode } from "./board.js";

test("a card takes Auto or Ask, never Plan (card runs are unattended)", () => {
  const decode = Schema.decodeUnknownExit(CardPermissionMode);
  expect(decode("auto")._tag).toBe("Success");
  expect(decode("ask")._tag).toBe("Success");
  expect(decode("plan")._tag).toBe("Failure");
});
