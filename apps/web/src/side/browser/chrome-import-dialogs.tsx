import { useEffect, useMemo, useState } from "react";
import { BrandLogo } from "@/components/brand-logo";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { useAppSettings } from "@/data/accounts";
import { useWorkspace } from "@/data/store";
import {
  CHROME_IMPORT_COPY as COPY,
  chromeBridge,
  failureCopy,
  importProjectIds,
  onAskChromeImport,
  onOpenChromeImport,
  openChromeImport,
  removeChromeImport,
  saveBrowserPrefs,
  setChromeImportStatus,
  useChromeImportStatus,
} from "./chrome-import-store";

/*
 * Chrome session import's two dialogs (card 2026-12-14), mounted once for the window:
 * - the ask-once "Use your Chrome sign-ins here?" (Import from Chrome / Not now / Don't ask again),
 *   shown the first time the browser pane opens; any answer is stored, so it never asks again;
 * - the import itself: the Chrome profile (names and pictures from Chrome's `Local State`), then the
 *   sites (all, or a searchable list with cookie counts), then Import (macOS asks for the Keychain).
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
  return (
    <>
      <AskOnceDialog />
      <ImportDialog />
    </>
  );
}

function AskOnceDialog() {
  const [open, setOpen] = useState(false);
  useEffect(() => onAskChromeImport(() => setOpen(true)), []);
  const answer = (prompt: "not-now" | "never" | "accepted"): void => {
    setOpen(false);
    void saveBrowserPrefs({ chromeImportPrompt: prompt });
    if (prompt === "accepted") openChromeImport();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape or the overlay: the same as Not now (still stored: it never asks again by itself).
        if (!next) answer("not-now");
      }}
    >
      <DialogContent data-testid="chrome-ask" className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader>
          <div className="flex items-center gap-3">
            <BrandLogo id="chrome" size="lg" />
            <DialogTitle>{COPY.askTitle}</DialogTitle>
          </div>
          <DialogDescription>{COPY.askBody}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button data-testid="chrome-ask-never" variant="ghost" onClick={() => answer("never")}>
            {COPY.askNever}
          </Button>
          <Button data-testid="chrome-ask-later" variant="secondary" onClick={() => answer("not-now")}>
            {COPY.askLater}
          </Button>
          <Button data-testid="chrome-ask-import" variant="primary" onClick={() => answer("accepted")}>
            {COPY.askImport}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Step = { readonly kind: "profiles" } | { readonly kind: "sites"; readonly profile: ChromeProfileView };

function ImportDialog() {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "profiles" });
  const [profiles, setProfiles] = useState<readonly ChromeProfileView[] | null>(null);
  const [sites, setSites] = useState<readonly { site: string; cookies: number }[] | null>(null);
  const [allSites, setAllSites] = useState(true);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = useAppSettings();
  const workspace = useWorkspace();
  const allProjects = useMemo(() => (workspace?.projects ?? []).map((e) => e.project.id), [workspace]);
  const projectIds = settings === null ? [] : importProjectIds(settings.browser, allProjects);

  const loadProfiles = (): void => {
    const b = chromeBridge();
    if (b === undefined) return;
    setError(null);
    setProfiles(null);
    void b.profiles().then((r) => {
      if (!r.ok) {
        setError(failureCopy(r.reason));
        setProfiles([]);
        return;
      }
      setProfiles(r.profiles);
    });
  };

  const loadSites = (profile: ChromeProfileView): void => {
    const b = chromeBridge();
    if (b === undefined) return;
    setError(null);
    setSites(null);
    setStep({ kind: "sites", profile });
    void b.sites(profile.dir).then((r) => {
      if (!r.ok) {
        setError(failureCopy(r.reason));
        setSites([]);
        return;
      }
      setSites(r.sites);
    });
  };

  useEffect(
    () =>
      onOpenChromeImport(() => {
        setOpen(true);
        setStep({ kind: "profiles" });
        setAllSites(true);
        setPicked(new Set());
        setQuery("");
        loadProfiles();
      }),
    [],
  );

  const run = (profile: ChromeProfileView): void => {
    const b = chromeBridge();
    if (b === undefined || projectIds.length === 0) return;
    setBusy(true);
    setError(null);
    void b
      .run(profile.dir, profile.name, allSites ? null : [...picked], projectIds)
      .then((r) => {
        if (!r.ok) {
          setError(failureCopy(r.reason));
          return;
        }
        setChromeImportStatus(r.status);
        setOpen(false);
      })
      .finally(() => setBusy(false));
  };

  const shown = (sites ?? []).filter((s) => s.site.includes(query.trim().toLowerCase()));
  const toggle = (site: string): void =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(site)) next.delete(site);
      else next.add(site);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
      <DialogContent data-testid="chrome-import" data-step={step.kind} className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <BrandLogo id="chrome" size="lg" />
            <DialogTitle>{COPY.dialogTitle}</DialogTitle>
          </div>
          <DialogDescription>{step.kind === "profiles" ? COPY.profileStep : `${COPY.sitesStep} · ${step.profile.name}`}</DialogDescription>
        </DialogHeader>
        {step.kind === "profiles" ? (
          <div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
            {profiles === null ? <Spinner /> : null}
            {(profiles ?? []).map((p) => (
              <ListItem
                key={p.dir}
                asChild
                icon={<Avatar name={p.name} seed={p.dir} src={p.avatar} size="md" />}
                title={p.name}
                meta={p.email ?? p.dir}
              >
                <button type="button" data-testid="chrome-profile" data-profile-dir={p.dir} onClick={() => loadSites(p)} />
              </ListItem>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <SegmentedControl value={allSites ? "all" : "pick"} onValueChange={(v) => setAllSites(v === "all")} aria-label={COPY.sitesStep}>
              <SegmentedControlItem value="all" data-testid="chrome-sites-all">
                {COPY.allSites}
              </SegmentedControlItem>
              <SegmentedControlItem value="pick" data-testid="chrome-sites-pick">
                {COPY.pickSites}
              </SegmentedControlItem>
            </SegmentedControl>
            {sites === null ? <Spinner /> : null}
            {!allSites && sites !== null ? (
              <>
                <Input data-testid="chrome-sites-search" aria-label={COPY.search} placeholder={COPY.search} value={query} onChange={(e) => setQuery(e.currentTarget.value)} />
                <div className="flex max-h-64 flex-col gap-1 overflow-y-auto" role="group" aria-label={COPY.sitesStep}>
                  {shown.map((s) => (
                    <label key={s.site} data-testid="chrome-site" data-site={s.site} className="flex items-center gap-2 rounded-md px-3 py-1.5 text-ui-base text-text hover:bg-surface-2">
                      <input type="checkbox" checked={picked.has(s.site)} onChange={() => toggle(s.site)} />
                      <span className="min-w-0 flex-1 truncate">{s.site}</span>
                      <span className="text-ui-sm text-text-muted">{s.cookies}</span>
                    </label>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        )}
        {error === null ? null : (
          <p data-testid="chrome-import-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}
        {projectIds.length === 0 && settings !== null ? <p className="text-ui-sm text-text-muted">Add a project first: the sign-ins go into a project's browser.</p> : null}
        <DialogFooter>
          {step.kind === "sites" ? (
            <>
              <Button variant="secondary" disabled={busy} onClick={() => setStep({ kind: "profiles" })}>
                {COPY.back}
              </Button>
              {error !== null ? (
                <Button variant="secondary" disabled={busy} onClick={() => loadSites(step.profile)}>
                  Try again
                </Button>
              ) : null}
              <Button
                data-testid="chrome-import-start"
                variant="primary"
                disabled={busy || sites === null || projectIds.length === 0 || (!allSites && picked.size === 0)}
                onClick={() => run(step.profile)}
              >
                {busy ? COPY.importing : COPY.start}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={() => setOpen(false)}>
              {COPY.cancel}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
