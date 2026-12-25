/** Hands the owner a file, by the browser's own download. */
export const download = (name: string, bytes: Uint8Array | string, type: string): void => {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.dataset["testid"] = "artifact-download-link";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
};
export const PDF_TYPE = "application/pdf";
export const fileNameOf = (title: string, fallback = "Artifact"): string => title.replace(/[/\\:*?"<>|]+/g, " ").trim() || fallback;
