import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, dialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { orderedKeys } from "@/lib/os";
import { cn } from "@/lib/utils";
import { filterShortcuts } from "./keyboard-shortcuts-list";
import { keyboardShortcutsQuery } from "./keyboard-shortcuts-open";

/** Every key the app has, in groups, with a search over them (the status bar's keyboard button). */
export function KeyboardShortcutsDialog({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="keyboard-shortcuts" aria-describedby={undefined} className={cn(dialogPanel, "max-w-165 sm:max-w-165")}>
        <DialogHeader className="text-left">
          <DialogTitle className="text-ui-title font-semibold">Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <ShortcutList />
      </DialogContent>
    </Dialog>
  );
}

function ShortcutList() {
  const [query, setQuery] = useState(keyboardShortcutsQuery);
  const groups = filterShortcuts(query);
  return (
    <>
      <Input
        type="text"
        autoFocus
        data-testid="keyboard-shortcuts-search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="mt-4 border-control-ring bg-transparent text-ui-row"
      />
      {groups.length === 0 ? (
        <p role="status" className="mt-4.5 text-ui-base text-text-muted">
          No shortcut found
        </p>
      ) : (
        <div className="mt-4.5 -mr-3 grid max-h-[60vh] pr-3 gap-x-10 gap-y-5.5 overflow-y-auto sm:grid-cols-2">
          {groups.map((g) => (
            <section key={g.title} aria-label={g.title}>
              <h3 className="mb-1.5 text-ui-sm text-text-muted">{g.title}</h3>
              <dl>
                {g.lines.map((l) => (
                  <div key={l.label} data-testid="keyboard-shortcut" className="flex h-8 items-center justify-between gap-3 text-ui-base text-text">
                    <dt>{l.label}</dt>
                    <dd>
                      <KbdGroup>
                        {orderedKeys(l.keys).map((k) => (
                          <Kbd key={k} className="h-5.5 min-w-5.5 rounded-check border-0 bg-s3-fill px-1.25 text-ui-sm text-text">
                            {k}
                          </Kbd>
                        ))}
                      </KbdGroup>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
