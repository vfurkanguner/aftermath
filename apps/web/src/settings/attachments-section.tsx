import { type AttachmentPrefs } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

const MB = 1_048_576;
const UPDATE_FAILED = "Could not save the change. Try again.";
const INVALID = "Enter a size in MB, more than 0.";

interface CapRow {
  readonly key: keyof AttachmentPrefs;
  readonly label: string;
  readonly hint: string;
}

const ROWS: ReadonlyArray<CapRow> = [
  {
    key: "pdfMaxBytes",
    label: "Largest PDF",
    hint: "Claude reads a PDF itself when it is small enough (up to 8 MB and 100 pages, about 12 MB per thread); a bigger one is handed over as a file.",
  },
  {
    key: "textInlineMaxBytes",
    label: "Text put in the message",
    hint: "JSON, logs, code and other text up to this size go into the message (256 KB per message in all); a bigger file is handed over as a file.",
  },
  {
    key: "fileMaxBytes",
    label: "Largest other file",
    hint: "Archives, documents and anything else are saved and handed to Claude as a file it can open.",
  },
];

/** `25`, `2`, `0.5`: a byte count as MB with at most two decimals. */
const toMb = (bytes: number): string => String(Math.round((bytes / MB) * 100) / 100);

/** One cap: a number of MB, saved when the field loses focus or Enter is pressed. */
function CapField({ row, prefs, onSave }: { row: CapRow; prefs: AttachmentPrefs; onSave: (next: AttachmentPrefs) => void }) {
  const stored = toMb(prefs[row.key]);
  const [draft, setDraft] = useState(stored);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setDraft(stored), [stored]);
  const commit = (): void => {
    const mb = Number(draft);
    if (!Number.isFinite(mb) || mb <= 0) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const bytes = Math.round(mb * MB);
    if (bytes !== prefs[row.key]) onSave({ ...prefs, [row.key]: bytes });
  };
  return (
    <SettingRow label={row.label} hint={invalid ? INVALID : row.hint}>
      <div className="flex shrink-0 items-center gap-1.5">
        <Input
          data-testid={`attachment-cap-${row.key}`}
          aria-label={`${row.label}, in MB`}
          aria-invalid={invalid}
          inputMode="decimal"
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          className="h-8 w-20 text-right"
        />
        <span className="text-ui-sm text-text-muted">MB</span>
      </div>
    </SettingRow>
  );
}

/** Attachments: the size caps per kind (owner request 2026-12-10). Images and videos keep fixed limits. */
export function AttachmentsSection({ attachments }: { readonly attachments: AttachmentPrefs }) {
  const [error, setError] = useState<string | null>(null);
  const save = (next: AttachmentPrefs): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ attachments: next })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="settings-attachments" title="Attachments">
      {ROWS.map((row) => (
        <CapField key={row.key} row={row} prefs={attachments} onSave={save} />
      ))}
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
