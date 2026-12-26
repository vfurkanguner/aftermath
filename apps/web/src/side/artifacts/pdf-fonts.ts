/** The fonts a PDF may name without carrying them: one chunk, loaded when a PDF first needs one. */
export const files = import.meta.glob("../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", { query: "?inline", import: "default", eager: true }) as Record<string, string>;
