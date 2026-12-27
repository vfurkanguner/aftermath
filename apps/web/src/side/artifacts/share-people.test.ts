import { expect, test } from "vite-plus/test";
import { readEmails } from "./share-people";

test("reads the addresses out of what was typed or pasted", () => {
  expect(readEmails(" Ada@Example.com, bo@example.com;cy@example.com\nada@example.com ")).toEqual({ emails: ["ada@example.com", "bo@example.com", "cy@example.com"], wrong: [] });
  expect(readEmails("Ada Lovelace <ada@example.com>, Bo <bo@example.com>")).toEqual({ emails: ["ada@example.com", "bo@example.com"], wrong: [] });
  expect(readEmails("ada@example, bo@example.com")).toEqual({ emails: ["bo@example.com"], wrong: ["ada@example"] });
  expect(readEmails("ada")).toEqual({ emails: [], wrong: ["ada"] });
  expect(readEmails("  ")).toEqual({ emails: [], wrong: [] });
});
