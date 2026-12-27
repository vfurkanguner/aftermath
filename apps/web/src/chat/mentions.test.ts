import { describe, expect, test } from "vite-plus/test";
import { dropBroken, type Mention, MentionBook, mentionText, outsideTokens, splitMentions, tokenRanges } from "./mentions";

const file: Mention = { kind: "file", path: "apps/web/src/data/use-thread.ts" };
const thread: Mention = { kind: "thread", title: "Where is Aftermath behind t3code?", threadId: "t1" };
const card: Mention = { kind: "card", title: "Fold on small screens", key: "AFT-651" };

describe("splitMentions", () => {
  test("reads back what each kind writes", () => {
    const text = `Compare ${mentionText(file)} with ${mentionText(thread)} and fix it like ${mentionText(card)}.`;
    expect(splitMentions(text).flatMap((s) => (s.mention === null ? [] : [s.mention]))).toEqual([file, { kind: "thread", title: thread.title }, card]);
    expect(splitMentions(text).map((s) => s.text).join("")).toBe(text);
  });
  test("code in backticks stays code", () => {
    for (const t of ["run `npm test` now", "`foo.bar()` fails", "`items.map`", "```ts\nconst a = 1\n```", "open `https://a.dev/x.html`"]) {
      expect(splitMentions(t).every((s) => s.mention === null), t).toBe(true);
    }
  });
});

describe("MentionBook", () => {
  test("a token becomes the agent's words, and the words a token again", () => {
    const book = new MentionBook();
    const text = `/review ${book.put(file)} and ${book.put(card)} please`;
    expect(book.expand(text)).toBe("/review `apps/web/src/data/use-thread.ts` and the card AFT-651 “Fold on small screens” please");
    expect(book.collapse(book.expand(text))).toBe(text);
  });
  test("two files of one name are told apart", () => {
    const book = new MentionBook();
    const [a, b] = [book.put({ kind: "file", path: "a/index.ts" }), book.put({ kind: "file", path: "b/index.ts" })];
    expect(a).not.toBe(b);
    expect(book.expand(`${a} ${b}`)).toBe("`a/index.ts` `b/index.ts`");
    expect(book.put({ kind: "file", path: "b/index.ts" })).toBe(b);
  });
  test("a note follows its attachment's number", () => {
    const book = new MentionBook();
    const token = book.put({ kind: "note", title: "Naming rules", tag: "[File #1]" });
    book.retag("[File #1]", "[File #2]");
    expect(book.expand(token)).toBe("[File #2]");
    expect(book.tokensOfTag("[File #2]")).toEqual([token]);
  });
});

describe("the caret and a token", () => {
  const book = new MentionBook();
  const token = book.put(file);
  const text = `See ${token} now`;
  const { start, end } = tokenRanges(text)[0]!;
  test("steps over it, either way", () => {
    expect(outsideTokens(text, { start: start + 1, end: start + 1 }, { start, end: start })).toEqual({ start: end, end });
    expect(outsideTokens(text, { start: end - 1, end: end - 1 }, { start: end, end })).toEqual({ start, end: start });
  });
  test("a selection takes it whole", () => {
    expect(outsideTokens(text, { start: 0, end: start + 1 }, { start: 0, end: start })).toEqual({ start: 0, end });
  });
  test("what is left of a cut one goes too", () => {
    const cut = text.slice(0, end - 6) + text.slice(end);
    expect(dropBroken(cut, end - 6)).toEqual({ text: "See  now", caret: 4 });
    expect(dropBroken(text.slice(0, start) + text.slice(start + 5), start)).toEqual({ text: "See  now", caret: 4 });
    expect(dropBroken(text, 2)).toEqual({ text, caret: 2 });
  });
});

test("a token from another composer leaves as the name it shows", () => {
  const token = new MentionBook().put({ kind: "thread", title: "Fix the scroll" });
  expect(new MentionBook().expand(`See ${token} now`)).toBe("See Fix the scroll now");
});
