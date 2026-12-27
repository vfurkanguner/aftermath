import { expect, it } from "vite-plus/test";
import { exportSummary } from "./design-export";

const phone = { width: 390, height: 844 };

it("says what Save makes: how many files, and their size when they share one", () => {
  expect(exportSummary([phone, phone], "png", 2)).toBe("2 files in a zip, 780 × 1,688");
  expect(exportSummary([phone], "png", 3)).toBe("1 file, 1,170 × 2,532");
  expect(exportSummary([phone, { width: 1440, height: 900 }], "png", 2)).toBe("2 files in a zip");
  // The desktop makes a picture this tall smaller, so its size is not promised.
  expect(exportSummary([{ width: 1200, height: 8001 }], "png", 2)).toBe("1 file");
  expect(exportSummary([phone, phone], "svg", 2)).toBe("2 files in a zip");
  expect(exportSummary([phone, phone], "pdf", 2)).toBe("2 pages");
  expect(exportSummary([phone, phone], "zip", 2)).toBe("2 linked screens");
  expect(exportSummary([], "png", 2)).toBe("Pick a screen");
});
