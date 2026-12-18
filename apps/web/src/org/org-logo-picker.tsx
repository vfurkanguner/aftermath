import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { LOGO_COPY, LOGO_PICK_ACCEPT, logoFromFile } from "./org-logo-file";

/*
 * Upload logo (UI v3 `CreateOrgSheetSlack`, P8c): a button that opens the file picker, scales the
 * picked image (`org-logo-file.ts`) and hands back the logo; with a logo set, Remove beside it. The
 * hint (or why the pick failed) sits under the button, as in the design.
 */
export function OrgLogoPicker({
  logo,
  onPicked,
  busy = false,
  error = null,
  testId,
}: {
  readonly logo: string | undefined;
  /** The new logo, or null for Remove. */
  readonly onPicked: (logo: string | null) => void;
  readonly busy?: boolean;
  /** An error from whoever stores it (the cloud refused it). */
  readonly error?: string | null;
  readonly testId: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = problem ?? error;
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex items-center gap-1.5">
        <Button type="button" size="sm" variant="secondary" data-testid={`${testId}-upload`} disabled={busy} onClick={() => input.current?.click()}>
          <Icon name="image" size="sm" />
          {logo === undefined ? LOGO_COPY.upload : LOGO_COPY.change}
        </Button>
        {logo === undefined ? null : (
          <Button type="button" size="sm" variant="ghost" data-testid={`${testId}-remove`} disabled={busy} onClick={() => onPicked(null)}>
            {LOGO_COPY.remove}
          </Button>
        )}
      </span>
      <span data-testid={`${testId}-hint`} role={shown === null ? undefined : "alert"} className={shown === null ? "text-ui-sm text-text-muted" : "text-ui-sm text-status-danger"}>
        {shown ?? LOGO_COPY.hint}
      </span>
      <input
        ref={input}
        data-testid={`${testId}-file`}
        type="file"
        accept={LOGO_PICK_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file === undefined) return;
          void logoFromFile(file).then((r) => {
            if ("error" in r) setProblem(r.error);
            else {
              setProblem(null);
              onPicked(r.logo);
            }
          });
        }}
      />
    </span>
  );
}
