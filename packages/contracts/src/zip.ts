import { unzipSync, type Zippable, zipSync } from "fflate";

/** Files as one zip; a picture is stored as it is, it does not get smaller. */
export const zipOf = (files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>): Uint8Array =>
  zipSync(Object.fromEntries(files.map((f) => [f.path, [new Uint8Array(f.bytes), { level: /\.(png|jpe?g|gif|webp|avif|woff2|mp4|webm|zip)$/i.test(f.path) ? 0 : 6 }]])) as Zippable);
export const unzipOf = (zip: Uint8Array): Readonly<Record<string, Uint8Array>> => unzipSync(zip);
