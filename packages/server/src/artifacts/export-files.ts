import { ARTIFACT_ENTRY, type ExportedFile, type ExportKind, zipOf } from "@aftermath/contracts";
import { escapeHtml } from "./screen-html.js";
import type { SourceFile } from "./source.js";

/* An artifact as files to keep: their names, and pages that work with no Aftermath around. Pure. */

const TYPES: Readonly<Record<ExportKind, string>> = { png: "image/png", svg: "image/svg+xml", html: "text/html", zip: "application/zip" };

export const exportName = (title: string): string => title.replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "") || "Artifact";
export const exported = (name: string, as: ExportKind, bytes: Uint8Array): ExportedFile => ({ name: `${exportName(name)}.${as}`, type: TYPES[as], bytes });

/** One file as it is, several as a zip. */
export const oneOrZip = (title: string, as: ExportKind, files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>): ExportedFile => {
  if (files.length === 1) return exported(files[0]!.name, as, files[0]!.bytes);
  const taken = new Set<string>();
  return exported(
    title,
    "zip",
    zipOf(
      files.map((f) => {
        const base = exportName(f.name);
        let path = `${base}.${as}`;
        for (let n = 2; taken.has(path.toLowerCase()); n++) path = `${base} ${n}.${as}`;
        taken.add(path.toLowerCase());
        return { path, bytes: f.bytes };
      }),
    ),
  );
};

/** What Play does with `data-go`, for a screen opened as a file. */
export const GO_TAIL = `\n<script>addEventListener("click",(e)=>{const el=e.target instanceof Element&&e.target.closest("[data-go]");if(!el)return;const to=el.getAttribute("data-go");if(!/^[\\w-]+$/.test(to))return;e.preventDefault();to==="back"?history.back():location.href=(to==="restart"?"index":to)+".html"})</script>\n`;

/** Takes the page's own background away, for a picture with nothing behind it. */
export const CLEAR_TAIL = "\n<style>html,body{background:transparent!important}</style>\n";

interface ZippedScreen {
  readonly file: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}
const SHOWN_WIDTH = 280;
/** The screens as a folder: a page that shows them all, and each on its own, with the links between them. */
export const screensZip = (title: string, screens: ReadonlyArray<ZippedScreen>, files: ReadonlyArray<SourceFile>): ExportedFile => {
  const cards = screens.map((s) => {
    const scale = SHOWN_WIDTH / s.width;
    return `<a href="${s.file}"><span style="height:${Math.round(s.height * scale)}px"><iframe src="${s.file}" tabindex="-1" loading="lazy" title="${escapeHtml(s.name).replace(/"/g, "&quot;")}" style="width:${s.width}px;height:${s.height}px;transform:scale(${scale.toFixed(4)})"></iframe></span>${escapeHtml(s.name)}</a>`;
  });
  const index = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{margin:0;padding:32px;background:#f4f5f6;color:#1b1d1f;font:14px/1.5 -apple-system,system-ui,sans-serif}h1{font-size:20px;margin:0 0 24px}main{display:flex;flex-wrap:wrap;gap:32px}a{color:inherit;text-decoration:none;width:${SHOWN_WIDTH}px}span{display:block;overflow:hidden;background:#fff;border-radius:10px;box-shadow:0 0 0 1px #0000001a;margin-bottom:8px}iframe{border:0;transform-origin:0 0;pointer-events:none}</style></head>
<body><h1>${escapeHtml(title)}</h1><main>${cards.join("\n")}</main></body></html>
`;
  // A screen may have the name of the page that shows them all.
  const own = files.some((f) => f.path === ARTIFACT_ENTRY);
  return exported(title, "zip", zipOf([...files, { path: own ? "all screens.html" : ARTIFACT_ENTRY, bytes: Buffer.from(index, "utf8") }]));
};
