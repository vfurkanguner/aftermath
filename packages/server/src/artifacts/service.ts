import type { DesignLiveShape } from "./live.js";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type DesignSticky,
  type AgentId,
  type Artifact,
  ARTIFACT_ENTRY,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_NOTE_MAX,
  ARTIFACT_TITLE_MAX,
  type ArtifactDetail,
  type ArtifactKind,
  ArtifactFailed,
  cleanSelector,
  DESIGN_APART,
  DESIGN_CANVAS_FILE,
  type DesignEdit,
  type DesignFound,
  type DesignScreen,
  designValues,
  type DesignTweak,
  EditRefused,
  type ExportedFile,
  type ExportKind,
  type GrantedDesign,
  type GrantedScreen,
  tweaksTail,
  type HtmlRenderGrant,
  PDF_FILE,
  type PrintPaper,
  type MoveArtifact,
  type MoveArtifactMark,
  type MoveArtifactShare,
  parseSystem,
  SHEET_FILE,
  SYSTEM_FILE,
  WHITEBOARD_FILE,
  zipOf,
} from "@aftermath/contracts";
import { Cause, Clock, Effect, Option, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import * as Threads from "../db/threads.js";
import type { HtmlRendersShape } from "../frames/html-renders.js";
import { pdfWork } from "../pdf/pdf.js";
import { excludedFor, workdirFor } from "../workdir.js";
import { applyDesignChange, brokenLinks, type Canvas, canvasText, DESIGN_COPY, type DesignChange, DesignRefused, EMPTY_CANVAS, findWords, parseCanvas, screenFile, shareLayout } from "./design.js";
import { stickyPage } from "./stickies.js";
import { CLEAR_TAIL, exported, GO_TAIL, oneOrZip, screensZip } from "./export-files.js";
import type { Drawing } from "./printer.js";
import { elementHtml } from "./screen-html.js";
import { readOne, readSource, SOURCE_COPY, type SourceFile, SourceRefused } from "./source.js";
import * as store from "./store.js";

/*
 * Artifacts: publishing keeps a copy of the page's files in the app's data folder
 * (`artifacts/<id>/v<version>/`, owner-only), so a version outlives the chat's worktree and nothing
 * enters the repo. The files are written beside their place and renamed into it, then the rows are
 * stored; a version whose rows failed is removed again. One publish runs at a time.
 *
 * A design changes screen by screen: a turn's first change to one makes its next version (a copy of
 * the last), the turn's later ones are drawn into that version, so one request is one version.
 */

export const ARTIFACTS_DIR = "artifacts";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** The folders this service makes, and nothing else, are the boot sweep's to remove. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNTITLED = "Untitled";
/** The width a page that is no screen is drawn at. */
const PAGE_WIDTH = 1280;
/** CSS pixels in an inch. */
const CSS_INCH = 96;
/** A page being printed: left by a crash, the boot sweep takes it. */
const PRINTING = /^\.print-/;
/** A version the owner made on the canvas themselves. */
const OWNER_NOTE = "Your changes";

export const ARTIFACT_COPY = {
  noVersion: "There is no such version of this artifact.",
  oneSource: "Pass either path or html, not both and not neither.",
  noPrinter: "Making a PDF of a page needs Aftermath's Mac app, which this server runs without. Make the PDF in the project and open it with pdf_open.",
  noPictures: "Making a picture of a page needs Aftermath's Mac app, which this server runs without.",
  notDrawn: "The picture could not be made: the page did not load in time, or what you named is not on it.",
  nothingDrawn: "Nothing is drawn yet.",
  oneScreen: "selector is an element of one screen: name that screen.",
  noSystem: "There is no design system with that id in this project. artifact_list lists them.",
  notPrinted: "The page could not be made a PDF: it did not load in time, or it is empty.",
  printsItself: "That artifact is a PDF already.",
  notPage: (kind: string) => `That artifact is a ${kind}: change it with the ${kind}_ tools.`,
  otherKind: (is: string, wanted: string) => `That artifact is a ${is}, not a ${wanted}.`,
  notFound: "There is no artifact with that id in this project. artifact_list lists them.",
  noTitle: "title is required for a new artifact.",
  failed: "Aftermath could not store the artifact. Nothing was published.",
} as const;

export interface PublishInput {
  readonly threadId: string;
  readonly projectId: string;
  readonly path?: string;
  readonly html?: string;
  readonly title?: string;
  readonly note?: string;
  /** The artifact this is a new version of. */
  readonly artifactId?: string;
  /** In place of `path` and `html`: the files of this earlier version of it. */
  readonly fromVersion?: number;
}

/** What went wrong, for the agent: a refusal it can act on, or the fixed `failed` line. */
export class PublishRefused {
  readonly _tag = "PublishRefused";
  constructor(readonly message: string) {}
}

export interface DesignInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly projectId: string;
  /** The design to change; absent: a new one. */
  readonly artifactId?: string;
  readonly title?: string;
  readonly note?: string;
  /** All or none. */
  readonly change: DesignAsk | ReadonlyArray<DesignAsk>;
}
/** A change as it is asked for: a design system by its id. */
export type DesignAsk = DesignChange | Extract<DesignEdit, { do: "system" }>;
export interface ExportInput {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly as: ExportKind;
  /** A design's screens, by name or id; without any, every one that shows. */
  readonly screens?: ReadonlyArray<string> | undefined;
  /** One element of the one screen. */
  readonly selector?: string | undefined;
  /** A picture's pixels to a CSS pixel (default 2). */
  readonly scale?: number;
  /** A design's pictures without the page's own background. */
  readonly clear?: boolean;
}

export interface DesignChanged {
  readonly artifact: Artifact;
  /** This change made the version (a turn's later ones are drawn into it). */
  readonly opened: boolean;
  readonly screens: ReadonlyArray<{ readonly name: string; readonly drawn: boolean }>;
  readonly tweaks: ReadonlyArray<DesignTweak>;
  /** Links between its screens that lead to none. */
  readonly broken: ReadonlyArray<string>;
}

/** Artifacts that are one document, changed by edits: its file, beside the page a share shows. */
export const DOC_FILES = { whiteboard: WHITEBOARD_FILE, sheet: SHEET_FILE, system: SYSTEM_FILE } as const;
export type DocKind = keyof typeof DOC_FILES;
/** The file that says what an artifact holds. */
const fileOf = (kind: ArtifactKind): string => (kind === "page" ? ARTIFACT_ENTRY : kind === "design" ? DESIGN_CANVAS_FILE : kind === "pdf" ? PDF_FILE : DOC_FILES[kind]);
/** Makes the next PDF of the last one's bytes (null for a new one), or rejects with an `EditRefused`. */
export type PdfChange = (file: Uint8Array | null) => Promise<Uint8Array>;
/** A page to make a PDF of: given whole, in the chat's folder, or an artifact. */
export type PrintSource = { readonly html: string } | { readonly path: string; readonly threadId: string } | { readonly artifactId: string; readonly version?: number; readonly screens?: ReadonlyArray<string> };
/** Makes the next document of the last one's text (empty for a new one), or throws an `EditRefused`. */
export type DocChange = (text: string, title: string) => { readonly text: string; readonly page: string };
export interface DocInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly projectId: string;
  readonly kind: DocKind;
  /** Absent: a new one, which needs a title. */
  readonly artifactId?: string;
  readonly title?: string;
  readonly note?: string;
  readonly apply: DocChange;
}

export type PdfInput = Omit<DocInput, "kind" | "apply"> & {
  /** A version of its own in any case. */
  readonly apart?: boolean;
  readonly apply: PdfChange;
};

export interface ArtifactFiles {
  readonly artifact: Artifact;
  readonly version: number;
  readonly files: ReadonlyArray<string>;
  /** The file that was read. */
  readonly file: string;
  /** The asked file's bytes; null when the version has no such file. */
  readonly bytes: Uint8Array | null;
}

export interface ArtifactPack {
  readonly artifact: Artifact;
  readonly files: ReadonlyArray<SourceFile>;
  readonly screens: ReadonlyArray<{ readonly file: string; readonly name: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }>;
}

export interface ArtifactsShape {
  readonly publish: (input: PublishInput) => Effect.Effect<Artifact, PublishRefused>;
  readonly design: (input: DesignInput) => Effect.Effect<DesignChanged, PublishRefused>;
  /** Every project's without one. */
  readonly list: (projectId?: string) => Effect.Effect<ReadonlyArray<Artifact>, ArtifactFailed>;
  readonly get: (id: string) => Effect.Effect<ArtifactDetail, ArtifactFailed>;
  readonly read: (projectId: string, id: string, version: number | undefined, file: string | undefined) => Effect.Effect<ArtifactFiles, ArtifactFailed>;
  readonly grant: (id: string, version: number) => Effect.Effect<HtmlRenderGrant, ArtifactFailed>;
  /** The owner's own changes to a design. */
  readonly editDesign: (id: string, edits: ReadonlyArray<DesignEdit>) => Effect.Effect<Artifact, ArtifactFailed>;
  /** A file of the chat's folder that an agent names, read as `publish` reads one. */
  readonly projectFile: (projectId: string, threadId: string, path: string, kinds: RegExp, wrong: string) => Effect.Effect<Uint8Array, PublishRefused>;
  /** An agent's change to a whiteboard or a spreadsheet, or a new one. */
  readonly doc: (input: DocInput) => Effect.Effect<{ readonly artifact: Artifact; readonly opened: boolean }, PublishRefused>;
  /** The owner's own. */
  readonly editDoc: (id: string, kind: DocKind, apply: DocChange) => Effect.Effect<Artifact, ArtifactFailed>;
  /** One version of it, as its file has it. */
  readonly docText: (id: string, kind: DocKind, version?: number, projectId?: string) => Effect.Effect<{ readonly artifact: Artifact; readonly version: number; readonly text: string }, ArtifactFailed>;
  /** An agent's change to a PDF, or a new one. */
  readonly pdf: (input: PdfInput) => Effect.Effect<{ readonly artifact: Artifact; readonly opened: boolean }, PublishRefused>;
  /** The owner's own. */
  readonly editPdf: (id: string, apply: PdfChange) => Effect.Effect<Artifact, ArtifactFailed>;
  readonly pdfFile: (id: string, version?: number, projectId?: string) => Effect.Effect<{ readonly artifact: Artifact; readonly version: number; readonly bytes: Uint8Array }, ArtifactFailed>;
  /** A page as a PDF, made by the desktop app. `projectId`: whose artifact it may be. */
  /** One version as files to keep, or a picture of it. `projectId`: whose artifact it may be. */
  readonly exportAs: (projectId: string | null, input: ExportInput) => Effect.Effect<ExportedFile, PublishRefused>;
  /** The words in a design's drawn screens. */
  readonly find: (projectId: string | null, id: string, text: string, matchCase: boolean, version?: number, screens?: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<DesignFound>, PublishRefused>;
  readonly print: (projectId: string | null, source: PrintSource, paper: PrintPaper) => Effect.Effect<Uint8Array, PublishRefused>;
  /** One version of a design, each drawn screen with its frame URL. */
  readonly canvas: (id: string, version: number) => Effect.Effect<GrantedDesign, ArtifactFailed>;
  /** The newest version whole, to share: its files, and a design's drawn screens with the file of each, then the owner's notes as `stickies` has them. */
  readonly pack: (id: string, stickies?: ReadonlyArray<DesignSticky>) => Effect.Effect<ArtifactPack, ArtifactFailed>;
  /** The version a turn drew in a design, when it was the last to change it; else null. */
  readonly drawnIn: (id: string, turnId: string) => number | null;
  /** The owner's: an earlier version's files, published again as the newest. */
  readonly restore: (id: string, version: number) => Effect.Effect<Artifact, ArtifactFailed>;
  /** Sets the title. */
  readonly rename: (projectId: string, id: string, title: string) => Effect.Effect<Artifact, ArtifactFailed>;
  /** Deletes the artifact, every version of it and their files. */
  readonly remove: (projectId: string, id: string) => Effect.Effect<Artifact, ArtifactFailed>;
  /** A thread that works on another machine: what it has here, to compare with there. */
  readonly marks: (threadId: string) => Effect.Effect<ReadonlyArray<MoveArtifactMark>, ArtifactFailed>;
  /** One version whole, to send there; null: there is none. */
  readonly copyOf: (id: string, version: number) => Effect.Effect<MoveArtifact | null, ArtifactFailed>;
  /**
   * Stores a version made there under its own id and number, in this machine's own project and
   * thread. `replace`: also in the place of another version of that number. Without it one that was
   * made here since is left alone, and this fails (`refused`).
   */
  readonly receive: (copy: MoveArtifact, place: { readonly projectId: string; readonly threadId: string }, replace: boolean) => Effect.Effect<void, ArtifactFailed>;
  readonly setShare: (id: string, share: MoveArtifactShare | null) => Effect.Effect<void, ArtifactFailed>;
  /** Boot: removes the folders of artifacts that are gone (their project was removed). */
  readonly sweep: Effect.Effect<void>;
}

/** A file inside the version's own folder, whatever machine names it. */
const safeRelative = (path: string): boolean =>
  // eslint-disable-next-line no-control-regex -- a name with one is refused
  path.length <= 1024 && !/[\\\u0000-\u001f]/.test(path) && path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s.length <= 255 && !s.startsWith(".partial-"));

/** One line, trimmed, at most `max` characters. */
const oneLine = (text: string, max: number): string => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");

const ownerFailure = (e: PublishRefused): ArtifactFailed => new ArtifactFailed({ reason: e.message === ARTIFACT_COPY.failed ? "storage" : e.message === ARTIFACT_COPY.notFound ? "not-found" : "refused" });
const log = (what: string) => Effect.sync(() => console.error(`[server] artifacts: ${what}`));
const fail = (reason: "db" | "not-found" | "storage") => Effect.fail(new ArtifactFailed({ reason }));

export const makeArtifacts = (opts: {
  readonly dataDir: string;
  readonly sql: SqlClient.SqlClient;
  readonly renders: Pick<HtmlRendersShape, "grantArtifact">;
  /** Makes a PDF of a page at a frame URL; null when it could not. Absent: there is no desktop app. */
  readonly printer?: ((url: string, paper: PrintPaper) => Promise<Uint8Array | null>) | undefined;
  /** Makes a picture of one, in the same way. */
  readonly drawer?: ((url: string, drawing: Drawing) => Promise<Uint8Array | null>) | undefined;
  /** Told each stored change of a design (`live.ts`). */
  readonly changed?: DesignLiveShape["changed"] | undefined;
}): ArtifactsShape => {
  const root = join(opts.dataDir, ARTIFACTS_DIR);
  const versionDir = (id: string, version: number): string => join(root, id, `v${version}`);
  const provide = Effect.provideService(SqlClient.SqlClient, opts.sql);
  const tell = opts.changed ?? (() => Effect.void);
  const publishing = Semaphore.makeUnsafe(1);
  /** The version each design got from the turn that changed it last. */
  const drawing = new Map<string, { readonly turnId: string; readonly version: number; /** The owner made this version. */ readonly owner: boolean }>();
  /** A database call: any error or defect of it is the typed `db` failure. */
  const db = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Effect.Effect<A, ArtifactFailed> =>
    effect.pipe(
      provide,
      Effect.catchCause(() => log("a database call failed").pipe(Effect.andThen(fail("db")))),
    );

  const writeVersion = async (id: string, version: number, files: ReadonlyArray<SourceFile>): Promise<void> => {
    const dir = versionDir(id, version);
    const partial = join(root, id, `.partial-${randomUUID()}`);
    try {
      await mkdir(partial, { recursive: true, mode: DIR_MODE });
      for (const file of files) {
        const target = join(partial, file.path);
        await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
        await writeFile(target, file.bytes, { mode: FILE_MODE, flag: "wx" });
      }
      // Left by a publish cut before its rows were stored: no row names this version.
      await rm(dir, { recursive: true, force: true });
      await rename(partial, dir);
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  const filesIn = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
      .sort();

  const filesOf = async (dir: string): Promise<SourceFile[]> =>
    Promise.all((await filesIn(dir)).map(async (path): Promise<SourceFile> => ({ path, bytes: await readFile(join(dir, path)) })));
  const canvasIn = async (dir: string) => parseCanvas(await readFile(join(dir, DESIGN_CANVAS_FILE), "utf8"));

  const sourceOf = (input: PublishInput) =>
    Effect.gen(function* () {
      if (input.fromVersion !== undefined) {
        const found = yield* versionOf(input.artifactId ?? "", input.fromVersion).pipe(Effect.mapError(() => new PublishRefused(ARTIFACT_COPY.noVersion)));
        return yield* Effect.tryPromise({
          try: () => filesOf(found.dir),
          catch: () => new PublishRefused(ARTIFACT_COPY.failed),
        });
      }
      if ((input.path === undefined) === (input.html === undefined)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.oneSource));
      if (input.html !== undefined) {
        const bytes = Buffer.from(input.html, "utf8");
        if (bytes.byteLength > ARTIFACT_MAX_BYTES) return yield* Effect.fail(new PublishRefused(SOURCE_COPY.tooLarge));
        return [{ path: ARTIFACT_ENTRY, bytes }] satisfies SourceFile[];
      }
      const path = input.path ?? "";
      const workdir = yield* workdirFor(input.projectId, input.threadId);
      const excluded = yield* excludedFor(input.threadId);
      return yield* Effect.tryPromise({
        try: async () => readSource(workdir.path, await realpath(workdir.path), excluded, path),
        catch: (error) => new PublishRefused(error instanceof SourceRefused ? error.message : SOURCE_COPY.unreadable(path)),
      });
    });

  const projectFile: ArtifactsShape["projectFile"] = (projectId, threadId, path, kinds, wrong) =>
    Effect.gen(function* () {
      const workdir = yield* workdirFor(projectId, threadId);
      const excluded = yield* excludedFor(threadId);
      return yield* Effect.tryPromise(async () => readOne(workdir.path, await realpath(workdir.path), excluded, path, kinds, wrong));
    }).pipe(
      provide,
      Effect.catchCause((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        const from = error instanceof Cause.UnknownError ? error.cause : error;
        return Effect.fail(new PublishRefused(from instanceof SourceRefused ? from.message : SOURCE_COPY.unreadable(path)));
      }),
    );

  const replaceFile = async (dir: string, path: string, text: string | Uint8Array): Promise<void> => {
    const partial = join(dir, `.partial-${randomUUID()}`);
    try {
      await writeFile(partial, text, { mode: FILE_MODE, flag: "wx" });
      await rename(partial, join(dir, path));
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  /** The version's files, then its rows; files whose rows failed are removed again. */
  const storeVersion = (next: Artifact, files: ReadonlyArray<SourceFile>, note: string | undefined) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() => writeVersion(next.id, next.version, files));
      yield* store.publish(next, oneLine(note ?? "", ARTIFACT_NOTE_MAX)).pipe(
        Effect.tapCause(() =>
          Effect.promise(() => rm(next.version === 1 ? join(root, next.id) : versionDir(next.id, next.version), { recursive: true, force: true }).catch(() => undefined)),
        ),
      );
    });

  /** One publish or design change at a time, whole; what went wrong is a `PublishRefused`. */
  const publishes = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Effect.Effect<A, PublishRefused> =>
    effect.pipe(
      provide,
      Effect.catchCause((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        return error instanceof PublishRefused ? Effect.fail(error) : log("a publish failed").pipe(Effect.andThen(Effect.fail(new PublishRefused(ARTIFACT_COPY.failed))));
      }),
      Effect.uninterruptible,
      publishing.withPermits(1),
    );

  const publish: ArtifactsShape["publish"] = (input) =>
    Effect.gen(function* () {
      const thread = yield* Threads.get(input.threadId);
      if (Option.isNone(thread)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.failed));
      const agent: AgentId = thread.value.agent;
      const previous = input.artifactId === undefined ? Option.none<Artifact>() : yield* store.get(input.artifactId);
      if (input.artifactId !== undefined && (Option.isNone(previous) || previous.value.projectId !== input.projectId)) {
        return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      }
      if (input.fromVersion === undefined && Option.isSome(previous) && previous.value.kind !== "page") {
        return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notPage(previous.value.kind)));
      }
      const title = oneLine(input.title ?? "", ARTIFACT_TITLE_MAX);
      if (Option.isNone(previous) && title === "") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noTitle));
      const files = yield* sourceOf(input);
      const now = yield* Clock.currentTimeMillis;
      const next: Artifact = Option.isSome(previous)
        ? { ...previous.value, title: title === "" ? previous.value.title : title, agent, version: previous.value.version + 1, updatedMs: now }
        : {
            id: randomUUID(),
            projectId: input.projectId,
            threadId: input.threadId,
            kind: "page",
            title: title === "" ? UNTITLED : title,
            agent,
            version: 1,
            createdMs: now,
            updatedMs: now,
          };
      yield* storeVersion(next, files, input.note);
      return next;
    }).pipe(publishes);

  /**
   * One change to an artifact made of parts (a design), whole or not at all. A turn's first makes
   * the next version (a copy of the last), its later ones go into that version; so do the owner's
   * own. `apply` gets a file's text and says what to write, in that order, and what to drop.
   */
  type Written = ReadonlyArray<readonly [path: string, content: string | Uint8Array | null]>;
  const revise = (
    target: { readonly previous: Artifact } | { readonly fresh: Pick<Artifact, "kind" | "title" | "projectId" | "threadId"> },
    by: { readonly turnId: string; readonly agent: AgentId } | "owner",
    note: string | undefined,
    /** A version of its own in any case: what is taken away stays in the one before. */
    apart: boolean,
    apply: (text: (path: string) => string, bytes: (path: string) => Uint8Array | null) => Written | Promise<Written>,
  ) =>
    Effect.gen(function* () {
      const previous = "previous" in target ? target.previous : undefined;
      const old = previous === undefined ? [] : yield* Effect.tryPromise(() => filesOf(versionDir(previous.id, previous.version)));
      const byPath = new Map(old.map((f) => [f.path, f.bytes] as const));
      const writes = yield* Effect.tryPromise({
        try: async () => apply((path) => Buffer.from(byPath.get(path) ?? []).toString("utf8"), (path) => byPath.get(path) ?? null),
        catch: (error) => new PublishRefused(error instanceof DesignRefused || error instanceof EditRefused ? error.message : ARTIFACT_COPY.failed),
      });
      for (const [path, text] of writes) {
        if (text === null) byPath.delete(path);
        else byPath.set(path, typeof text === "string" ? Buffer.from(text, "utf8") : text);
      }
      const all = [...byPath].map(([path, bytes]): SourceFile => ({ path, bytes }));
      if (all.reduce((sum, f) => sum + f.bytes.byteLength, 0) > ARTIFACT_MAX_BYTES) return yield* Effect.fail(new PublishRefused(SOURCE_COPY.tooLarge));
      const now = yield* Clock.currentTimeMillis;
      const last = previous === undefined ? undefined : drawing.get(previous.id);
      const open = last !== undefined && last.version === previous?.version;
      if (!apart && previous !== undefined && open && (by === "owner" ? last.owner : last.turnId === by.turnId)) {
        const dir = versionDir(previous.id, previous.version);
        yield* Effect.tryPromise(async () => {
          for (const [path, text] of writes) if (text !== null) await replaceFile(dir, path, text);
          for (const [path, text] of writes) if (text === null) await rm(join(dir, path), { force: true });
        });
        // Always another time: it is what says the version changed.
        const updatedMs = Math.max(now, previous.updatedMs + 1);
        yield* store.touch(previous.id, updatedMs);
        return { artifact: { ...previous, updatedMs }, opened: false };
      }
      const next: Artifact =
        previous === undefined
          ? { ...("fresh" in target ? target.fresh : target.previous), id: randomUUID(), agent: by === "owner" ? "claude" : by.agent, version: 1, createdMs: now, updatedMs: now }
          : { ...previous, agent: by === "owner" ? previous.agent : by.agent, version: previous.version + 1, updatedMs: now };
      yield* storeVersion(next, all, note);
      // The turn at work when the owner stepped in goes on in the owner's version.
      drawing.set(next.id, by === "owner" ? { turnId: open ? last.turnId : "", version: next.version, owner: true } : { turnId: by.turnId, version: next.version, owner: false });
      return { artifact: next, opened: true };
    });

  /** A design's change as files: the pages first, the canvas that names them last. */
  const designWrites = (changes: ReadonlyArray<DesignChange>, seen: (canvas: Canvas, read: (path: string) => string, before: Canvas) => void) => (text: (path: string) => string) => {
    const files = new Map<string, string | null>();
    const read = (path: string): string => files.get(path) ?? text(path);
    const before = parseCanvas(text(DESIGN_CANVAS_FILE));
    let canvas = before;
    for (const change of changes) {
      const done = applyDesignChange(canvas, change, read);
      canvas = done.canvas;
      for (const [path, html] of done.files) files.set(path, html);
    }
    seen(canvas, read, before);
    return [...files, [DESIGN_CANVAS_FILE, canvasText(canvas)] as const];
  };

  /** The change with the design system it names, as that stands now. */
  const withSystem = (projectId: string, change: DesignAsk) =>
    Effect.gen(function* () {
      if (change.do !== "system") return change;
      if (change.system === null) return { do: "use-system", system: null } satisfies DesignChange;
      const found = Option.getOrUndefined(yield* store.get(change.system.trim()));
      if (found?.kind !== "system" || found.projectId !== projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noSystem));
      const system = parseSystem(yield* Effect.tryPromise(() => readFile(join(versionDir(found.id, found.version), SYSTEM_FILE), "utf8")));
      return { do: "use-system", system: { id: found.id, version: found.version, title: found.title, tokens: system.tokens.map(({ id, value }) => ({ id, value })) } } satisfies DesignChange;
    });

  const design: ArtifactsShape["design"] = (input) =>
    Effect.gen(function* () {
      const thread = yield* Threads.get(input.threadId);
      if (Option.isNone(thread)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.failed));
      const previous = input.artifactId === undefined ? undefined : Option.getOrUndefined(yield* store.get(input.artifactId));
      if (input.artifactId !== undefined && previous?.projectId !== input.projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      if (previous !== undefined && previous.kind !== "design") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.otherKind(previous.kind, "design")));
      const title = oneLine(input.title ?? "", ARTIFACT_TITLE_MAX);
      if (previous === undefined && title === "") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noTitle));
      const changes = yield* Effect.forEach("do" in input.change ? [input.change] : input.change, (c) => withSystem(input.projectId, c));
      let touched: string[] = [];
      let state = { screens: [] as DesignChanged["screens"], broken: [] as string[], tweaks: [] as DesignChanged["tweaks"] };
      const done = yield* revise(
        previous === undefined ? { fresh: { kind: "design", title, projectId: input.projectId, threadId: input.threadId } } : { previous },
        { turnId: input.turnId, agent: thread.value.agent },
        input.note,
        false,
        designWrites(changes, (canvas, read, before) => {
          const was = new Map(before.screens.map((s) => [s.id, JSON.stringify(s)]));
          touched = canvas.screens.filter((s) => was.get(s.id) !== JSON.stringify(s)).map((s) => s.id);
          state = { screens: canvas.screens.map((s) => ({ name: s.name, drawn: s.rev !== null })), broken: brokenLinks(canvas, read), tweaks: canvas.tweaks };
        }),
      );
      yield* tell({ id: done.artifact.id, by: { agent: thread.value.agent, threadId: input.threadId }, screens: touched });
      return { ...done, ...state };
    }).pipe(publishes);

  const editDesign: ArtifactsShape["editDesign"] = (id, edits) =>
    Effect.gen(function* () {
      const previous = Option.getOrUndefined(yield* store.get(id));
      if (previous?.kind !== "design") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      if (edits.length === 0) return previous;
      const changes = yield* Effect.forEach(edits, (e) => withSystem(previous.projectId, e));
      const { artifact } = yield* revise({ previous }, "owner", OWNER_NOTE, edits.some((e) => DESIGN_APART.has(e.do)), designWrites(changes, () => undefined));
      yield* tell({ id, by: null, screens: [] });
      return artifact;
    }).pipe(publishes, Effect.mapError(ownerFailure));

  const docWrites = (kind: DocKind, title: string, apply: DocChange) => (text: (path: string) => string) => {
    const next = apply(text(DOC_FILES[kind]), title);
    return [[ARTIFACT_ENTRY, next.page], [DOC_FILES[kind], next.text]] as const;
  };
  const doc: ArtifactsShape["doc"] = (input) =>
    Effect.gen(function* () {
      const thread = yield* Threads.get(input.threadId);
      if (Option.isNone(thread)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.failed));
      const previous = input.artifactId === undefined ? undefined : Option.getOrUndefined(yield* store.get(input.artifactId));
      if (input.artifactId !== undefined && previous?.projectId !== input.projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      if (previous !== undefined && previous.kind !== input.kind) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.otherKind(previous.kind, input.kind)));
      const title = previous?.title ?? oneLine(input.title ?? "", ARTIFACT_TITLE_MAX);
      if (title === "") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noTitle));
      return yield* revise(
        previous === undefined ? { fresh: { kind: input.kind, title, projectId: input.projectId, threadId: input.threadId } } : { previous },
        { turnId: input.turnId, agent: thread.value.agent },
        input.note,
        false,
        docWrites(input.kind, title, input.apply),
      );
    }).pipe(publishes);
  const editDoc: ArtifactsShape["editDoc"] = (id, kind, apply) =>
    Effect.gen(function* () {
      const previous = Option.getOrUndefined(yield* store.get(id));
      if (previous?.kind !== kind) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      return (yield* revise({ previous }, "owner", OWNER_NOTE, false, docWrites(kind, previous.title, apply))).artifact;
    }).pipe(publishes, Effect.mapError(ownerFailure));

  const pdf: ArtifactsShape["pdf"] = (input) =>
    Effect.gen(function* () {
      const thread = yield* Threads.get(input.threadId);
      if (Option.isNone(thread)) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.failed));
      const previous = input.artifactId === undefined ? undefined : Option.getOrUndefined(yield* store.get(input.artifactId));
      if (input.artifactId !== undefined && previous?.projectId !== input.projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      if (previous !== undefined && previous.kind !== "pdf") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.otherKind(previous.kind, "PDF")));
      const title = previous?.title ?? oneLine(input.title ?? "", ARTIFACT_TITLE_MAX);
      if (title === "") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noTitle));
      return yield* revise(
        previous === undefined ? { fresh: { kind: "pdf", title, projectId: input.projectId, threadId: input.threadId } } : { previous },
        { turnId: input.turnId, agent: thread.value.agent },
        input.note,
        input.apart === true,
        async (_, bytes) => [[PDF_FILE, await input.apply(bytes(PDF_FILE))]],
      );
    }).pipe(publishes);
  const editPdf: ArtifactsShape["editPdf"] = (id, apply) =>
    Effect.gen(function* () {
      const previous = Option.getOrUndefined(yield* store.get(id));
      if (previous?.kind !== "pdf") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      return (yield* revise({ previous }, "owner", OWNER_NOTE, false, async (_, bytes) => [[PDF_FILE, await apply(bytes(PDF_FILE))]])).artifact;
    }).pipe(publishes, Effect.mapError(ownerFailure));

  const get: ArtifactsShape["get"] = (id) =>
    Effect.gen(function* () {
      const artifact = yield* db(store.get(id));
      if (Option.isNone(artifact)) return yield* fail("not-found");
      const detail = { artifact: artifact.value, versions: yield* db(store.versions(id)) };
      if (artifact.value.kind !== "design") return detail;
      // Unreadable files (a disk error) still leave the versions to pick from.
      const canvas = yield* Effect.promise(() => canvasIn(versionDir(id, artifact.value.version)).catch(() => EMPTY_CANVAS));
      return { ...detail, screens: { total: canvas.screens.length, drawn: canvas.screens.filter((s) => s.rev !== null).length } };
    });

  /** The artifact, once `version` is one of its stored ones. */
  const versionOf = (id: string, version: number | undefined) =>
    Effect.gen(function* () {
      const detail = yield* get(id);
      const n = version ?? detail.artifact.version;
      if (!detail.versions.some((v) => v.version === n)) return yield* fail("not-found");
      return { artifact: detail.artifact, version: n, dir: versionDir(id, n) };
    });

  const read: ArtifactsShape["read"] = (projectId, id, version, asked) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.projectId !== projectId) return yield* fail("not-found");
      return yield* Effect.tryPromise({
        try: async (): Promise<ArtifactFiles> => {
          const files = await filesIn(found.dir);
          const file = asked ?? fileOf(found.artifact.kind);
          // Only a listed file is read, so `file` can never leave the version's folder.
          const bytes = files.includes(file) ? await readFile(join(found.dir, file)) : null;
          return { artifact: found.artifact, version: found.version, files, file, bytes };
        },
        catch: () => new ArtifactFailed({ reason: "storage" }),
      });
    });

  const docText: ArtifactsShape["docText"] = (id, kind, version, projectId) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.kind !== kind || (projectId !== undefined && found.artifact.projectId !== projectId)) return yield* fail("not-found");
      const text = yield* Effect.tryPromise({ try: () => readFile(join(found.dir, DOC_FILES[kind]), "utf8"), catch: () => new ArtifactFailed({ reason: "storage" }) });
      return { artifact: found.artifact, version: found.version, text };
    });

  const pdfFile: ArtifactsShape["pdfFile"] = (id, version, projectId) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.kind !== "pdf" || (projectId !== undefined && found.artifact.projectId !== projectId)) return yield* fail("not-found");
      const bytes = yield* Effect.tryPromise({ try: () => readFile(join(found.dir, PDF_FILE)), catch: () => new ArtifactFailed({ reason: "storage" }) });
      return { artifact: found.artifact, version: found.version, bytes };
    });

  const grant: ArtifactsShape["grant"] = (id, version) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.kind === "design" || found.artifact.kind === "pdf") return yield* fail("not-found");
      const dir = yield* Effect.tryPromise({ try: () => realpath(found.dir), catch: () => new ArtifactFailed({ reason: "storage" }) });
      return { url: opts.renders.grantArtifact(found.artifact.projectId, dir, ARTIFACT_ENTRY) };
    });

  const canvas: ArtifactsShape["canvas"] = (id, version) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version);
      if (found.artifact.kind !== "design") return yield* fail("not-found");
      const { dir, stored } = yield* Effect.tryPromise({
        try: async () => ({ dir: await realpath(found.dir), stored: await canvasIn(found.dir) }),
        catch: () => new ArtifactFailed({ reason: "storage" }),
      });
      // One capability for the version's folder, whatever the number of screens.
      const url = opts.renders.grantArtifact(found.artifact.projectId, dir, DESIGN_CANVAS_FILE, true);
      const folder = url.slice(0, url.lastIndexOf("/") + 1);
      return { ...stored, screens: stored.screens.map((s): GrantedScreen => ({ ...s, url: s.rev === null ? null : `${folder}${encodeURIComponent(screenFile(s.id))}` })) };
    });

  /** What a version shows, as pages of their own; `wanted`: these of a design's screens, in this order. */
  const pagesOf = async (artifact: Artifact, dir: string, wanted?: ReadonlyArray<string>, stickies?: ReadonlyArray<DesignSticky>): Promise<ArtifactPack> => {
    const all = await filesOf(dir);
    if (artifact.kind === "page") return { artifact, files: all, screens: [] };
    // The page made of it, not the file it is kept in.
    if (artifact.kind !== "design") return { artifact, files: all.filter((f) => f.path === ARTIFACT_ENTRY), screens: [] };
    const design = await canvasIn(dir);
    const laid = shareLayout(design, stickies);
    const drawn = wanted === undefined ? laid.screens : wanted.flatMap((id) => design.screens.filter((s) => s.id === id && s.rev !== null));
    const tail = Buffer.from(tweaksTail(designValues(design)), "utf8");
    const screens = drawn.map(({ id: screen, name, x, y, width, height }) => ({ file: screenFile(screen), name, x, y, width, height }));
    const files = all.filter((f) => screens.some((s) => s.file === f.path)).map((f) => ({ ...f, bytes: Buffer.concat([f.bytes, tail]) }));
    // Notes alone are nothing to show.
    if (wanted !== undefined || screens.length === 0) return { artifact, files, screens };
    const notes = laid.stickies.map((s) => ({ file: `notes/${s.id}.html`, name: "Note", x: s.x, y: s.y, width: s.width, height: s.height, bytes: Buffer.from(stickyPage(s), "utf8") }));
    return { artifact, files: [...files, ...notes.map(({ file: path, bytes }) => ({ path, bytes }))], screens: [...screens, ...notes.map(({ bytes: _, ...s }) => s)] };
  };
  const pack: ArtifactsShape["pack"] = (id, stickies) =>
    Effect.gen(function* () {
      const { artifact, dir } = yield* versionOf(id, undefined);
      if (artifact.kind === "pdf") return yield* Effect.fail(new ArtifactFailed({ reason: "not-shareable" }));
      return yield* Effect.tryPromise({ try: () => pagesOf(artifact, dir, undefined, stickies), catch: () => new ArtifactFailed({ reason: "storage" }) });
      // Not while a turn draws into this version.
    }).pipe(publishing.withPermits(1));

  /** A copy of these files of their own for as long as `work` needs them: the version may change meanwhile. */
  const laidOut = async <A>(files: ReadonlyArray<SourceFile>, work: (dir: string) => Promise<A>): Promise<A> => {
    const dir = join(root, `.print-${randomUUID()}`);
    try {
      for (const file of files) {
        await mkdir(dirname(join(dir, file.path)), { recursive: true, mode: DIR_MODE });
        await writeFile(join(dir, file.path), file.bytes, { mode: FILE_MODE, flag: "wx" });
      }
      return await work(await realpath(dir));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  /** A design's version, as it stands: its canvas and a reader of its screens. */
  const drawnDesign = (projectId: string | null, id: string, version: number | undefined) =>
    Effect.gen(function* () {
      const found = yield* versionOf(id, version).pipe(Effect.mapError(() => new PublishRefused(ARTIFACT_COPY.notFound)));
      if (projectId !== null && found.artifact.projectId !== projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
      const files = yield* Effect.tryPromise({ try: () => filesOf(found.dir), catch: () => new PublishRefused(ARTIFACT_COPY.failed) });
      const read = (path: string): string => Buffer.from(files.find((f) => f.path === path)?.bytes ?? []).toString("utf8");
      return { ...found, files, read };
    });

  const find: ArtifactsShape["find"] = (projectId, id, text, matchCase, version, wanted) =>
    Effect.gen(function* () {
      const { artifact, read } = yield* drawnDesign(projectId, id, version);
      if (artifact.kind !== "design") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.otherKind(artifact.kind, "design")));
      return yield* Effect.try({
        try: () => findWords(parseCanvas(read(DESIGN_CANVAS_FILE)), text, matchCase, read, wanted),
        catch: (e) => new PublishRefused(e instanceof DesignRefused ? e.message : ARTIFACT_COPY.failed),
      });
    });

  const exportAs: ArtifactsShape["exportAs"] = (projectId, input) =>
    Effect.gen(function* () {
      const { artifact, files, read } = yield* drawnDesign(projectId, input.artifactId, input.version);
      const { as } = input;
      const { drawer } = opts;
      if (artifact.kind === "pdf") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.printsItself));
      const picture = as === "png" || as === "svg";
      const clear = picture && artifact.kind === "design" && input.clear === true;
      if (picture && drawer === undefined) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noPictures));
      const selector = input.selector === undefined ? null : cleanSelector(input.selector.trim());
      if (selector === "") return yield* Effect.fail(new PublishRefused(DESIGN_COPY.noElement(input.selector ?? "")));
      return yield* Effect.tryPromise({
        try: async (): Promise<ExportedFile> => {
          const draw = async (dir: string, file: string, size: { readonly width: number; readonly height: number | null }): Promise<Uint8Array> => {
            const drawn = await drawer!(opts.renders.grantArtifact(artifact.projectId, dir, file), { as: as as Drawing["as"], ...size, selector, scale: Math.min(4, Math.max(0.1, input.scale ?? 2)), ...(clear ? { clear } : {}) });
            if (drawn === null) throw new PublishRefused(ARTIFACT_COPY.notDrawn);
            return drawn;
          };
          if (artifact.kind !== "design") {
            // The page made of it, not the file it is kept in.
            const own = artifact.kind === "page" ? files : files.filter((f) => f.path === ARTIFACT_ENTRY);
            if (as === "zip") return oneOrZip(artifact.title, "zip", [{ name: artifact.title, bytes: zipOf(own) }]);
            if (as === "html") return exported(artifact.title, as, own.find((f) => f.path === ARTIFACT_ENTRY)!.bytes);
            return exported(artifact.title, as, await laidOut(own, (dir) => draw(dir, ARTIFACT_ENTRY, { width: PAGE_WIDTH, height: null })));
          }
          const canvas = parseCanvas(read(DESIGN_CANVAS_FILE));
          const wanted = input.screens?.map((name): DesignScreen => {
            const s = canvas.screens.find((one) => one.id === name) ?? canvas.screens.find((one) => one.name.toLowerCase() === name.trim().toLowerCase());
            if (s === undefined) throw new PublishRefused(DESIGN_COPY.noScreen(name, canvas));
            if (s.rev === null) throw new PublishRefused(DESIGN_COPY.notDrawn(s.name));
            return s;
          });
          const screens = wanted ?? canvas.screens.filter((s) => s.rev !== null && s.hidden !== true);
          if (screens.length === 0) throw new PublishRefused(ARTIFACT_COPY.nothingDrawn);
          if (selector !== null && screens.length > 1) throw new PublishRefused(ARTIFACT_COPY.oneScreen);
          if (selector !== null && !picture) {
            const part = elementHtml(read(screenFile(screens[0]!.id)), selector);
            if (part === null) throw new PublishRefused(DESIGN_COPY.noElement(selector));
            return exported(screens[0]!.name, "html", Buffer.from(part, "utf8"));
          }
          const tail = tweaksTail(designValues(canvas)) + (picture ? "" : GO_TAIL) + (clear ? CLEAR_TAIL : "");
          const pages = screens.map((s) => ({ path: screenFile(s.id), bytes: Buffer.from(read(screenFile(s.id)) + tail, "utf8") }));
          if (as === "zip") return screensZip(artifact.title, screens.map((s) => ({ ...s, file: screenFile(s.id) })), pages);
          if (as === "html") return oneOrZip(artifact.title, as, pages.map((f, i) => ({ name: screens[i]!.name, bytes: f.bytes })));
          return laidOut(pages, async (dir) => {
            const drawn: { readonly name: string; readonly bytes: Uint8Array }[] = [];
            for (const s of screens) drawn.push({ name: s.name, bytes: await draw(dir, screenFile(s.id), { width: s.width, height: s.height }) });
            return oneOrZip(artifact.title, as, drawn);
          });
        },
        catch: (error) => (error instanceof PublishRefused ? error : new PublishRefused(ARTIFACT_COPY.failed)),
      });
    });

  const print: ArtifactsShape["print"] = (projectId, source, paper) =>
    Effect.gen(function* () {
      const { printer } = opts;
      if (printer === undefined) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.noPrinter));
      let project = projectId ?? "";
      let made: Pick<ArtifactPack, "files" | "screens">;
      if ("artifactId" in source) {
        const found = yield* versionOf(source.artifactId, source.version).pipe(Effect.mapError(() => new PublishRefused(ARTIFACT_COPY.notFound)));
        if (projectId !== null && found.artifact.projectId !== projectId) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.notFound));
        if (found.artifact.kind === "pdf") return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.printsItself));
        project = found.artifact.projectId;
        made = yield* Effect.tryPromise({ try: () => pagesOf(found.artifact, found.dir, source.screens), catch: () => new PublishRefused(ARTIFACT_COPY.failed) });
        if (found.artifact.kind === "design" && made.screens.length === 0) return yield* Effect.fail(new PublishRefused(ARTIFACT_COPY.nothingDrawn));
      } else {
        const files = yield* sourceOf({ threadId: "", projectId: project, ...source }).pipe(
          provide,
          Effect.catchCause((cause) => {
            const error = Option.getOrUndefined(Cause.findErrorOption(cause));
            return Effect.fail(error instanceof PublishRefused ? error : new PublishRefused(ARTIFACT_COPY.failed));
          }),
        );
        made = { files, screens: [] };
      }
      return yield* Effect.tryPromise({
        try: async () => {
          return laidOut(made.files, async (real) => {
            const one = async (file: string, on: PrintPaper): Promise<Uint8Array> => {
              const bytes = await printer(opts.renders.grantArtifact(project, real, file), on);
              if (bytes === null) throw new PublishRefused(ARTIFACT_COPY.notPrinted);
              return bytes;
            };
            if (made.screens.length === 0) return one(ARTIFACT_ENTRY, paper);
            // A page per screen, at the screen's own size.
            const pages: Uint8Array[] = [];
            for (const s of made.screens) pages.push(await one(s.file, { width: s.width / CSS_INCH, height: s.height / CSS_INCH, landscape: false, margin: 0, numbers: false, own: false }));
            // A screen that runs a little over its height is still one page.
            return (await pdfWork("arrange", pages[0]!, { parts: pages.map((file, i) => (i === 0 ? { pages: "1" } : { file, pages: "1" })) })).file;
          });
        },
        catch: (error) => (error instanceof PublishRefused ? error : new PublishRefused(ARTIFACT_COPY.notPrinted)),
      });
    });

  /** The project's own artifact, or `not-found`. */
  const owned = (projectId: string, id: string) =>
    get(id).pipe(Effect.flatMap((d) => (d.artifact.projectId === projectId ? Effect.succeed(d.artifact) : fail("not-found"))));

  const retitle: ArtifactsShape["rename"] = (projectId, id, title) =>
    Effect.gen(function* () {
      const artifact = yield* owned(projectId, id);
      const clean = oneLine(title, ARTIFACT_TITLE_MAX);
      if (clean === "") return artifact;
      yield* db(store.setTitle(id, clean));
      return { ...artifact, title: clean };
    }).pipe(publishing.withPermits(1));

  const restore: ArtifactsShape["restore"] = (id, version) =>
    Effect.gen(function* () {
      const { artifact, dir } = yield* versionOf(id, version);
      const next: Artifact = { ...artifact, version: artifact.version + 1, updatedMs: yield* Clock.currentTimeMillis };
      yield* Effect.tryPromise(() => filesOf(dir)).pipe(
        Effect.flatMap((files) => storeVersion(next, files, `Restored version ${version}`)),
        provide,
        Effect.catchCause(() => log("a restore failed").pipe(Effect.andThen(fail("storage")))),
      );
      yield* tell({ id, by: null, screens: [] });
      return next;
    }).pipe(Effect.uninterruptible, publishing.withPermits(1));

  const drawnIn: ArtifactsShape["drawnIn"] = (id, turnId) => {
    const last = drawing.get(id);
    return last?.turnId === turnId ? last.version : null;
  };

  const remove: ArtifactsShape["remove"] = (projectId, id) =>
    Effect.gen(function* () {
      const artifact = yield* owned(projectId, id);
      yield* db(store.remove(id));
      drawing.delete(id);
      // Files left by a failed removal have no row: the next boot's sweep takes them.
      yield* Effect.promise(() => rm(join(root, artifact.id), { recursive: true, force: true }).catch(() => undefined));
      return artifact;
    }).pipe(Effect.uninterruptible, publishing.withPermits(1));

  const copyOf: ArtifactsShape["copyOf"] = (id, version) =>
    Effect.gen(function* () {
      const artifact = Option.getOrUndefined(yield* db(store.get(id)));
      const row = artifact === undefined ? undefined : (yield* db(store.versions(id))).find((v) => v.version === version);
      if (artifact === undefined || row === undefined) return null;
      const files = yield* Effect.tryPromise({ try: () => filesOf(versionDir(id, version)), catch: () => new ArtifactFailed({ reason: "storage" }) });
      return { artifact, version: row, files };
      // Not while a turn draws into this version.
    }).pipe(publishing.withPermits(1));

  const receive: ArtifactsShape["receive"] = (copy, place, replace) =>
    Effect.gen(function* () {
      const { version, files } = copy;
      const paths = new Set(files.map((f) => f.path));
      const sound =
        ID.test(copy.artifact.id) && Number.isInteger(version.version) && version.version >= 1 && version.version <= copy.artifact.version && files.length > 0 && paths.size === files.length &&
        files.every((f) => safeRelative(f.path)) && files.reduce((sum, f) => sum + f.bytes.byteLength, 0) <= ARTIFACT_MAX_BYTES;
      if (!sound) return yield* Effect.fail(new ArtifactFailed({ reason: "refused" }));
      const now = Option.getOrUndefined(yield* db(store.get(copy.artifact.id)));
      // Another project's artifact is never reached through this thread.
      if (now !== undefined && (now.projectId !== place.projectId || now.kind !== copy.artifact.kind)) return yield* Effect.fail(new ArtifactFailed({ reason: "refused" }));
      // Nor another thread's, unless that one left this machine (it came back under a new id).
      if (now !== undefined && now.threadId !== null && now.threadId !== place.threadId) {
        const held = yield* db(opts.sql<{ moveState: string | null }>`SELECT move_state AS "moveState" FROM threads WHERE id = ${now.threadId}`);
        if (held[0] !== undefined && held[0].moveState !== "moved") return yield* Effect.fail(new ArtifactFailed({ reason: "refused" }));
      }
      const newest = version.version === copy.artifact.version;
      if (now !== undefined && !replace) {
        const held = (yield* db(store.versions(now.id))).find((v) => v.version === version.version);
        const goesOn = held === undefined ? version.version > now.version || !newest : held.createdMs === version.createdMs && (!newest || (version.version === now.version && copy.artifact.updatedMs >= now.updatedMs));
        if (!goesOn) return yield* Effect.fail(new ArtifactFailed({ reason: "refused" }));
      }
      const artifact: Artifact = { ...copy.artifact, title: oneLine(copy.artifact.title, ARTIFACT_TITLE_MAX) || UNTITLED, projectId: place.projectId, threadId: place.threadId };
      yield* Effect.tryPromise({ try: () => writeVersion(artifact.id, version.version, files), catch: () => new ArtifactFailed({ reason: "storage" }) });
      yield* db(store.receive(artifact, { ...version, note: oneLine(version.note, ARTIFACT_NOTE_MAX) }, newest));
      // What a turn or the owner drew into here is not the newest state any more.
      drawing.delete(artifact.id);
      yield* tell({ id: artifact.id, by: null, screens: [] });
    }).pipe(Effect.uninterruptible, publishing.withPermits(1));

  const sweep = Effect.gen(function* () {
    // The folders first: one made after this read is not looked at.
    const names = yield* Effect.promise(() => readdir(root).then((n) => n, () => [] as string[]));
    const live = yield* db(store.allIds);
    for (const name of names) {
      if (!PRINTING.test(name) && (!ID.test(name) || live.has(name))) continue;
      yield* Effect.promise(() => rm(join(root, name), { recursive: true, force: true }).catch(() => undefined));
    }
  }).pipe(publishing.withPermits(1), Effect.ignore);

  return { publish, design, editDesign, projectFile, doc, editDoc, docText, pdf, editPdf, pdfFile, print, exportAs, find, canvas, list: (projectId) => db(store.list(projectId)), get, read, grant, pack, drawnIn, restore, rename: retitle, remove, marks: (threadId) => db(store.marks(threadId)), copyOf, receive, setShare: (id, share) => db(store.setShare(id, share)), sweep };
};
