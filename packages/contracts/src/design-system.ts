import { Schema } from "effect";
import { EditRefused } from "./doc-edit.js";
import { TWEAK_ID } from "./design-model.js";

/*
 * A design system: named values (colours, type, spacing, radii, shadows), components as they are
 * drawn, and rules in words. An agent makes it from the project or from a design; the owner changes
 * its values by hand. A design that uses it reads the values as `var(--<id>)` in every screen.
 * Browser-safe and pure.
 */

export const SYSTEM_FILE = "system.json";
export const SYSTEM_MAX_TOKENS = 200;
export const SYSTEM_MAX_COMPONENTS = 80;
export const SYSTEM_HTML_MAX = 60_000;
export const SYSTEM_RULES_MAX = 20_000;
export const SYSTEM_NAME_MAX = 60;
export const SYSTEM_NOTE_MAX = 400;
export const SYSTEM_VALUE_MAX = 200;
export const SYSTEM_EDITS_MAX = 300;

export const SYSTEM_TOKEN_KINDS = ["color", "font", "size", "space", "radius", "shadow", "other"] as const;
export type SystemTokenKind = (typeof SYSTEM_TOKEN_KINDS)[number];
export const SYSTEM_KIND_NAMES: Readonly<Record<SystemTokenKind, string>> = { color: "Colours", font: "Typefaces", size: "Type sizes", space: "Spacing", radius: "Corners", shadow: "Shadows", other: "Other values" };

export const SystemToken = Schema.Struct({
  /** Its CSS name, without `--`. */
  id: Schema.String,
  kind: Schema.Literals(SYSTEM_TOKEN_KINDS),
  value: Schema.String,
  /** What it is for. */
  note: Schema.optionalKey(Schema.String),
});
export type SystemToken = typeof SystemToken.Type;
export const SystemComponent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The component drawn: a piece of HTML with its own `<style>`, reading the values. */
  html: Schema.String,
  /** When it is used. */
  note: Schema.optionalKey(Schema.String),
});
export type SystemComponent = typeof SystemComponent.Type;
export const DesignSystem = Schema.Struct({ rules: Schema.String, tokens: Schema.Array(SystemToken), components: Schema.Array(SystemComponent) });
export type DesignSystem = typeof DesignSystem.Type;
export const EMPTY_SYSTEM: DesignSystem = { rules: "", tokens: [], components: [] };

export const SystemEdit = Schema.Union([
  Schema.Struct({ do: Schema.Literal("rules"), rules: Schema.String }),
  /** By id: a new one, or in place of the one there is. */
  Schema.Struct({ do: Schema.Literal("token"), token: SystemToken }),
  Schema.Struct({ do: Schema.Literal("component"), component: SystemComponent }),
  Schema.Struct({ do: Schema.Literal("remove"), ids: Schema.Array(Schema.String) }),
]);
export type SystemEdit = typeof SystemEdit.Type;

/** Nothing in it can end a CSS value, a style element or a script. */
const VALUE = /^[^;{}<>\\\n\r\u2028\u2029]+$/;
const cut = (text: string, max: number): string => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");
const put = <T extends { readonly id: string }>(all: ReadonlyArray<T>, one: T): T[] => (all.some((x) => x.id === one.id) ? all.map((x) => (x.id === one.id ? one : x)) : [...all, one]);
const noteOf = (note: string | undefined): { readonly note?: string } => {
  const clean = cut(note ?? "", SYSTEM_NOTE_MAX);
  return clean === "" ? {} : { note: clean };
};

export const systemValue = (raw: string): string | null => {
  const text = raw.trim();
  return text.length <= SYSTEM_VALUE_MAX && VALUE.test(text) ? text : null;
};

/** The system with the edits, all or none: throws `EditRefused`. */
export const applySystemEdits = (system: DesignSystem, edits: ReadonlyArray<SystemEdit>): DesignSystem =>
  edits.reduce((now, e): DesignSystem => {
    if (e.do === "rules") {
      if (e.rules.length > SYSTEM_RULES_MAX) throw new EditRefused(`rules: at most ${SYSTEM_RULES_MAX} characters.`);
      return { ...now, rules: e.rules.trim() };
    }
    if (e.do === "remove") {
      const gone = new Set(e.ids);
      const known = [...now.tokens, ...now.components].map((x) => x.id);
      const missing = e.ids.find((id) => !known.includes(id));
      if (missing !== undefined) throw new EditRefused(`There is no value or component "${missing}".`);
      return { ...now, tokens: now.tokens.filter((t) => !gone.has(t.id)), components: now.components.filter((c) => !gone.has(c.id)) };
    }
    if (e.do === "token") {
      const { id, kind, note } = e.token;
      const value = systemValue(e.token.value);
      if (!TWEAK_ID.test(id)) throw new EditRefused(`"${id}" is not a name for a value: lower case letters, digits and -, starting with a letter, at most 31 characters.`);
      if (value === null) throw new EditRefused(`"${e.token.value}" is not a value for ${id}: one line of CSS, without ; { } < > or \\.`);
      const tokens = put(now.tokens, { id, kind, value, ...noteOf(note) });
      if (tokens.length > SYSTEM_MAX_TOKENS) throw new EditRefused(`Too many values: at most ${SYSTEM_MAX_TOKENS}.`);
      return { ...now, tokens };
    }
    const { id, html, note } = e.component;
    const name = cut(e.component.name, SYSTEM_NAME_MAX);
    if (!TWEAK_ID.test(id) || name === "") throw new EditRefused("A component needs a name.");
    if (now.tokens.some((t) => t.id === id)) throw new EditRefused(`"${id}" is the name of a value.`);
    if (html.trim() === "" || html.length > SYSTEM_HTML_MAX) throw new EditRefused(`${name}: html is what it looks like, at most ${SYSTEM_HTML_MAX} characters.`);
    const components = put(now.components, { id, name, html, ...noteOf(note) });
    if (components.length > SYSTEM_MAX_COMPONENTS) throw new EditRefused(`Too many components: at most ${SYSTEM_MAX_COMPONENTS}.`);
    return { ...now, components };
  }, system);

/** The edits that make `to` of `from`. */
export const systemDiff = (from: DesignSystem, to: DesignSystem): SystemEdit[] => {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const gone = [...from.tokens, ...from.components].map((x) => x.id).filter((id) => ![...to.tokens, ...to.components].some((x) => x.id === id));
  return [
    ...(gone.length === 0 ? [] : [{ do: "remove", ids: gone } as const]),
    ...(from.rules === to.rules ? [] : [{ do: "rules", rules: to.rules } as const]),
    ...to.tokens.filter((t) => !same(t, from.tokens.find((x) => x.id === t.id))).map((token) => ({ do: "token", token }) as const),
    ...to.components.filter((c) => !same(c, from.components.find((x) => x.id === c.id))).map((component) => ({ do: "component", component }) as const),
  ];
};

/** Throws when it is not one. */
export const parseSystem = (text: string): DesignSystem => (text === "" ? EMPTY_SYSTEM : Schema.decodeUnknownSync(DesignSystem)(JSON.parse(text)));
export const systemText = (system: DesignSystem): string => `${JSON.stringify(system, null, 1)}\n`;
export const systemCss = (system: Pick<DesignSystem, "tokens">): string => `:root{${system.tokens.map((t) => `--${t.id}:${t.value}`).join(";")}}`;

const esc = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const sample = (t: SystemToken): string => {
  const value = `var(--${t.id})`;
  switch (t.kind) {
    case "color":
      return `<i class="chip" style="background:${value}"></i>`;
    case "font":
      return `<span class="words" style="font-family:${value}">The quick brown fox</span>`;
    case "size":
      return `<span class="words" style="font-size:${value}">Aa</span>`;
    case "space":
      return `<i class="bar" style="width:${value}"></i>`;
    case "radius":
      return `<i class="corner" style="border-radius:${value}"></i>`;
    case "shadow":
      return `<i class="corner" style="border:0;box-shadow:${value}"></i>`;
    case "other":
      return "";
  }
};
/** The system on one page, as the owner and a share see it. Each component is in a shadow root, so its CSS stays its own. */
export const systemPage = (system: DesignSystem, title: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>${systemCss(system)}
:host,body{all:initial}body{display:block;margin:0;padding:32px;background:#fff;color:#1b1d1f;font:14px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:960px;margin:0 auto}style,title,script,template{display:none}h1{font-size:24px;margin:0 0 24px}h2{font-size:15px;margin:32px 0 12px}h3{font-size:13px;margin:0}
.list{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px}.token{display:flex;flex-direction:column;gap:6px;min-width:0}
.chip{height:56px;border-radius:8px;border:1px solid #0000001a}.bar{height:16px;max-width:100%;background:#8a9097;border-radius:2px}.corner{width:56px;height:56px;border:1px solid #8a9097;background:#fff}
.words{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;line-height:1.2}code{font:12px ui-monospace,monospace;color:#5f666d;overflow-wrap:anywhere}p{margin:4px 0;color:#5f666d}
.part{border:1px solid #e3e5e8;border-radius:10px;margin:0 0 16px;overflow:hidden}.part header{padding:12px 16px;border-bottom:1px solid #e3e5e8}.stage{padding:24px;overflow:auto}pre{white-space:pre-wrap;font:inherit;margin:0}
</style></head><body><main><h1>${esc(title)}</h1>
${SYSTEM_TOKEN_KINDS.map((kind) => {
  const tokens = system.tokens.filter((t) => t.kind === kind);
  return tokens.length === 0 ? "" : `<h2>${SYSTEM_KIND_NAMES[kind]}</h2><div class="list">${tokens.map((t) => `<div class="token">${sample(t)}<h3>${esc(t.id)}</h3><code>${esc(t.value)}</code>${t.note === undefined ? "" : `<p>${esc(t.note)}</p>`}</div>`).join("")}</div>`;
}).join("\n")}
${system.components.length === 0 ? "" : `<h2>Components</h2>${system.components.map((c) => `<section class="part" data-component="${c.id}"><header><h3>${esc(c.name)}</h3>${c.note === undefined ? "" : `<p>${esc(c.note)}</p>`}</header><div class="stage" data-html="${esc(c.html)}"></div></section>`).join("\n")}`}
${system.rules === "" ? "" : `<h2>Rules</h2><pre>${esc(system.rules)}</pre>`}
</main><script>for(const el of document.querySelectorAll("[data-html]"))el.attachShadow({mode:"open"}).innerHTML=el.dataset.html</script></body></html>
`;

/** What an agent reads of it. */
export const systemWords = (system: DesignSystem): string =>
  [
    system.tokens.length === 0 ? "No values yet." : `Values, each var(--<name>):\n${system.tokens.map((t) => `  --${t.id}: ${t.value} (${t.kind})${t.note === undefined ? "" : ` ${t.note}`}`).join("\n")}`,
    system.components.length === 0 ? "No components yet." : `Components:\n${system.components.map((c) => `  ${c.id}: ${c.name}${c.note === undefined ? "" : `. ${c.note}`}`).join("\n")}`,
    ...(system.rules === "" ? [] : [`Rules:\n${system.rules}`]),
  ].join("\n\n");
