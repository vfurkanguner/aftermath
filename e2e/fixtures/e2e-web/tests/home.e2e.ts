import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("the home page greets", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByRole("heading")).toHaveText("Hello fixture");
});
