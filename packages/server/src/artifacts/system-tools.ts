import {
  applySystemEdits,
  type Artifact,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  type ArtifactFailed,
  artifactMarker,
  type DesignSystem,
  EditRefused,
  freshId,
  parseSystem,
  SYSTEM_TOKEN_KINDS,
  type SystemComponent,
  type SystemEdit,
  systemPage,
  systemText,
  type SystemToken,
  type SystemTokenKind,
  systemWords,
  type TurnTool,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { ArtifactsShape, DocChange } from "./service.js";
import { namesOf, NOTE_PARAM, ok, refused, textOf, wholeOf } from "./tool-input.js";

/* The agents' tools for a design system: its values, components and rules, which designs then use. */

type Input = Readonly<Record<string, unknown>>;

export const systemChange =
  (make: (system: DesignSystem) => ReadonlyArray<SystemEdit>): DocChange =>
  (text, title) => {
    const now = parseSystem(text);
    const next = applySystemEdits(now, make(now));
    return { text: systemText(next), page: systemPage(next, title) };
  };

const kindOf = (id: string, value: string): SystemTokenKind => {
  if (/^#|^(rgb|hsl|oklch|oklab|lab|lch|color)a?\(/i.test(value)) return "color";
  if (/radius|corner|round/.test(id)) return "radius";
  if (/shadow|elevation/.test(id)) return "shadow";
  if (/font|family|typeface/.test(id) && !/^[\d.]/.test(value)) return "font";
  if (/size|text/.test(id)) return "size";
  if (/space|gap|pad|margin|gutter/.test(id)) return "space";
  return "other";
};
const objectsOf = (given: unknown, what: string): Input[] => {
  let v = given;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      throw new EditRefused(`${what} is not valid JSON.`);
    }
  }
  const list: ReadonlyArray<unknown> = Array.isArray(v) ? v : [v];
  if (list.some((i) => typeof i !== "object" || i === null || Array.isArray(i))) throw new EditRefused(`${what} must be a JSON list of objects.`);
  return list as Input[];
};
const has = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
const said = (v: unknown): { readonly note?: string } => (typeof v === "string" && v.trim() !== "" ? { note: v } : {});

/** Values as an agent writes them: `primary: #1f5c44` a line, or a JSON list. What is left out of one there is stays. */
export const tokensFrom = (system: DesignSystem, given: unknown): SystemToken[] => {
  const json = Array.isArray(given) || (typeof given === "string" && /^\s*[[{]/.test(given));
  const raw = json
    ? objectsOf(given, "values")
    : namesOf(given)
        .filter((l) => l.trim() !== "")
        .map((line): Input => {
          const m = /^\s*(?:--)?([^:=\s]+)\s*[:=]\s*(.+?);?\s*$/.exec(line);
          if (m === null) throw new EditRefused(`"${line.trim()}" is not a value. Write one per line, such as primary: #1f5c44.`);
          return { id: m[1], value: m[2] };
        });
  return raw.map((t): SystemToken => {
    const id = String(t["id"] ?? t["name"] ?? "").trim().replace(/^--/, "");
    const old = system.tokens.find((x) => x.id === id);
    const value = has(t["value"]) ? String(t["value"]) : (old?.value ?? "");
    const kind = has(t["kind"]) ? SYSTEM_TOKEN_KINDS.find((k) => k === t["kind"]) : (old?.kind ?? kindOf(id, value));
    if (kind === undefined) throw new EditRefused(`"${String(t["kind"])}" is not a kind. Kinds: ${SYSTEM_TOKEN_KINDS.join(", ")}.`);
    return { id, kind, value, ...(t["note"] === undefined ? (old?.note === undefined ? {} : { note: old.note }) : said(t["note"])) };
  });
};
const componentsFrom = (system: DesignSystem, given: unknown): SystemComponent[] => {
  const taken = new Set([...system.tokens, ...system.components].map((x) => x.id));
  return objectsOf(given, "components").map((c): SystemComponent => {
    const named = String(c["name"] ?? "").trim();
    const old = system.components.find((x) => x.id === c["id"] || (named !== "" && x.name.toLowerCase() === named.toLowerCase()));
    const id = old?.id ?? (/^[a-z][a-z0-9-]{0,30}$/.test(String(c["id"] ?? "")) ? String(c["id"]) : freshId(/^[a-z]/i.test(named) ? named.slice(0, 26) : `part ${named}`.slice(0, 26), taken));
    taken.add(id);
    return { id, name: named === "" ? (old?.name ?? "") : named, html: has(c["html"]) ? String(c["html"]) : (old?.html ?? ""), ...(c["note"] === undefined ? (old?.note === undefined ? {} : { note: old.note }) : said(c["note"])) };
  });
};

const COPY = {
  notFound: "There is no design system with that id in this project. artifact_list lists them.",
  changed: (a: Artifact, opened: boolean, done: string) => `${opened ? artifactMarker({ id: a.id, version: a.version }) : artifactChangedMarker(a.id)} ${done} Design system "${a.title}" (id ${a.id}), version ${a.version}.`,
} as const;

export const systemTools = (artifacts: Pick<ArtifactsShape, "doc" | "docText">, turn: { readonly threadId: string; readonly turnId: string; readonly projectId: string }): ReadonlyArray<TurnTool> => {
  const change = (id: string | undefined, input: Input, make: (system: DesignSystem) => ReadonlyArray<SystemEdit>, done: string) => {
    const title = textOf(input, "title");
    const note = textOf(input, "note");
    return artifacts.doc({ ...turn, kind: "system", ...(id === undefined ? {} : { artifactId: id }), ...(title === undefined ? {} : { title }), ...(note === undefined ? {} : { note }), apply: systemChange(make) }).pipe(
      Effect.map((r) => ok(COPY.changed(r.artifact, r.opened, done))),
      Effect.catch((e) => Effect.succeed(refused(e.message))),
    );
  };
  const given = (input: Input) => (system: DesignSystem): SystemEdit[] => {
    const tokens = has(input["values"]) ? tokensFrom(system, input["values"]) : [];
    const now = { ...system, tokens: [...system.tokens, ...tokens] };
    return [
      ...tokens.map((token) => ({ do: "token", token }) as const),
      ...(has(input["components"]) ? componentsFrom(now, input["components"]) : []).map((component) => ({ do: "component", component }) as const),
      ...(typeof input["rules"] === "string" ? [{ do: "rules", rules: input["rules"] } as const] : []),
    ];
  };
  const idOf = (input: Input): string => textOf(input, "system")?.trim() ?? "";
  const SYSTEM = { name: "system", description: "The design system's id.", required: true } as const;
  const VALUES = { name: "values", description: `One per line, name: value, such as primary: #1f5c44 or radius-card: 12px; or a JSON list of {"id","kind","value","note"}. kind: ${SYSTEM_TOKEN_KINDS.join(", ")} (told from the name and value when left out). Screens read each as var(--<name>).`, required: false } as const;
  const COMPONENTS = { name: "components", description: 'A JSON list of {"name","html","note"}: html is the component as it looks, a piece of HTML with its own <style> that reads the values; note says when it is used.', required: false } as const;
  const RULES = { name: "rules", description: "How it is used, in words: tone, spacing, what to avoid. Replaces the rules there are.", required: false } as const;
  return [
    {
      name: "system_create",
      description:
        "Make a design system the owner sees in Aftermath's side panel: the project's colours, type, spacing, corners and shadows as named values, its components as they look, and its rules. Take them from the project's own code, or from a design; do not invent a brand. Then put it on designs with design_use_system. The owner changes values by hand.",
      params: [{ name: "title", description: `Its name, at most ${ARTIFACT_TITLE_MAX} characters.`, required: true }, VALUES, COMPONENTS, RULES],
      call: (input) => change(undefined, input, given(input), "Made."),
    },
    {
      name: "system_read",
      description: "Read a design system before you draw with it: its values, components and rules; with component, that one's HTML.",
      params: [SYSTEM, { name: "component", description: "A component's name or id, to read its HTML.", required: false }, { name: "version", description: "The version to read (default the newest).", required: false }],
      call: (input) =>
        artifacts.docText(idOf(input), "system", wholeOf(input, "version", 1), turn.projectId).pipe(
          Effect.map((d) => {
            const system = parseSystem(d.text);
            const wanted = textOf(input, "component")?.trim();
            if (wanted === undefined) return ok(`"${d.artifact.title}", version ${d.version}.\n\n${systemWords(system)}`);
            const one = system.components.find((c) => c.id === wanted || c.name.toLowerCase() === wanted.toLowerCase());
            return one === undefined ? refused(`There is no component "${wanted}". The components: ${system.components.map((c) => c.name).join(", ") || "none"}.`) : ok(`${one.name}${one.note === undefined ? "" : `. ${one.note}`}\n\n${one.html}`);
          }),
          Effect.catch((e: ArtifactFailed) => Effect.succeed(refused(e.reason === "not-found" ? COPY.notFound : "Aftermath could not read the design system; try again."))),
        ),
    },
    {
      name: "system_set",
      description: "Add to a design system or change it: values by name, components by name or id. What you leave out stays. A design that uses it keeps the values it has until design_use_system puts the new ones on.",
      params: [SYSTEM, VALUES, COMPONENTS, RULES, NOTE_PARAM],
      call: (input) => change(idOf(input), input, given(input), "Changed."),
    },
    {
      name: "system_remove",
      description: "Take values or components out of a design system.",
      params: [SYSTEM, { name: "ids", description: "Their names, one per line.", required: true }, NOTE_PARAM],
      call: (input) => change(idOf(input), input, () => [{ do: "remove", ids: namesOf(input["ids"]).map((i) => i.trim().replace(/^--/, "")).filter((i) => i !== "") }], "Removed."),
    },
  ];
};
