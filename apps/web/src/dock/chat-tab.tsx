import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useThreadMeta } from "@/data/store";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { BotAvatar } from "@/bots/bot-avatar";
import { botName, isGrey, NEW_BOT } from "@/bots/bot-words";
import { useBotOf } from "@/bots/bots-store";
import { DockTab } from "./dock-tab";

const DRAFT_TITLE = "New thread";

/**
 * A chat's dock tab: the thread's title (or `New chat`) after its status glyph, or (UI v3) after
 * its agent's logo while it is idle; a draft shows the title alone.
 */
export function ChatTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const threadId = p?.kind === "thread" ? p.threadId : undefined;
  const thread = useThreadMeta(threadId ?? null);
  // A thread converted a moment ago may not be in the workspace stream yet.
  const bot = useBotOf(threadId);
  const newBot = p?.kind === "draft" && p.bot === true;
  const title = bot !== undefined ? botName(bot) : newBot ? NEW_BOT : (thread?.title ?? DRAFT_TITLE);
  const face = bot === undefined ? null : <BotAvatar look={bot.look} grey={isGrey(bot)} className="size-4.5" />;

  if (p?.kind === "terminal" || p?.kind === "usage" || p?.kind === "scheduled" || p?.kind === "from-terminal" || p?.kind === "docs" || p?.kind === "prs" || p?.kind === "skills" || p?.kind === "plugins" || p?.kind === "artifacts" || p?.kind === "board" || p?.kind === "scm") return null;

  return (
    <DockTab
      api={api}
      icon={newBot ? "add" : "chat"}
      showIcon={newBot}
      title={title}
      attrs={{ "data-thread-id": threadId }}
      status={
        thread === undefined || thread.status === "idle"
          ? null
          : { state: thread.status === "running" ? "running" : "needs-you", testId: "dock-tab-status", attrs: { "data-status": thread.status } }
      }
      leading={face ?? (thread === undefined ? null : <BrandLogo id={agentLogoId(thread.agent)} size="sm" />)}
      pinnedMark={face ?? (thread === undefined ? undefined : <BrandLogo id={agentLogoId(thread.agent)} size="md" />)}
    />
  );
}
