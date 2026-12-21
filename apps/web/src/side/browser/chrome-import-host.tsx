import { useEffect, useState } from "react";
import { useAppSettings } from "@/data/accounts";
import { lazyComponent } from "@/lib/lazy-component";
import {
  onAskChromeImport,
  onOpenChromeImport,
  removeChromeImport,
  useChromeImportStatus,
} from "./chrome-import-store";

const AskOnceDialog = lazyComponent(() => import("./chrome-import-dialogs").then((m) => m.AskOnceDialog));
const ImportDialog = lazyComponent(() => import("./chrome-import-dialogs").then((m) => m.ImportDialog));

/**
 * Thin eager host for Chrome session import dialogs: listens for open events and policy cleanup
 * without subscribing to `useWorkspace()` or pulling the dialog UI into the boot bundle.
 */
export function ChromeImportHost() {
  // Off (by the owner, or a team policy locking it off): no imported sign-in stays in any browser.
  const settings = useAppSettings();
  const status = useChromeImportStatus();
  const off = settings !== null && !settings.browser.chromeImport;
  const imported = status.lastImport !== null || status.projects.length > 0;
  useEffect(() => {
    if (off && imported) void removeChromeImport();
  }, [off, imported]);

  const [askOpen, setAskOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importKey, setImportKey] = useState(0);

  useEffect(() => onAskChromeImport(() => setAskOpen(true)), []);
  useEffect(
    () =>
      onOpenChromeImport(() => {
        setImportKey((k) => k + 1);
        setImportOpen(true);
      }),
    [],
  );

  return (
    <>
      {askOpen ? <AskOnceDialog onClose={() => setAskOpen(false)} /> : null}
      {importOpen ? <ImportDialog key={importKey} onClose={() => setImportOpen(false)} /> : null}
    </>
  );
}
