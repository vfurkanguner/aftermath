import { DropdownMenu } from "radix-ui";
import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { setThreadSandbox, useThreadMeta } from "@/data/store";
import { Icon } from "@/components/ui/icon";
import { GUEST_COPY } from "@aftermath/contracts";
import { GuestLinkDialog } from "./guest-links";
import { fill } from "./moves";
import { useThreadPlace } from "./thread-place";
import { useIsHostOwner } from "@/remote/remote-config";

const COPY = {
  menu: "Thread options",
  turnOff: "Turn off sandbox…",
  turnOn: "Turn sandbox on",
  title: "Turn off the sandbox?",
  warning:
    "Shell commands in this thread can write anywhere on {machine}, without asking in Auto mode. This takes effect from the next turn.",
  confirm: "Turn off sandbox",
} as const;

const MENU_CLASS =
  "z-50 min-w-[10rem] rounded-md border border-border bg-surface-2 p-1 text-[13px] text-text shadow-md";
const ITEM_CLASS =
  "flex cursor-default items-center rounded-sm px-2 py-1.5 outline-hidden select-none focus:bg-surface data-[disabled]:opacity-50";

/** Buttons elsewhere ask the chat's header to open the confirm (a failed turn's button). */
const openers = new Set<(threadId: string) => void>();
export const requestSandboxToggle = (threadId: string): void => {
  for (const open of openers) open(threadId);
};

/**
 * The header's menu (`sandbox-toggle` inside): turning the sandbox off asks first, turning it on
 * applies at once. Nothing is assumed: the item follows the stored thread record,
 * so a refused change leaves it as it was.
 */
export function SandboxControl({ threadId }: { threadId: string }) {
  const off = useThreadMeta(threadId)?.sandbox === "off";
  const place = useThreadPlace(threadId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  // Guest links are the host owner's: hidden for a paired member, whose calls would be refused.
  const isOwner = useIsHostOwner();

  useEffect(() => {
    const open = (id: string): void => {
      if (id === threadId) setConfirming(true);
    };
    openers.add(open);
    return () => {
      openers.delete(open);
    };
  }, [threadId]);

  const apply = useCallback(
    async (sandbox: "on" | "off") => {
      setBusy(true);
      await setThreadSandbox(threadId, sandbox);
      setBusy(false);
      setConfirming(false);
    },
    [threadId],
  );

  return (
    <>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="chat-menu"
            aria-label={COPY.menu}
            className="size-6 shrink-0 text-text-muted hover:text-text"
          >
            {/* UI v3 (ChatSlack): the caret beside the title opens the chat's options. */}
            <Icon name="chevronDown" size="sm" />
          </Button>
        </DropdownMenu.Trigger>
        {/* Not portaled: the item stays inside this chat's panel, where its own tests look for it.
            The data-slot gives it the menus' motion (styles.css), as `ui/dropdown-menu` does. */}
        <DropdownMenu.Content data-slot="dropdown-menu-content" align="start" sideOffset={4} className={MENU_CLASS}>
          <DropdownMenu.Item
            data-testid="sandbox-toggle"
            className={ITEM_CLASS}
            disabled={busy}
            onSelect={() => {
              if (off) void apply("on");
              else setConfirming(true);
            }}
          >
            {off ? COPY.turnOn : COPY.turnOff}
          </DropdownMenu.Item>
          {/* Cloud 4c: a guest link for this chat (read + propose, one browser, expiring). */}
          {isOwner ? (
            <DropdownMenu.Item data-testid="guest-link-open" className={ITEM_CLASS} onSelect={() => setSharing(true)}>
              {GUEST_COPY.createLink}…
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      {isOwner ? <GuestLinkDialog threadId={threadId} open={sharing} onClose={() => setSharing(false)} /> : null}
      <ConfirmDialog
        open={confirming}
        testId="sandbox-confirm"
        title={COPY.title}
        description={fill(COPY.warning, { machine: place?.name ?? "your Mac" })}
        confirmLabel={COPY.confirm}
        danger
        busy={busy}
        onConfirm={() => void apply("off")}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
