import { type EditorTarget, readSheetFile, type Workbook } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { call } from "@/data/connection";
import { DocFrame } from "../artifacts/doc-frame";
import { PdfBody } from "../artifacts/pdf-view";
import { SheetBody } from "../artifacts/sheet-view";

type Shown = { readonly kind: "pdf"; readonly bytes: Uint8Array } | { readonly kind: "sheet"; readonly book: Workbook };

/** A PDF or a spreadsheet of the project, to look at. `at` changes with the file on disk. */
export function ViewedFile({ projectId, target, path, at }: { projectId: string; target: EditorTarget; path: string; at: string }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stale = false;
    const read = async (): Promise<Shown | null> => {
      const r = await call((c) => c.EditorReadBytes({ projectId, target, path }));
      if (!r.ok) return null;
      const { bytes } = r.value;
      return /\.pdf$/i.test(path) ? { kind: "pdf", bytes } : { kind: "sheet", book: readSheetFile(path, bytes).book };
    };
    void read()
      .catch(() => null)
      .then((next) => {
        if (stale) return;
        setFailed(next === null);
        if (next !== null) setShown(next);
      });
    return () => {
      stale = true;
    };
  }, [projectId, target, path, at]);
  const title = path.split("/").at(-1)!.replace(/\.\w+$/, "");
  return (
    <div data-testid="editor-viewed-file" className="flex min-h-0 flex-1 flex-col">
      <DocFrame loaded={shown !== null && !failed} failed={failed}>
        {shown === null ? null : shown.kind === "pdf" ? <PdfBody title={title} bytes={shown.bytes} edit={null} /> : <SheetBody title={title} book={shown.book} edits={null} />}
      </DocFrame>
    </div>
  );
}
