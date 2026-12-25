import type { Artifact, ArtifactKind } from "@aftermath/contracts";

/* What the Artifacts gallery shows, pure. */

export type GalleryKind = "all" | ArtifactKind;
export const GALLERY_KINDS: ReadonlyArray<{ readonly value: GalleryKind; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "design", label: "Designs" },
  { value: "page", label: "Pages" },
];
export const kindLabel = (kind: ArtifactKind): string => (kind === "design" ? "Design" : "Page");

/** `projectId` null: every project's. */
export const filterArtifacts = (all: readonly Artifact[], by: { readonly kind: GalleryKind; readonly projectId: string | null; readonly query: string }): Artifact[] => {
  const words = by.query.trim().toLocaleLowerCase().split(/\s+/);
  return all.filter(
    (a) => (by.kind === "all" || a.kind === by.kind) && (by.projectId === null || a.projectId === by.projectId) && words.every((w) => a.title.toLocaleLowerCase().includes(w)),
  );
};
