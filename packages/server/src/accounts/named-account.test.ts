import type { Account } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { hasOwnConfig } from "./named-account.js";

const account = (name: string, configDir: string | null) => ({ id: name, kind: "claude", name, configDir }) as unknown as Account;
const main = account("Claude", null);
const work = account("Work", "/accounts/work");
const own = (fallback: Account, name: string | null) =>
  Effect.runPromise(hasOwnConfig({ defaultFor: () => Effect.succeed(fallback), list: () => Effect.succeed([main, work]) }, "claude", name));

test("the CLI's plain login reaches only the account without a config folder of its own", async () => {
  expect(await own(main, "Work")).toBe(true);
  expect(await own(main, null)).toBe(false);
  // No account of that name here: the chat arrives on the default one.
  expect(await own(main, "Elsewhere")).toBe(false);
  // The owner made Work the default here.
  expect(await own(work, null)).toBe(true);
});
