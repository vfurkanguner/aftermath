import { useCallback, useEffect, useMemo, useState } from "react";
import { type PluginItem, type PluginsList, pluginPartLabels, pluginRepoSourceProblem } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/ui/icon";
import { PageBody, PageHeader } from "@/components/ui/page";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { PluginLogo } from "@/components/brand-logo";
import { call } from "@/data/connection";
import { DISCOVER_PREVIEW, filterPlugins, pluginTitle } from "./skills-view";
import { SearchBox, SkillsPageTitle, rpcErrorText } from "./shared";

/*
 * Plugins (UI v3, design `PluginsSlack`): the plugins the agent's CLI has installed,
 * each with what it adds and a switch (`enabledPlugins` in `~/.claude/settings.json`, as `/plugin`
 * does), and the ones its marketplaces offer (Discover). Installing runs in a chat: Install copies
 * the `/plugin install` command for one. The page head holds the Installed / Discover switch and
 * "Add from a repo" (P8c), which adds a marketplace from a GitHub repo or git URL through the CLI
 * (`AddPluginRepo`); its plugins then show under Discover.
 */

type View = "installed" | "discover";

export function PluginsPanel() {
  const [list, setList] = useState<PluginsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("installed");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [addingRepo, setAddingRepo] = useState(false);
  /** What the last "Add from a repo" added, shown over the list. */
  const [added, setAdded] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await call((c) => c.ListPlugins({}));
    if (r.ok) {
      setList(r.value);
      setError(null);
    } else setError(rpcErrorText(r.error));
  }, []);
  useEffect(() => {
    void load();
    // A plugin installed in a chat or a terminal shows when the window comes back.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const toggle = async (plugin: PluginItem, enabled: boolean) => {
    const set = (on: boolean) =>
      setList((prev) => (prev === null ? prev : { ...prev, installed: prev.installed.map((p) => (p.key === plugin.key ? { ...p, enabled: on } : p)) }));
    set(enabled);
    const r = await call((c) => c.SetPluginEnabled({ key: plugin.key, enabled }));
    if (!r.ok) {
      set(!enabled);
      setError(rpcErrorText(r.error));
    } else setError(null);
  };

  const install = (plugin: PluginItem) => {
    void navigator.clipboard
      ?.writeText(`/plugin install ${plugin.key}`)
      .then(() => setCopied(plugin.key))
      .catch(() => undefined);
  };

  const installed = list?.installed ?? [];
  const discover = useMemo(() => filterPlugins(list?.discover ?? [], query), [list, query]);

  return (
    <div data-testid="plugins-panel" data-view={view} className="flex h-full min-h-0 flex-col bg-bg">
      <PageHeader title={<SkillsPageTitle current="plugins" />}>
        <SegmentedControl size="sm" className="h-7.5" aria-label="Which plugins" value={view} onValueChange={(v) => setView(v as View)}>
          <SegmentedControlItem value="installed" data-testid="plugins-view-installed" className="h-6.5 flex-none px-2.5">
            {list === null ? "Installed" : `Installed · ${installed.length}`}
          </SegmentedControlItem>
          <SegmentedControlItem value="discover" data-testid="plugins-view-discover" className="h-6.5 flex-none px-2.5">
            Discover
          </SegmentedControlItem>
        </SegmentedControl>
        <Button data-testid="plugins-add-repo" variant="outline" size="row" className="px-3 font-semibold has-[>svg]:px-3" onClick={() => setAddingRepo(true)}>
          <Icon name="add" size="auto" className="size-3" />
          Add from a repo
        </Button>
      </PageHeader>

      <PageBody className="max-w-220">
        {error !== null ? (
          <p data-testid="plugins-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}
        {added !== null ? (
          <p data-testid="plugins-added" role="status" className="text-ui-sm text-s3-muted">
            {added}
          </p>
        ) : null}
        {copied !== null ? (
          <p data-testid="plugins-copied" role="status" className="text-ui-sm text-s3-muted">
            Copied <span className="font-mono text-text">/plugin install {copied}</span>: paste it in a thread to install the plugin.
          </p>
        ) : null}

        {list === null ? (
          error === null ? (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : null
        ) : view === "installed" ? (
          <>
            <Section title="Installed">
              {installed.length > 0 ? (
                <Grid testId="plugins-installed">
                  {installed.map((p) => (
                    <PluginCard key={p.key} plugin={p} onToggle={(on) => void toggle(p, on)} />
                  ))}
                </Grid>
              ) : (
                <p data-testid="plugins-empty" className="text-ui-sm text-s3-muted">
                  No plugins yet. Plugins you install with /plugin show here.
                </p>
              )}
            </Section>
            {list.discover.length > 0 ? (
              <Section title="Discover">
                <Grid testId="plugins-discover">
                  {list.discover.slice(0, DISCOVER_PREVIEW).map((p) => (
                    <PluginCard key={p.key} plugin={p} onInstall={() => install(p)} />
                  ))}
                </Grid>
              </Section>
            ) : null}
          </>
        ) : (
          <>
            <SearchBox testId="plugins-search" label="Search plugins" value={query} onChange={setQuery} />
            {discover.length > 0 ? (
              <Grid testId="plugins-discover">
                {discover.map((p) => (
                  <PluginCard key={p.key} plugin={p} onInstall={() => install(p)} />
                ))}
              </Grid>
            ) : (
              <p data-testid="plugins-discover-empty" className="py-6 text-center text-ui-sm text-s3-muted">
                {query.trim() !== "" ? "No plugins match." : "Nothing to discover. Add a marketplace with /plugin marketplace add."}
              </p>
            )}
          </>
        )}
      </PageBody>
      <AddRepoDialog
        open={addingRepo}
        onOpenChange={setAddingRepo}
        onAdded={(marketplaces, plugins) => {
          setAdded(
            marketplaces.length === 0
              ? "Claude Code already knows that repository. Its plugins are under Discover."
              : `Added ${marketplaces.join(", ")}: ${plugins} ${plugins === 1 ? "plugin" : "plugins"} under Discover.`,
          );
          setView("discover");
          void load();
        }}
      />
    </div>
  );
}

/** "Add from a repo": a GitHub owner/repo or git URL, added as a marketplace by the CLI. */
function AddRepoDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: (marketplaces: ReadonlyArray<string>, plugins: number) => void;
}) {
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setSource("");
    setError(null);
  }, [open]);
  const submit = async () => {
    const problem = pluginRepoSourceProblem(source);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const r = await call((c) => c.AddPluginRepo({ source: source.trim() }));
    setBusy(false);
    if (!r.ok) {
      setError(rpcErrorText(r.error));
      return;
    }
    onAdded(r.value.marketplaces, r.value.plugins.length);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent data-testid="plugins-add-repo-dialog" className="sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="text-ui-headline font-bold">Add from a repo</DialogTitle>
          <DialogDescription className="text-ui-sm text-s3-muted">
            Claude Code adds the repository's plugin marketplace, as /plugin marketplace add does. Its plugins show under Discover.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field size="sm" label="Repository" hint="owner/repo, an https:// git URL, or git@host:path">
            <Input
              data-testid="plugins-add-repo-source"
              value={source}
              autoFocus
              spellCheck={false}
              placeholder="acme/claude-plugins"
              className="font-mono"
              disabled={busy}
              onChange={(e) => setSource(e.target.value)}
            />
          </Field>
          {error !== null ? (
            <p data-testid="plugins-add-repo-error" role="alert" className="text-ui-sm text-status-danger">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="row" className="px-3 font-semibold" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button data-testid="plugins-add-repo-submit" type="submit" variant="primary" size="row" className="px-3 font-semibold" disabled={busy}>
              {busy ? <Spinner className="size-3" /> : null}
              {busy ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <h3 className="ml-0.5 text-ui-base font-bold text-text">{title}</h3>
      {children}
    </section>
  );
}

function Grid({ testId, children }: { readonly testId: string; readonly children: React.ReactNode }) {
  return (
    <div data-testid={testId} className="grid grid-cols-2 gap-3">
      {children}
    </div>
  );
}

/** A plugin's mark (its own icon, else its brand's logo, else the neutral fallback), on a 36 px soft tile. */
function PluginMarkTile({ name, icon }: { readonly name: string; readonly icon?: string | undefined }) {
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-s3-fill text-text">
      <PluginLogo name={name} icon={icon} />
    </span>
  );
}

/** One plugin: mark, name and author, its switch (installed) or Install; what it does; what it adds. */
function PluginCard({
  plugin,
  onToggle,
  onInstall,
}: {
  readonly plugin: PluginItem;
  readonly onToggle?: (enabled: boolean) => void;
  readonly onInstall?: () => void;
}) {
  const title = pluginTitle(plugin.name);
  const chips = plugin.parts === undefined ? (plugin.category === "" ? [] : [plugin.category]) : pluginPartLabels(plugin.parts);
  return (
    <article
      data-testid="plugins-card"
      data-key={plugin.key}
      data-installed={plugin.installed}
      className="flex flex-col gap-2.5 rounded-panel border border-sidebar-line bg-surface px-4 py-3.5"
    >
      <div className="flex items-center gap-3">
        <PluginMarkTile name={plugin.name} icon={plugin.icon} />
        <span data-testid="plugins-card-names" className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="truncate text-ui-base font-semibold text-text">{title}</span>
          <span className="truncate text-ui-sm text-s3-muted">{plugin.author}</span>
        </span>
        {onToggle !== undefined ? (
          <Switch data-testid="plugins-switch" checked={plugin.enabled} onCheckedChange={onToggle} aria-label={`${title} enabled`} />
        ) : onInstall !== undefined ? (
          // PluginsSlack: an outline button 28 high, padded 10, the icon 6 from its label.
          <Button
            data-testid="plugins-install"
            variant="outline"
            size="xs"
            className="h-7 gap-1.5 px-2.5 font-semibold has-[>svg]:px-2.5"
            onClick={onInstall}
            title={`Copy /plugin install ${plugin.key}`}
          >
            <Icon name="download" size="sm" />
            Install
          </Button>
        ) : null}
      </div>
      <p className="line-clamp-2 text-ui-base text-s3-muted">{plugin.description || "No description"}</p>
      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {chips.map((c) => (
            <span key={c} data-testid="plugins-chip" className="inline-flex h-5 items-center rounded-sm bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap text-s3-muted">
              {c}
            </span>
          ))}
        </div>
      ) : null}
    </article>
  );
}
