import type { ComposerCommand } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { call } from "./connection";

/**
 * AFT-587: a chat's "/" menu catalog (`ListComposerCommands`), read when the menu opens: the
 * agent's session may have announced new commands since (a turn ran, a skill was added).
 */
export const useComposerCommands = (threadId: string | null, open: boolean): ReadonlyArray<ComposerCommand> => {
  const [commands, setCommands] = useState<{ readonly threadId: string | null; readonly list: ReadonlyArray<ComposerCommand> }>({
    threadId: null,
    list: [],
  });
  useEffect(() => {
    if (!open || threadId === null) return;
    let live = true;
    void call((c) => c.ListComposerCommands({ threadId })).then((r) => {
      if (live && r.ok) setCommands({ threadId, list: r.value.commands });
    });
    return () => {
      live = false;
    };
  }, [open, threadId]);
  return commands.threadId === threadId ? commands.list : [];
};
