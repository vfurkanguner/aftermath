/** `worker.ts` with pdf.js, as one script (`vite.config.ts`, `aftermath-pdf-bundles`). */
declare module "virtual:aftermath-pdf-worker" {
  const code: string;
  export default code;
}
/** pdf.js's character tables by file name, base64. */
declare module "virtual:aftermath-pdf-cmaps" {
  const tables: Readonly<Record<string, string>>;
  export default tables;
}
/** pdf.js's own worker, which has no types: only handed to pdf.js. */
declare module "pdfjs-dist/legacy/build/pdf.worker.mjs" {
  export const WorkerMessageHandler: unknown;
}
