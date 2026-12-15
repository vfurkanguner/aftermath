import { expect, test } from "vite-plus/test";
import { parseSidebarTab } from "./sidebar-tab";

test("parseSidebarTab reads a stored tab, and anything else as Recents", () => {
  expect(parseSidebarTab("projects")).toBe("projects");
  expect(parseSidebarTab("recents")).toBe("recents");
  expect(parseSidebarTab(null)).toBe("recents");
  expect(parseSidebarTab("all")).toBe("recents");
  expect(parseSidebarTab("")).toBe("recents");
});
