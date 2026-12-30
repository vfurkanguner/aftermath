import type { CloneFailed, GithubRepo, GithubRepos } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { shortAgo } from "@/shell/sidebar-details";

const FAILED: Readonly<Record<CloneFailed["reason"], string>> = {
  invalid: "Type a repository's address, or owner/repo for GitHub.",
  exists: "A folder of that name is already in your code folder. Open that folder instead.",
  failed: "Could not clone it. Check the name, and that git can reach it with your account.",
};

/** Why there is no list; cloning by name works all the same. */
const NO_LIST: Readonly<Record<Exclude<GithubRepos["state"], "ok">, string>> = {
  "no-gh": "Install the GitHub CLI (gh) to pick from your repositories.",
  "no-auth": "Run `gh auth login` in a terminal to pick from your repositories.",
  error: "Could not load your repositories.",
};

export const matchRepos = (repos: readonly GithubRepo[], query: string): readonly GithubRepo[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return repos.filter((r) => words.every((w) => r.name.toLowerCase().includes(w)));
};

/**
 * What Enter and Clone take. A full name or a URL is taken as written (it may be someone else's, like
 * one of the listed ones); a word is a search, and takes the first one listed.
 */
export const repoToClone = (hits: readonly GithubRepo[], query: string): string => {
  const text = query.trim();
  if (text === "") return "";
  const exact = hits.find((r) => r.name.toLowerCase() === text.toLowerCase());
  return (exact ?? (text.includes("/") ? undefined : hits[0]))?.name ?? text;
};

/** Clone a repository: one of the GitHub account's, a name on GitHub, or any address, cloned into the code folder and added as a project. */
export function CloneForm({ onDone, testId, className }: { readonly onDone: (projectId: string) => void; readonly testId: string; readonly className?: string }) {
  const [query, setQuery] = useState("");
  const [list, setList] = useState<GithubRepos | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** The repository being cloned. */
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.ListGithubRepos({})).then((r) => {
      if (!live) return;
      setNow(Date.now());
      setList(r.ok ? r.value : { state: "error", repos: [] });
    });
    return () => {
      live = false;
    };
  }, []);
  const hits = matchRepos(list?.repos ?? [], query);
  const chosen = repoToClone(hits, query);

  const clone = async (repo: string): Promise<void> => {
    if (busy !== null || repo === "") return;
    setBusy(repo);
    setError(null);
    const cloned = await call((c) => c.CloneRepo({ repo }));
    if (!cloned.ok) {
      setBusy(null);
      setError(FAILED[(cloned.error as Partial<CloneFailed> | undefined)?.reason ?? "failed"]);
      return;
    }
    const added = await call((c) => c.AddProject({ path: cloned.value.path }));
    setBusy(null);
    if (added.ok) onDone(added.value.id);
    else setError(`Could not add ${cloned.value.path}`);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(root.current?.querySelectorAll<HTMLElement>("input, [role=option]") ?? []);
    const at = rows.indexOf(e.target as HTMLElement);
    if (at === -1) return;
    // This list's own arrows, not those of a menu it sits in.
    e.preventDefault();
    e.stopPropagation();
    rows[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  };
  return (
    <div ref={root} className={cn("flex flex-col gap-2", className)} onKeyDown={onKeyDown}>
      <div className="flex items-center gap-2">
        <Input
          data-testid={`${testId}-input`}
          aria-label="Clone a repository"
          autoFocus
          className="min-w-0 flex-1 rounded-lg"
          placeholder={list?.state === "ok" ? "Search, or paste any repository's URL" : "owner/repo, or any repository's URL"}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            void clone(chosen);
          }}
        />
        <Button type="button" data-testid={`${testId}-submit`} variant="primary" size="sm" className="font-semibold" disabled={busy !== null || chosen === ""} onClick={() => void clone(chosen)}>
          {busy === null ? "Clone" : "Cloning…"}
        </Button>
      </div>
      {list === null ? (
        <span data-testid={`${testId}-loading`} className="flex items-center gap-2 text-ui-sm text-text-muted">
          <Spinner className="size-3.5" />
          Loading your repositories…
        </span>
      ) : list.state !== "ok" ? (
        <span data-testid={`${testId}-no-list`} className="text-ui-sm text-text-muted">
          {NO_LIST[list.state]}
        </span>
      ) : hits.length === 0 ? null : (
        <div role="listbox" aria-label="Your repositories" data-testid={`${testId}-repos`} className="-mx-1 flex max-h-64 flex-col overflow-y-auto overscroll-contain px-1 py-0.5">
          {hits.map((r) => {
            const slash = r.name.indexOf("/") + 1;
            return (
              <button
                key={r.name}
                type="button"
                role="option"
                aria-selected={r.name === chosen}
                data-testid={`${testId}-repo`}
                data-repo={r.name}
                disabled={busy !== null}
                className={cn(
                  "flex h-9 w-full shrink-0 items-center gap-2 rounded-lg px-2.5 text-left text-ui-base outline-none hover:bg-s3-fill focus-visible:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring",
                  (r.name === chosen || r.name === busy) && "bg-s3-fill",
                )}
                onClick={() => void clone(r.name)}
              >
                <span title={r.name} className="min-w-0 flex-1 truncate text-text-muted">
                  {r.name.slice(0, slash)}
                  <span className="font-medium text-text">{r.name.slice(slash)}</span>
                </span>
                {r.private ? <Icon name="lock" size="sm" aria-label="Private" className="shrink-0 text-text-muted" /> : null}
                {r.name === busy ? <Spinner className="size-3.5" /> : r.pushedAt === null ? null : <span className="shrink-0 text-ui-sm text-text-muted">{shortAgo(r.pushedAt, now)}</span>}
              </button>
            );
          })}
        </div>
      )}
      {error === null ? null : (
        <span role="alert" data-testid={`${testId}-error`} className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}
