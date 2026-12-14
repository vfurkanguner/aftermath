import { useCallback, useEffect, useMemo, useState } from "react";
import { type PluginItem, type PluginsList, pluginPartLabels } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { PluginLogo } from "@/components/brand-logo";
import { call } from "@/data/connection";
import { DISCOVER_PREVIEW, filterPlugins, pluginTitle } from "./skills-view";
import { SearchBox, rpcErrorText } from "./shared";

/*
 * UI v2 Plugins (docs/design/ui-v2/V2Plugins.dc.html, its component Plugins.dc.html): the plugins the agent's CLI has installed,
 * each with what it adds and a switch (`enabledPlugins` in `~/.claude/settings.json`, as `/plugin`
 * does), and the ones its marketplaces offer (Discover). Installing runs in a chat: Install copies
 * the `/plugin install` command for one.
 */

type View = "installed" | "discover";

export function PluginsPanel() {
  const [list, setList] = useState<PluginsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("installed");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);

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
    <div data-testid="plugins-panel" data-view={view} className="flex h-full min-h-0 flex-col overflow-auto bg-bg">
      <div className="mx-auto flex w-full max-w-220 flex-col gap-6 px-8 pt-8 pb-12">
        <header className="flex items-center gap-2">
          <div className="mr-auto flex min-w-0 flex-col gap-1">
            <h2 className="screen-title font-semibold text-text">Plugins</h2>
            <span className="text-ui-sm text-text-muted">Skills, commands and MCP servers, added in one install</span>
          </div>
          <SegmentedControl aria-label="Which plugins" value={view} onValueChange={(v) => setView(v as View)}>
            <SegmentedControlItem value="installed" data-testid="plugins-view-installed">
              {list === null ? "Installed" : `Installed · ${installed.length}`}
            </SegmentedControlItem>
            <SegmentedControlItem value="discover" data-testid="plugins-view-discover">
              Discover
            </SegmentedControlItem>
          </SegmentedControl>
        </header>

        {error !== null ? (
          <p data-testid="plugins-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}
        {copied !== null ? (
          <p data-testid="plugins-copied" role="status" className="text-ui-sm text-text-muted">
            Copied <span className="font-mono text-text">/plugin install {copied}</span>: paste it in a chat to install the plugin.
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
                <EmptyState data-testid="plugins-empty" icon="plugins" title="No plugins yet" description="Plugins you install with /plugin show here." />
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
              <EmptyState
                data-testid="plugins-discover-empty"
                icon="plugins"
                title={query.trim() !== "" ? "No plugins match" : "Nothing to discover"}
                description={query.trim() !== "" ? "Try another word." : "Add a marketplace with /plugin marketplace add, and its plugins show here."}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5">
      <h3 className="text-ui-base font-semibold text-text">{title}</h3>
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

/** A plugin's mark (its own icon, else its brand's logo, else the neutral fallback), on a 36 px tile. */
function PluginMarkTile({ name, icon }: { readonly name: string; readonly icon?: string | undefined }) {
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-card border border-sidebar-line bg-surface-2 text-text">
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
      className="flex flex-col gap-3 rounded-2xl border border-sidebar-line bg-surface p-4"
    >
      <div className="flex items-center gap-3">
        <PluginMarkTile name={plugin.name} icon={plugin.icon} />
        <span data-testid="plugins-card-names" className="flex min-w-0 flex-1 flex-col gap-0.75">
          <span className="truncate text-ui-md font-medium text-text">{title}</span>
          <span className="truncate text-ui-sm text-text-muted">{plugin.author}</span>
        </span>
        {onToggle !== undefined ? (
          <Switch data-testid="plugins-switch" checked={plugin.enabled} onCheckedChange={onToggle} aria-label={`${title} enabled`} />
        ) : onInstall !== undefined ? (
          // Plugins.dc.html: 28 high, padded 10, the icon 6 from its label (Button xs is 24).
          <Button
            data-testid="plugins-install"
            variant="outline"
            size="xs"
            className="h-7 gap-1.5 px-2.5 has-[>svg]:px-2.5"
            onClick={onInstall}
            title={`Copy /plugin install ${plugin.key}`}
          >
            <Icon name="download" size="sm" />
            Install
          </Button>
        ) : null}
      </div>
      <p className="line-clamp-2 text-ui-base text-text-muted">{plugin.description || "No description"}</p>
      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <span key={c} data-testid="plugins-chip" className="inline-flex h-5 items-center rounded-sm bg-sidebar-hover px-1.75 text-ui-xs whitespace-nowrap text-text-muted">
              {c}
            </span>
          ))}
        </div>
      ) : null}
    </article>
  );
}
