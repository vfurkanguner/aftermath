import { useSyncExternalStore } from "react";

/** Where an agent brought the owner in a PDF (`pdf_show`), by artifact: taken by its view as it shows. */
export interface PdfPlace {
  readonly page: number;
  readonly find?: string;
}
const places = new Map<string, PdfPlace>();
const listeners = new Set<() => void>();

export const showPdfPlace = (artifactId: string, place: PdfPlace): void => {
  // A new object each time: the same page again brings the owner back to it.
  places.set(artifactId, { ...place });
  for (const l of listeners) l();
};
export const usePdfPlace = (artifactId: string): PdfPlace | undefined =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => places.get(artifactId),
  );
/** Been there: a later look at the PDF starts where the owner left it. */
export const leavePdfPlace = (artifactId: string, place: PdfPlace): void => {
  if (places.get(artifactId) === place) places.delete(artifactId);
};
