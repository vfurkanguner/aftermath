import { expect, test } from "vite-plus/test";
import { cardKeyOf, deriveProjectKey, isProjectKey, parseCardKey } from "./card-keys.js";

test("a project's key comes from its name, as Jira does", () => {
  expect(deriveProjectKey("aftermath")).toBe("AFT");
  expect(deriveProjectKey("posely-backend")).toBe("PB");
  expect(deriveProjectKey("PoselyBackend")).toBe("PB");
  expect(deriveProjectKey("my web app v2")).toBe("MWAV");
  expect(deriveProjectKey("2026 plans")).toBe("PLA");
  expect(deriveProjectKey("---")).toBe("PRJ");
  expect(deriveProjectKey("x")).toBe("XX");
  expect(deriveProjectKey("aftermath", ["AFT"])).toBe("AFT2");
  expect(deriveProjectKey("aftermath", ["aft", "AFT2"])).toBe("AFT3");
  for (const name of ["aftermath", "posely-backend", "x", "---", "2026 plans"]) expect(isProjectKey(deriveProjectKey(name))).toBe(true);
});

test("card keys: made and parsed (any case, trimmed); anything else is no key", () => {
  expect(cardKeyOf("AFT", 12)).toBe("AFT-12");
  expect(parseCardKey("AFT-123")).toEqual({ projectKey: "AFT", number: 123 });
  expect(parseCardKey(" aft-7 ")).toEqual({ projectKey: "AFT", number: 7 });
  for (const text of ["AFT-0", "AFT", "AFT-", "-12", "7c5231d1", "A-1", "AFT-12x", "cbc2cd33-ba64-4377-ab72-16eeafcf0343"]) {
    expect(parseCardKey(text)).toBeNull();
  }
  expect(isProjectKey("AFT")).toBe(true);
  expect(isProjectKey("A")).toBe(false);
  expect(isProjectKey("1AB")).toBe(false);
  expect(isProjectKey("aft")).toBe(false);
});
