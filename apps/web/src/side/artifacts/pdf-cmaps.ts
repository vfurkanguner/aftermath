/** The character tables of Asian fonts, by file name: one chunk, loaded when a PDF first needs one. */
export const files = import.meta.glob("../../../node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?inline", import: "default", eager: true }) as Record<string, string>;
