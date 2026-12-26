/** What reads the pictures of a scan (JPEG 2000, JBIG2) and a print's colours: one chunk, loaded when a PDF first needs one. */
export const files = import.meta.glob("../../../node_modules/pdfjs-dist/wasm/{openjpeg,jbig2,qcms_bg}.wasm", { query: "?inline", import: "default", eager: true }) as Record<string, string>;
