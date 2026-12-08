import { describe, expect, test } from "vite-plus/test";
import { cn } from "./utils";

describe("cn", () => {
  test("keeps a text-ui-* size beside a text colour (UI 4: the size was dropped as a colour)", () => {
    expect(cn("text-ui-md font-semibold text-text")).toBe("text-ui-md font-semibold text-text");
    expect(cn("px-4 text-ui-sm", "text-status-danger")).toBe("px-4 text-ui-sm text-status-danger");
  });

  test("a later size still wins over an earlier one", () => {
    expect(cn("text-ui-sm", "text-ui-base")).toBe("text-ui-base");
    expect(cn("text-base md:text-sm", "text-ui-sm md:text-ui-sm")).toBe("text-ui-sm md:text-ui-sm");
  });
});
