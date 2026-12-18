import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { Combobox } from "./combobox";
import { filterOptions, matchOption, splitByRanges, toggleValue } from "./combobox-match";
import { shortcutKeys } from "./menu-row";

const PROJECTS = [
  { value: "p1", label: "aftermath", keywords: ["/Volumes/Development/aftermath"] },
  { value: "p2", label: "posely-backend", keywords: ["/Volumes/Development/posely-backend"] },
  { value: "p3", label: "Board server", keywords: [] },
  { value: "p4", label: "web-billing", keywords: ["rovenue"] },
];

const labels = (q: string) => filterOptions(PROJECTS, q).map((r) => r.option.label);

describe("combobox filter", () => {
  test("an empty query keeps every option in its order, nothing highlighted", () => {
    expect(labels("")).toEqual(["aftermath", "posely-backend", "Board server", "web-billing"]);
    expect(labels("   ")).toHaveLength(4);
    expect(filterOptions(PROJECTS, "").every((r) => r.match.ranges.length === 0)).toBe(true);
  });

  test("a prefix ranks above a word start, which ranks above a match inside a word", () => {
    const opts = [
      { value: "a", label: "rebase main" },
      { value: "b", label: "main" },
      { value: "c", label: "domain" },
    ];
    expect(filterOptions(opts, "main").map((r) => r.option.value)).toEqual(["b", "a", "c"]);
  });

  test("case is ignored and the matched letters come back as ranges", () => {
    const m = matchOption("BOARD", "Board server");
    expect(m?.ranges).toEqual([[0, 5]]);
  });

  test("fuzzy: the query's letters in order match, closer runs rank higher", () => {
    expect(labels("pbk")).toEqual(["posely-backend"]);
    const m = matchOption("pbk", "posely-backend");
    expect(m).not.toBeNull();
    expect(splitByRanges("posely-backend", m!.ranges).filter((p) => p.hit).map((p) => p.text)).toEqual(["p", "b", "k"]);
    expect(labels("zzz")).toEqual([]);
  });

  test("a keyword matches without highlighting the label", () => {
    expect(labels("rovenue")).toEqual(["web-billing"]);
    expect(filterOptions(PROJECTS, "rovenue")[0]!.match.ranges).toEqual([]);
  });

  test("several words must each match", () => {
    expect(labels("board serv")).toEqual(["Board server"]);
    expect(labels("board zzz")).toEqual([]);
  });

  test("a camelCase word start counts", () => {
    expect(matchOption("p", "gitPage")!.ranges).toEqual([[3, 4]]);
  });

  test("splitByRanges covers the label exactly", () => {
    const parts = splitByRanges("aftermath", [[0, 3], [5, 7]]);
    expect(parts.map((p) => p.text).join("")).toBe("aftermath");
    expect(parts.filter((p) => p.hit).map((p) => p.text)).toEqual(["aft", "ma"]);
  });
});

describe("combobox selection", () => {
  test("a multiple pick adds a value, or removes it when it was there", () => {
    expect(toggleValue([], "a")).toEqual(["a"]);
    expect(toggleValue(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleValue(["a"], "b")).toEqual(["a", "b"]);
  });

  test("the closed trigger shows the chosen label, its icon and the up-down caret", () => {
    const html = renderToStaticMarkup(
      <Combobox aria-label="Project" data-testid="pick" options={PROJECTS.map((p) => ({ ...p, icon: "folder" as const }))} value="p3" onValueChange={() => undefined} />,
    );
    expect(html).toContain('data-testid="pick"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(">Board server<");
    expect(html).toContain('data-icon="folder"');
    expect(html).toContain('data-icon="chevronUpDown"');
    expect(html).not.toContain("data-placeholder");
  });

  test("with nothing chosen the trigger shows the placeholder, muted", () => {
    const html = renderToStaticMarkup(<Combobox options={PROJECTS} value={null} placeholder="Pick a project" onValueChange={() => undefined} />);
    expect(html).toContain("Pick a project");
    expect(html).toContain('data-placeholder=""');
  });

  test("multiple: the trigger lists the chosen labels", () => {
    const html = renderToStaticMarkup(<Combobox multiple options={PROJECTS} value={["p1", "p4"]} onValueChange={() => undefined} />);
    expect(html).toContain("aftermath, web-billing");
  });

  test("a disabled combobox's trigger is disabled", () => {
    const html = renderToStaticMarkup(<Combobox options={PROJECTS} value="p1" disabled onValueChange={() => undefined} />);
    expect(html).toMatch(/<button[^>]*disabled=""/u);
  });

  test("an open combobox's trigger says it is expanded", () => {
    const html = renderToStaticMarkup(
      <Combobox
        open
        aria-label="Project"
        options={PROJECTS.map((p, i) => ({ ...p, group: i < 2 ? "Recent" : "All", testId: `opt-${p.value}`, description: i === 0 ? "main" : undefined }))}
        value="p2"
        onValueChange={() => undefined}
        actions={[{ id: "new", label: "New project", icon: "add", onSelect: () => undefined, testId: "new-project" }]}
      />,
    );
    // Radix portals the open content; on the server it renders nothing, so this checks the trigger state.
    expect(html).toContain('aria-expanded="true"');
  });
});

describe("menu shortcut keys", () => {
  test("modifiers split into their own keycaps, the rest is one key", () => {
    expect(shortcutKeys("⌘N")).toEqual(["⌘", "N"]);
    expect(shortcutKeys("⌘⇧K")).toEqual(["⌘", "⇧", "K"]);
    expect(shortcutKeys("Esc")).toEqual(["Esc"]);
    expect(shortcutKeys(["⌘", "Click"])).toEqual(["⌘", "Click"]);
  });
});
