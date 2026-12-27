import { alignScreens, DESIGN_ALIGNS, type DesignAlign, DESIGN_CANVAS_FILE, EXPORT_KINDS, freshId, newGroup, pageOf, pagesOf, PRINT_A4, type TurnTool, type TurnToolResult, unzipOf } from "@aftermath/contracts";
import { Effect } from "effect";
import { type Canvas, DESIGN_COPY, DesignRefused, parseCanvas } from "./design.js";
import { exportName } from "./export-files.js";
import { exportFolder } from "./export-folder.js";
import { declarations } from "./screen-html.js";
import type { ArtifactsShape, DesignAsk } from "./service.js";
import { flagOf, namesOf, NOTE_PARAM, numbersOf, ok, refused, textOf, wholeOf } from "./tool-input.js";

/*
 * The agents' finer hand on a design, with what the owner does on the canvas: an element's own
 * styles, several screens at once, words everywhere, guides, the design system; and what they see and
 * take out of it: a picture, an SVG, a piece of HTML.
 */

type Input = Readonly<Record<string, unknown>>;
type Draw = (id: string | undefined, input: Input, change: ReadonlyArray<DesignAsk>, done: string) => Effect.Effect<TurnToolResult>;
const ACTS = ["lock", "unlock", "group", "ungroup", "duplicate", ...DESIGN_ALIGNS.map((a) => (a.startsWith("spread") ? a : (`align-${a}` as const)))] as const;
const EXPORT_CHARS = 100_000;
const FILE_KINDS = [...EXPORT_KINDS, "pdf"] as const;
const NOT_A_DESIGN = "There is no design with that id in this project. artifact_list lists them.";

/** The ids of the screens to take out: those named, then those on the pages named; without either, every one that shows. */
const exportedScreens = (canvas: Canvas, names: ReadonlyArray<string>, pages: ReadonlyArray<string>): string[] => {
  const same = (one: { readonly id: string; readonly name: string }, wanted: string): boolean => one.id === wanted || one.name.toLowerCase() === wanted.toLowerCase();
  const shown = canvas.screens.filter((s) => s.rev !== null && s.hidden !== true);
  const named = names.map((name) => {
    const s = canvas.screens.find((one) => one.id === name) ?? canvas.screens.find((one) => same(one, name));
    if (s === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(name, canvas));
    if (s.rev === null) throw new DesignRefused(DESIGN_COPY.notDrawn(s.name));
    return s;
  });
  const paged = pages.flatMap((name) => {
    const page = pagesOf(canvas).find((p) => same(p, name));
    if (page === undefined) throw new DesignRefused(DESIGN_COPY.noPage(name, canvas));
    return shown.filter((s) => pageOf(canvas, s) === page.id);
  });
  const all = names.length + pages.length === 0 ? shown : [...named, ...paged];
  if (all.length === 0) throw new DesignRefused("Nothing is drawn there yet, so there is nothing to take out.");
  return [...new Set(all.map((s) => s.id))];
};

const saved = (files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>) =>
  Effect.tryPromise({ try: () => exportFolder(files), catch: () => ({ message: "Aftermath could not write the files; try again." }) }).pipe(
    Effect.map((paths) => ok(`Made ${files.length === 1 ? "1 file" : `${files.length} files`}. They stay for a day; copy them to where they belong:\n${paths.join("\n")}`)),
  );

const DESIGN = { name: "design", description: "The design's id.", required: true } as const;
const SCREEN = { name: "screen", description: "The screen's name or id.", required: true } as const;
const SELECTOR = "Its CSS path as Aftermath gives it: from the body's children down, each step a tag with :nth-of-type(n) when it has siblings of its kind (main > div:nth-of-type(2) > button), or starting at a #id.";

export const designTools = (artifacts: Pick<ArtifactsShape, "read" | "exportAs" | "print" | "find">, turn: { readonly projectId: string }, draw: Draw): ReadonlyArray<TurnTool> => {
  /** The design as it stands, for a change that is worked out of it. */
  const canvasOf = (id: string, version?: number) =>
    artifacts.read(turn.projectId, id, version, DESIGN_CANVAS_FILE).pipe(
      Effect.mapError(() => ({ message: NOT_A_DESIGN })),
      Effect.flatMap((r) => (r.bytes === null || r.artifact.kind !== "design" ? Effect.fail({ message: `That artifact is a ${r.artifact.kind}, not a design.` }) : Effect.succeed(parseCanvas(Buffer.from(r.bytes).toString("utf8"))))),
    );
  const idOf = (input: Input): string => textOf(input, "design")?.trim() ?? "";
  const worked = (input: Input, make: (canvas: Canvas) => ReadonlyArray<DesignAsk>, done: string) =>
    canvasOf(idOf(input)).pipe(
      Effect.flatMap((canvas) => Effect.try({ try: () => make(canvas), catch: (e) => ({ message: e instanceof DesignRefused ? e.message : "Aftermath could not read the design; try again." }) })),
      Effect.flatMap((changes) => (changes.length === 0 ? Effect.succeed(ok("Nothing to change: it is so already.")) : draw(idOf(input), input, changes, done))),
      Effect.catch((e) => Effect.succeed(refused(e.message))),
    );
  const listed = (v: unknown): string[] => namesOf(v).map((n) => n.trim()).filter((n) => n !== "");
  return [
    {
      name: "design_style",
      description:
        "Set the styles of one element, or several, of a drawn screen: written on the element itself, as the owner's Properties panel does. For a look, a size or a colour this is smaller and safer than design_edit; change a value many elements share in the screen's CSS instead. do: remove or duplicate acts on the element itself.",
      params: [
        DESIGN,
        SCREEN,
        { name: "selector", description: `The element. ${SELECTOR} Several: one per line.`, required: true },
        { name: "styles", description: "CSS declarations: font-size: 18px; color: var(--primary).", required: false },
        { name: "unset", description: "Properties to take off, one per line.", required: false },
        { name: "do", description: "remove takes the element out, duplicate puts a copy after it (default: set its styles).", required: false, values: ["style", "remove", "duplicate"] },
        NOTE_PARAM,
      ],
      call: (input) => {
        const screen = textOf(input, "screen") ?? "";
        const selectors = listed(input["selector"]);
        const act = textOf(input, "do");
        // The last first: a path counts its elder siblings.
        if (act === "remove" || act === "duplicate") return draw(idOf(input), input, [...selectors].reverse().map((selector) => ({ do: `${act}-element` as const, screen, selector })), act === "remove" ? "Removed it." : "Duplicated it.");
        const set = { ...Object.fromEntries(listed(input["unset"]).map((p) => [p, ""])), ...Object.fromEntries(declarations(textOf(input, "styles") ?? "")) };
        return draw(idOf(input), input, [{ do: "style", screen, selectors, set }], "Styled.");
      },
    },
    {
      name: "design_arrange",
      description:
        "Act on several screens at once: lock them so nothing changes them, unlock (only when the owner asked for it), group them so they are taken and moved together, ungroup, duplicate, align them with each other or spread them evenly. To tidy a whole page into rows use design_page with arrange.",
      params: [
        DESIGN,
        { name: "screens", description: "The screens' names or ids, one per line.", required: true },
        { name: "do", description: "What to do with them.", required: true, values: ACTS },
        { name: "name", description: "The group's name (default Group 1, 2, …).", required: false },
        NOTE_PARAM,
      ],
      call: (input) => {
        const act = ACTS.find((a) => a === textOf(input, "do")?.trim());
        if (act === undefined) return Effect.succeed(refused(`do is one of ${ACTS.join(", ")}.`));
        return worked(
          input,
          (canvas) => {
            const screens = listed(input["screens"]).map((name) => {
              const s = canvas.screens.find((one) => one.id === name) ?? canvas.screens.find((one) => one.name.toLowerCase() === name.toLowerCase());
              if (s === undefined) throw new DesignRefused(DESIGN_COPY.noScreen(name, canvas));
              return s;
            });
            if (act === "lock" || act === "unlock") return screens.map((s) => ({ do: "screen", screen: s.id, locked: act === "lock" }));
            if (act === "group" || act === "ungroup") return screens.map((s) => ({ do: "screen", screen: s.id, group: act === "ungroup" ? "" : (textOf(input, "name") ?? newGroup(canvas.screens)) }));
            if (act === "duplicate") return screens.map((s) => ({ do: "duplicate", screen: s.id }));
            return alignScreens(screens, act.replace("align-", "") as DesignAlign);
          },
          "Done.",
        );
      },
    },
    {
      name: "design_find",
      description: "Find words in a design's drawn screens, or with replace put others in their place everywhere at once: a product's name, a price, a label. Only words one reads on the screen, not code; a locked screen is left as it is.",
      params: [
        DESIGN,
        { name: "text", description: "The words to find, as they read. Words that run across two elements are not found.", required: true },
        { name: "replace", description: "What takes their place; empty removes them. Omit it to only find.", required: false },
        { name: "match_case", description: "true tells capitals from small letters (default false).", required: false, values: ["true", "false"] },
        { name: "screens", description: "Only in these screens, one per line (default all).", required: false },
        NOTE_PARAM,
      ],
      call: (input) => {
        const text = textOf(input, "text") ?? "";
        if (text === "") return Effect.succeed(refused("text is required."));
        const matchCase = flagOf(input, "match_case") === true;
        const only = listed(input["screens"]);
        const screens = only.length === 0 ? undefined : only;
        const to = input["replace"];
        if (typeof to === "string") return draw(idOf(input), input, [{ do: "replace", from: text, to, matchCase, ...(screens === undefined ? {} : { screens }) }], "Replaced.");
        return artifacts.find(turn.projectId, idOf(input), text, matchCase, undefined, screens).pipe(
          Effect.map((all) => ok(all.length === 0 ? `"${text}" is on no drawn screen.` : all.map((f) => `${f.name} (${f.screen}): ${f.count}${f.locked ? ", locked" : ""}: … ${f.around} …`).join("\n"))),
          Effect.catch((e) => Effect.succeed(refused(e.message))),
        );
      },
    },
    {
      name: "design_guides",
      description: "Set a page's layout guides, lines that screens fall in with as the owner drags them, or the column grid drawn over every screen. x and y replace that page's guides of that direction. None of it shows in Play, a share or an export.",
      params: [
        DESIGN,
        { name: "page", description: "The page, by name or id (default the first).", required: false },
        { name: "x", description: "Upright guides: their places in CSS pixels on the page, one per line; none clears them.", required: false },
        { name: "y", description: "Level guides, in the same way.", required: false },
        { name: "columns", description: "The grid's columns over each screen; 0 takes the grid away.", required: false },
        { name: "margin", description: "The grid's side margin in CSS pixels (default 16).", required: false },
        { name: "gutter", description: "The grid's gutter in CSS pixels (default 16).", required: false },
        NOTE_PARAM,
      ],
      call: (input) =>
        worked(
          input,
          (canvas) => {
            const wanted = textOf(input, "page")?.trim().toLowerCase();
            const page = wanted === undefined ? pagesOf(canvas)[0]! : pagesOf(canvas).find((p) => p.id === wanted || p.name.toLowerCase() === wanted);
            if (page === undefined) throw new DesignRefused(DESIGN_COPY.noPage(wanted ?? "", canvas));
            const out: DesignAsk[] = [];
            const taken = new Set(canvas.guides.map((g) => g.id));
            for (const axis of ["x", "y"] as const) {
              const given = input[axis];
              if (given === undefined || given === null) continue;
              for (const g of canvas.guides) if (g.page === page.id && g.axis === axis) out.push({ do: "remove-guide", guide: g.id });
              for (const at of typeof given === "number" ? [String(given)] : listed(Array.isArray(given) ? given.map(String) : given)) {
                if (at.toLowerCase() === "none") continue;
                const guide = freshId("guide", taken);
                taken.add(guide);
                out.push({ do: "guide", guide, page: page.id, axis, at: Number(at) });
              }
            }
            const { columns, margin, gutter } = numbersOf(input, ["columns", "margin", "gutter"]);
            if (columns === 0) out.push({ do: "grid", grid: null });
            else if (columns !== undefined || margin !== undefined || gutter !== undefined) out.push({ do: "grid", grid: { columns: columns ?? canvas.grid?.columns ?? 4, margin: margin ?? canvas.grid?.margin ?? 16, gutter: gutter ?? canvas.grid?.gutter ?? 16 } });
            return out;
          },
          "Set the guides.",
        ),
    },
    {
      name: "design_use_system",
      description: "Put a design system on a design: its values become var(--<name>) in every screen. Call it again after the system changed to take its new values. Read the system first (system_read) and draw with its values and components. A tweak of the same name wins.",
      params: [DESIGN, { name: "system", description: "The design system's id, or none to take it off.", required: true }, NOTE_PARAM],
      call: (input) => {
        const system = textOf(input, "system")?.trim() ?? "";
        const off = system.toLowerCase() === "none";
        return draw(idOf(input), input, [{ do: "system", system: off ? null : system }], off ? "Took the design system off." : "Put the design system on.");
      },
    },
    {
      name: "design_look",
      description: "See a screen as the owner sees it: a picture of the screen, or of one element of it. Look after you draw, and fix what is cut off, crowded or misaligned. Any other artifact's id works too (a page, a whiteboard, a spreadsheet, a design system): then leave screen out.",
      params: [
        { name: "design", description: "The design's id, or another artifact's.", required: true },
        { name: "screen", description: "The screen's name or id. Required for a design.", required: false },
        { name: "selector", description: `One element of it. ${SELECTOR}`, required: false },
        { name: "scale", description: "Pixels to a CSS pixel, 1 to 3 (default 1); more shows detail.", required: false, values: ["1", "2", "3"] },
        { name: "version", description: "The version to look at (default the newest).", required: false },
      ],
      call: (input) => {
        const screen = textOf(input, "screen");
        const selector = textOf(input, "selector");
        return artifacts.exportAs(turn.projectId, { artifactId: idOf(input), version: wholeOf(input, "version", 1), as: "png", scale: Math.min(3, wholeOf(input, "scale", 1) ?? 1), ...(screen === undefined ? {} : { screens: [screen] }), ...(selector === undefined ? {} : { selector }) }).pipe(
          Effect.map((f): TurnToolResult => (f.type === "image/png" ? { text: f.name, isError: false, image: { mimeType: "image/png", data: Buffer.from(f.bytes).toString("base64") } } : refused("Name one screen to look at."))),
          Effect.catch((e) => Effect.succeed(refused(e.message))),
        );
      },
    },
    {
      name: "design_export",
      description:
        "Take screens of a design out as files, when the owner asks for them: png, svg (shapes and words a drawing tool can edit), pdf (a page per screen), html (pages that work by themselves) or zip (every screen with the links between them). Name screens, or pages of the canvas for all that is on them; without either, every screen that shows. The files are put in a temporary folder and their paths answered: copy them to where the owner wants them, or to a sensible place in the project, with your own tools.",
      params: [
        DESIGN,
        { name: "screens", description: "The screens' names or ids, one per line, in the order wanted.", required: false },
        { name: "pages", description: "Pages of the canvas, by name, one per line: every drawn screen on them.", required: false },
        { name: "as", description: "What to take them out as.", required: true, values: FILE_KINDS },
        { name: "scale", description: "png: pixels to a CSS pixel, 1 to 3 (default 2).", required: false, values: ["1", "2", "3"] },
        { name: "background", description: "png and svg: false leaves the page's own background out (default true).", required: false, values: ["true", "false"] },
        { name: "selector", description: `png, svg and html: one element of one screen. ${SELECTOR}`, required: false },
        { name: "version", description: "The version to take (default the newest).", required: false },
        { name: "as_text", description: "svg and html of one screen: true answers with the text itself and makes no file.", required: false, values: ["true", "false"] },
        { name: "offset", description: "With as_text: the character to start from, to read on in a long one (default 0).", required: false },
      ],
      call: (input) =>
        Effect.gen(function* () {
          const as = FILE_KINDS.find((k) => k === textOf(input, "as")?.trim().toLowerCase());
          if (as === undefined) return yield* Effect.fail({ message: `as must be one of ${FILE_KINDS.join(", ")}.` });
          const selector = textOf(input, "selector");
          if (selector !== undefined && (as === "pdf" || as === "zip")) return yield* Effect.fail({ message: "One element can be a png, an svg or html." });
          const version = wholeOf(input, "version", 1);
          const artifactId = idOf(input);
          const canvas = yield* canvasOf(artifactId, version);
          // `screen`: what the tool took before it could take several.
          const screens = yield* Effect.try({ try: () => exportedScreens(canvas, [...listed(input["screen"]), ...listed(input["screens"])], listed(input["pages"])), catch: (e) => ({ message: e instanceof DesignRefused ? e.message : "Aftermath could not read the design; try again." }) });
          const text = flagOf(input, "as_text") === true;
          if (text && (screens.length !== 1 || (as !== "svg" && as !== "html"))) return yield* Effect.fail({ message: "as_text is for one screen, as svg or html." });
          const of = { artifactId, ...(version === undefined ? {} : { version }), screens };
          if (as === "pdf") {
            const title = yield* artifacts.read(turn.projectId, artifactId, version, DESIGN_CANVAS_FILE).pipe(Effect.map((r) => r.artifact.title), Effect.mapError(() => ({ message: NOT_A_DESIGN })));
            return yield* saved([{ name: `${exportName(title)}.pdf`, bytes: yield* artifacts.print(turn.projectId, of, PRINT_A4) }]);
          }
          const file = yield* artifacts.exportAs(turn.projectId, { ...of, as, scale: Math.min(3, wholeOf(input, "scale", 1) ?? 2), clear: flagOf(input, "background") === false, ...(selector === undefined ? {} : { selector }) });
          if (text) {
            const all = Buffer.from(file.bytes).toString("utf8");
            const from = wholeOf(input, "offset", 0) ?? 0;
            const end = Math.min(all.length, from + EXPORT_CHARS);
            return ok(end < all.length ? `${all.slice(from, end)}\n\n[Read on with offset ${end} of ${all.length}.]` : all.slice(from));
          }
          // Several come zipped for the owner's one download; an agent gets them side by side.
          return yield* saved(as !== "zip" && file.name.endsWith(".zip") ? Object.entries(unzipOf(file.bytes)).map(([name, bytes]) => ({ name, bytes })) : [file]);
        }).pipe(Effect.catch((e) => Effect.succeed(refused(e.message)))),
    },
  ];
};
