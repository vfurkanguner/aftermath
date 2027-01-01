import type { Bot } from "@aftermath/contracts";
import { useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { pushNoticeToast } from "@/board/toast-store";
import { closeThreadPanels } from "@/dock/dock-store";
import { isSetUp } from "./bot-words";
import { askBot } from "./bots-store";

/** Asks once more, then the bot goes with its conversation. */
export function DeleteBot({ bot, open, onClose }: { readonly bot: Bot; readonly open: boolean; readonly onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const remove = async (): Promise<void> => {
    setBusy(true);
    const r = await askBot((c) => c.DeleteBot({ botId: bot.id }));
    setBusy(false);
    onClose();
    if (r.ok) closeThreadPanels(bot.threadId);
    else pushNoticeToast(r.why);
  };
  return (
    <ConfirmDialog
      open={open}
      testId="bot-delete"
      title={bot.name === "" ? "Delete this new bot?" : `Delete ${bot.name}?`}
      description={isSetUp(bot) ? "Its conversation and what it remembers go too." : "Its conversation goes too."}
      confirmLabel="Delete"
      danger
      busy={busy}
      onConfirm={() => void remove()}
      onCancel={onClose}
    />
  );
}
