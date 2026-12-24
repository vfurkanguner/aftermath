import { useEffect, useMemo, useState } from "react";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { fileIconOf } from "@/scm/file-icon";
import { focusEditor, listFiles, openFile, setQuickOpen } from "./editor-store";
import { fuzzyRank } from "./editor-view";

/*
 * ⌘P in the Editor: every file of the checkout (tracked and untracked, `.gitignore` respected),
 * fuzzy-matched as you type (our own ranking: cmdk's filter is off, so 50 000 paths stay fast).
 */

const SHOWN = 50;

export function QuickOpen({ tabId, open }: { tabId: string; open: boolean }) {
  const [query, setQuery] = useState("");
  const [paths, setPaths] = useState<readonly string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setError(null);
    let live = true;
    void listFiles(tabId).then((r) => {
      if (!live) return;
      if (r.ok) setPaths(r.paths);
      else setError(r.why);
    });
    return () => {
      live = false;
    };
  }, [open, tabId]);
  const shown = useMemo(() => fuzzyRank(query, paths ?? [], SHOWN), [query, paths]);
  return (
    <Dialog open={open} onOpenChange={(o) => setQuickOpen(tabId, o)}>
      <DialogContent
        className="overflow-hidden p-0"
        data-testid="editor-quick-open"
        onCloseAutoFocus={(e) => {
          // To the file's text once it is there, so typing and the Editor's keys go on from it.
          if (focusEditor(tabId)) e.preventDefault();
        }}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Open file</DialogTitle>
          <DialogDescription>Type part of a file's name or path</DialogDescription>
        </DialogHeader>
        <Command shouldFilter={false}>
          <CommandInput data-testid="editor-quick-open-input" placeholder="Open file…" value={query} onValueChange={setQuery} />
          <CommandList>
            <CommandEmpty>{error ?? (paths === null ? "Loading files…" : "No matching file")}</CommandEmpty>
            {shown.map((path) => {
              const slash = path.lastIndexOf("/");
              return (
                <CommandItem
                  key={path}
                  value={path}
                  data-testid="editor-quick-open-item"
                  data-path={path}
                  onSelect={() => {
                    setQuickOpen(tabId, false);
                    openFile(tabId, path);
                  }}
                >
                  <Icon name={fileIconOf(path)} size="sm" className="text-text-muted" />
                  <span className="truncate">{path.slice(slash + 1)}</span>
                  {slash > 0 ? <span className="min-w-0 truncate text-ui-sm text-text-muted">{path.slice(0, slash)}</span> : null}
                </CommandItem>
              );
            })}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
