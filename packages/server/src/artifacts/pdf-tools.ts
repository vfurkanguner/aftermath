import {
  type Artifact,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  type ArtifactFailed,
  artifactMarker,
  EditRefused,
  panelMarker,
  PDF_COLOR_NAMES,
  PDF_NOTE_MAX,
  type PdfColor,
  type PdfEdit,
  PRINT_A4,
  PRINT_LETTER,
  type PrintPaper,
  type TurnTool,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { pdfWork } from "../pdf/pdf.js";
import type { PdfInfo, PdfPart } from "../pdf/protocol.js";
import type { ArtifactsShape, PdfChange, PublishRefused } from "./service.js";
import { flagOf, NOTE_PARAM, ok, refused, textOf, wholeOf } from "./tool-input.js";

/*
 * The agents' PDF tools: open one from the project or make one of a page, read and search its text,
 * highlight with notes, fill its form, take its pages apart and join others, and bring the owner to
 * a page. The project's own file is never written.
 */

type Input = Readonly<Record<string, unknown>>;
const READ_CHARS = 40_000;
const HITS = 30;
const FIELDS_SHOWN = 200;
const PDF_ONLY = "path must be a .pdf file.";

const COPY = {
  notFound: "There is no PDF with that id in this project. artifact_list lists them.",
  failed: "Aftermath could not read the PDF; try again.",
  changed: (a: Artifact, opened: boolean, done: string) =>
    `${opened ? artifactMarker({ id: a.id, version: a.version }) : artifactChangedMarker(a.id)} ${done} PDF "${a.title}" (id ${a.id}), version ${a.version}.`,
} as const;

/** What a PDF is, for the agent that opened it or asked. */
const about = (i: PdfInfo): string => {
  const lines = [`${i.pages} ${i.pages === 1 ? "page" : "pages"}, ${i.size[0]} × ${i.size[1]} pt.${i.title === "" ? "" : ` Titled "${i.title}" by its maker.`}${i.signed ? " It is signed: a change here breaks the signature." : ""}`];
  if (i.outline.length > 0) lines.push("Contents:", ...i.outline.map((o) => `${"  ".repeat(Math.min(4, o.depth + 1))}${o.title}${o.page === null ? "" : `, page ${o.page}`}`));
  if (i.fields.length > 0) {
    lines.push("Form fields (pdf_fill):", ...i.fields.slice(0, FIELDS_SHOWN).map((f) => `  ${f.name} (${f.kind}, page ${f.page}${f.options === undefined ? "" : `: ${f.options.slice(0, 40).join(" | ")}`}) = ${JSON.stringify(f.value)}`));
    if (i.fields.length > FIELDS_SHOWN) lines.push(`  and ${i.fields.length - FIELDS_SHOWN} more`);
  }
  if (i.marks.length > 0) lines.push("Highlights:", ...i.marks.map((m) => `  ${m.id}, page ${m.page}: "${m.text}"${m.note === "" ? "" : ` (note: ${m.note})`}`));
  return lines.join("\n");
};

const paperOf = (input: Input): PrintPaper => {
  const base = textOf(input, "paper")?.trim().toLowerCase() === "letter" ? PRINT_LETTER : PRINT_A4;
  return { ...base, landscape: flagOf(input, "landscape") === true, numbers: flagOf(input, "page_numbers") === true, ...(flagOf(input, "margins") === false ? { margin: 0 } : {}) };
};

const jsonOf = (v: unknown, what: string): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    throw new EditRefused(`${what} is not valid JSON.`);
  }
};

export const pdfTools = (
  artifacts: Pick<ArtifactsShape, "pdf" | "pdfFile" | "print" | "projectFile">,
  turn: { readonly threadId: string; readonly turnId: string; readonly projectId: string },
): ReadonlyArray<TurnTool> => {
  const answered = <E extends { readonly message: string }>(run: Effect.Effect<string, E>) =>
    run.pipe(
      Effect.map(ok),
      Effect.catch((e) => Effect.succeed(refused(e.message))),
    );
  const work = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (e) => ({ message: e instanceof EditRefused ? e.message : COPY.failed }) });
  const failure = (e: ArtifactFailed) => ({ message: e.reason === "not-found" ? COPY.notFound : COPY.failed });
  const idOf = (input: Input): string => textOf(input, "pdf")?.trim() ?? "";
  const store = (id: string | undefined, input: Input, apply: PdfChange, apart = false) => {
    const title = textOf(input, "title");
    const note = textOf(input, "note");
    return artifacts.pdf({ ...turn, ...(id === undefined ? {} : { artifactId: id }), ...(title === undefined ? {} : { title }), ...(note === undefined ? {} : { note }), apart, apply });
  };
  /** A new PDF of these bytes, or a new version of `into`. */
  const keep = (bytes: Uint8Array, input: Input, into: string | undefined, done: string) =>
    Effect.gen(function* () {
      // Read first: what is no PDF is never kept.
      const info = yield* work(() => pdfWork("info", bytes, {}));
      const r = yield* store(into, input, async () => bytes, into !== undefined);
      return `${COPY.changed(r.artifact, r.opened, done)}\n${about(info)}`;
    });
  const change = (input: Input, edits: ReadonlyArray<PdfEdit>, done: (marked: number) => string) => {
    let marked = 0;
    return answered(
      store(idOf(input), input, async (file) => {
        const r = await pdfWork("edit", file ?? new Uint8Array(), { edits });
        marked = r.marked;
        return r.file;
      }).pipe(Effect.map((r) => COPY.changed(r.artifact, r.opened, done(marked)))),
    );
  };
  const fileAt = (path: string): Effect.Effect<Uint8Array, PublishRefused> => artifacts.projectFile(turn.projectId, turn.threadId, path, /\.pdf$/i, PDF_ONLY);
  const versionIn = (input: Input): number | undefined => wholeOf(input, "version", 1);

  const PDF = { name: "pdf", description: "The PDF's id.", required: true } as const;
  const VERSION = { name: "version", description: "The version to read (default the newest).", required: false } as const;
  const INTO = { name: "pdf", description: "The id of the PDF this is a new version of. Omit it for a new one.", required: false } as const;
  const TITLE = { name: "title", description: `Its name, at most ${ARTIFACT_TITLE_MAX} characters. Required for a new one.`, required: false } as const;

  return [
    {
      name: "pdf_open",
      description:
        "Open a PDF of the project in Aftermath's side panel, where the owner reads it with you: a contract, a paper, a manual. Aftermath keeps a copy; the file stays as it is. Answers with its pages, contents, form fields and highlights. To have the owner look at a passage, highlight it (pdf_highlight) and show the page (pdf_show).",
      params: [{ name: "path", description: "The .pdf file in this chat's folder.", required: true }, TITLE, INTO, NOTE_PARAM],
      call: (input) => {
        const path = textOf(input, "path")?.trim();
        if (path === undefined) return Effect.succeed(refused(PDF_ONLY));
        const named = textOf(input, "title") === undefined && idOf(input) === "" ? { ...input, title: path.split("/").at(-1)!.replace(/\.pdf$/i, "") } : input;
        return answered(fileAt(path).pipe(Effect.flatMap((bytes) => keep(bytes, named, idOf(input) || undefined, `Opened ${path}.`))));
      },
    },
    {
      name: "pdf_create",
      description:
        "Make a PDF and show it to the owner in Aftermath's side panel: an invoice, a report, a letter, a handout. Give the page as html, as path (an .html file or a folder with its index.html), or an artifact to print (a page, a design with a page per screen, a spreadsheet, a whiteboard). Write the HTML for paper: self-contained, inline CSS, no network, @page for size and margins, break-inside: avoid on what must stay whole, break-before: page for a new page. Read it back with pdf_read to see how the pages fall.",
      params: [
        TITLE,
        { name: "html", description: "The whole document, as HTML.", required: false },
        { name: "path", description: "In place of html: an .html file in this chat's folder, or a folder with an index.html.", required: false },
        { name: "artifact", description: "In place of html: the id of an artifact to print.", required: false },
        { name: "paper", description: "The sheet (default a4). The page's own @page size wins.", required: false, values: ["a4", "letter"] },
        { name: "landscape", description: "true turns the sheet on its side.", required: false, values: ["true", "false"] },
        { name: "margins", description: "false prints to the edge of the sheet (default true).", required: false, values: ["true", "false"] },
        { name: "page_numbers", description: "true puts the page number at the foot of each page.", required: false, values: ["true", "false"] },
        INTO,
        NOTE_PARAM,
      ],
      call: (input) => {
        const html = textOf(input, "html");
        const path = textOf(input, "path")?.trim();
        const artifactId = textOf(input, "artifact")?.trim();
        const given = [html, path, artifactId].filter((v) => v !== undefined);
        if (given.length !== 1) return Effect.succeed(refused("Pass one of html, path or artifact."));
        if (textOf(input, "title") === undefined && idOf(input) === "") return Effect.succeed(refused("title is required for a new PDF."));
        const source = html !== undefined ? { html } : path !== undefined ? { path, threadId: turn.threadId } : { artifactId: artifactId! };
        return answered(artifacts.print(turn.projectId, source, paperOf(input)).pipe(Effect.flatMap((bytes) => keep(bytes, input, idOf(input) || undefined, "Made it."))));
      },
    },
    {
      name: "pdf_read",
      description: "Read a PDF: how many pages it has, its contents, form fields and highlights, then the text of the pages asked for. A page with no text is a picture (a scan): say so rather than guess what it says.",
      params: [PDF, { name: "pages", description: "Which pages, such as 1-3, 7 or 12- (default from the first, as far as fits).", required: false }, VERSION],
      call: (input) =>
        answered(
          Effect.gen(function* () {
            const file = yield* artifacts.pdfFile(idOf(input), versionIn(input), turn.projectId).pipe(Effect.mapError(failure));
            const pages = textOf(input, "pages");
            const info = yield* work(() => pdfWork("info", file.bytes, {}));
            const read = yield* work(() => pdfWork("text", file.bytes, { pages: pages ?? "1-", max: READ_CHARS }));
            const body = read.pages.map((p) => `--- page ${p.page} ---\n${p.text === "" ? "(no text on this page)" : p.text}`).join("\n\n");
            return `"${file.artifact.title}", version ${file.version}. ${about(info)}\n\n${body}${read.next === null ? "" : `\n\nRead on with pages ${read.next}-.`}`;
          }),
        ),
    },
    {
      name: "pdf_search",
      description: "Find words in a PDF, whatever their case: the pages they are on, with the text around them.",
      params: [PDF, { name: "text", description: "The words to find.", required: true }, VERSION],
      call: (input) => {
        const query = textOf(input, "text");
        if (query === undefined) return Effect.succeed(refused("text is required."));
        return answered(
          Effect.gen(function* () {
            const file = yield* artifacts.pdfFile(idOf(input), versionIn(input), turn.projectId).pipe(Effect.mapError(failure));
            const r = yield* work(() => pdfWork("find", file.bytes, { query, max: HITS }));
            if (r.total === 0) return `"${query}" is not in "${file.artifact.title}".`;
            return `"${query}" is there ${r.total === 1 ? "once" : `${r.total} times`}.${r.total > HITS ? ` The first ${HITS}:` : ""}\n${r.hits.map((h) => `page ${h.page}: …${h.around}…`).join("\n")}`;
          }),
        );
      },
    },
    {
      name: "pdf_highlight",
      description:
        "Highlight passages of a PDF for the owner, each with a note if you have something to say about it: a clause to look at, a claim with no source, a number that is wrong. Give each passage word for word as pdf_read shows it. The highlights are in the file: they are there in every PDF reader once it is downloaded. remove takes highlights away, by the ids pdf_read gives.",
      params: [
        PDF,
        { name: "passages", description: 'A JSON list: [{"text":"thirty days\' notice","page":3,"note":"The usual is 90.","color":"yellow"}]. page keeps it to one page (without it every place is marked); color is yellow, green, blue or pink.', required: false },
        { name: "remove", description: 'A JSON list of highlights to take away: [{"id":"38R","page":3}].', required: false },
        NOTE_PARAM,
      ],
      call: (input) => {
        try {
          const list = (key: string): ReadonlyArray<Record<string, unknown>> => {
            const v = input[key];
            if (v === undefined || v === null || v === "") return [];
            const all = jsonOf(v, key);
            return (Array.isArray(all) ? all : [all]).map((x) => (typeof x === "object" && x !== null ? (x as Record<string, unknown>) : { text: String(x) }));
          };
          const marks = list("passages").map((p, i): PdfEdit => {
            const text = textOf(p, "text");
            if (text === undefined) throw new EditRefused(`passages: number ${i + 1} has no text.`);
            const color = textOf(p, "color")?.trim().toLowerCase() ?? "yellow";
            if (!PDF_COLOR_NAMES.includes(color as PdfColor)) throw new EditRefused(`color must be one of ${PDF_COLOR_NAMES.join(", ")}.`);
            const page = wholeOf(p, "page", 1);
            return { do: "mark", text, color: color as PdfColor, note: (textOf(p, "note") ?? "").slice(0, PDF_NOTE_MAX), ...(page === undefined ? {} : { page }) };
          });
          const gone = list("remove").map((p): PdfEdit => ({ do: "unmark", mark: textOf(p, "id")?.trim() ?? "", page: wholeOf(p, "page", 1) ?? 0 }));
          if (marks.length + gone.length === 0) return Effect.succeed(refused("Give passages to highlight, or remove."));
          return change(input, [...gone, ...marks], (n) => [gone.length === 0 ? "" : `Removed ${gone.length}.`, marks.length === 0 ? "" : `Highlighted ${n} ${n === 1 ? "place" : "places"}.`].filter((s) => s !== "").join(" "));
        } catch (e) {
          return Effect.succeed(refused(e instanceof EditRefused ? e.message : COPY.failed));
        }
      },
    },
    {
      name: "pdf_fill",
      description: "Fill the form fields of a PDF. pdf_read lists them with their kinds and values. Leave a signature, and anything the owner has not told you, to them.",
      params: [PDF, { name: "fields", description: 'A JSON object of field names and values: {"tenant":"Ada Park","agree":"on","term":"2 years"}. A checkbox takes on or off, a choice one of its options.', required: true }, NOTE_PARAM],
      call: (input) => {
        try {
          const all = jsonOf(input["fields"], "fields");
          if (typeof all !== "object" || all === null || Array.isArray(all) || Object.keys(all).length === 0) return Effect.succeed(refused('fields must be a JSON object, such as {"name": "Ada Park"}.'));
          const edits = Object.entries(all).map(([field, v]): PdfEdit => ({ do: "fill", field, value: v === true ? "on" : v === false ? "off" : v === null || v === undefined ? "" : String(v) }));
          return change(input, edits, () => `Filled ${edits.length} ${edits.length === 1 ? "field" : "fields"}.`);
        } catch (e) {
          return Effect.succeed(refused(e instanceof EditRefused ? e.message : COPY.failed));
        }
      },
    },
    {
      name: "pdf_pages",
      description:
        "Put the pages of a PDF in another order, leave some out, repeat them, or join in pages of other PDFs. parts is the whole new document in order; without title it becomes the next version of this PDF, with title a new PDF beside it (to split one, call this once per piece).",
      params: [
        PDF,
        { name: "parts", description: 'A JSON list, in the order wanted: [{"pages":"1-3"},{"path":"annex.pdf"},{"pdf":"<another PDF\'s id>","pages":"2"},{"pages":"5-"}]. A part with neither path nor pdf is of this PDF; without pages it is every page.', required: true },
        { name: "title", description: "Makes a new PDF of this name, and leaves this one as it is.", required: false },
        NOTE_PARAM,
      ],
      call: (input) =>
        answered(
          Effect.gen(function* () {
            const given = yield* work(async () => {
              const all = jsonOf(input["parts"], "parts");
              if (!Array.isArray(all) || all.length === 0 || all.length > 200) throw new EditRefused('parts must be a JSON list, such as [{"pages":"1-3"}].');
              return all.map((p) => (typeof p === "string" ? { pages: p } : (p as Input)));
            });
            const file = yield* artifacts.pdfFile(idOf(input), undefined, turn.projectId).pipe(Effect.mapError(failure));
            // A file named twice is read once, and its pages stay one document's.
            const files = new Map<string, Uint8Array>();
            const parts: PdfPart[] = [];
            for (const p of given) {
              const path = textOf(p, "path")?.trim();
              const other = textOf(p, "pdf")?.trim();
              const pages = p["pages"] === undefined || p["pages"] === null || p["pages"] === "" ? undefined : String(p["pages"]);
              const key = path !== undefined ? `path:${path}` : other !== undefined && other !== file.artifact.id ? `pdf:${other}` : undefined;
              if (key !== undefined && !files.has(key)) {
                files.set(key, yield* path !== undefined ? fileAt(path) : artifacts.pdfFile(other!, undefined, turn.projectId).pipe(Effect.map((o) => o.bytes), Effect.mapError(failure)));
              }
              parts.push({ ...(key === undefined ? {} : { file: files.get(key)! }), ...(pages === undefined ? {} : { pages }) });
            }
            let count = 0;
            const apart = textOf(input, "title") !== undefined;
            const r = yield* store(
              apart ? undefined : file.artifact.id,
              input,
              async (now) => {
                const made = await pdfWork("arrange", apart || now === null ? file.bytes : now, { parts });
                count = made.pages;
                return made.file;
              },
              true,
            );
            return COPY.changed(r.artifact, r.opened, `It has ${count} ${count === 1 ? "page" : "pages"} now.`);
          }),
        ),
    },
    {
      name: "pdf_show",
      description: "Bring the owner to a page of a PDF: the side panel opens on it. With text, the words are found and lit up for them, without marking the file.",
      params: [PDF, { name: "page", description: "The page.", required: false }, { name: "text", description: "Words on it to light up.", required: false }],
      call: (input) =>
        answered(
          Effect.gen(function* () {
            const file = yield* artifacts.pdfFile(idOf(input), undefined, turn.projectId).pipe(Effect.mapError(failure));
            const find = textOf(input, "text")?.replace(/\s+/g, " ").trim().slice(0, 200);
            let page = wholeOf(input, "page", 1);
            if (find !== undefined) {
              const r = yield* work(() => pdfWork("find", file.bytes, { query: find, max: 2_000 }));
              const at = page === undefined ? r.hits[0] : r.hits.find((h) => h.page === page);
              if (at === undefined) return yield* Effect.fail({ message: `"${find}" is not ${page === undefined ? "in this PDF" : `on page ${page}`}.` });
              page = at.page;
            }
            return `${panelMarker({ do: "open", tab: "artifacts", item: file.artifact.id, line: page ?? 1, ...(find === undefined ? {} : { find }) })} The owner sees page ${page ?? 1} of "${file.artifact.title}".`;
          }),
        ),
    },
  ];
};
