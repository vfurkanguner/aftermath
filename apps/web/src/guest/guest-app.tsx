import { GUEST_COPY, type GuestChat, GUEST_MESSAGE_MAX_CHARS } from "@aftermath/contracts";
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import type { Components } from "streamdown";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { PromptInput, PromptInputBody, PromptInputFooter, PromptInputSubmit, PromptInputTextarea } from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { AftermathMark } from "@/chat/aftermath-mark";
import { CopyAction } from "@/chat/turn-chrome";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import type { GuestEnd, GuestSession } from "./guest-client";
import { expiresText, type GuestTurn, messageParts, PROPOSE_FAILED, turnsOf } from "./guest-words";

/*
 * A chat, as its guest link shows it in someone's browser: the app's own messages, markdown and
 * composer, with only what a guest may do. They read what was said, and propose messages that wait
 * for the owner.
 */

/** The column of a thread in the app. */
const COLUMN = "mx-auto w-full max-w-190 px-6 max-sm:px-4";
/** How many turns are drawn at first; a long chat's earlier ones are one press away. */
const TURNS_SHOWN = 40;

/** A picture in a message is on the owner's Mac or somewhere on the web: neither is asked for it, its words stand in. */
function PictureName({ alt }: { alt?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-s3-fill px-2 py-1 text-ui-sm text-text-muted">
      <Icon name="image" size="sm" aria-hidden />
      {alt === undefined || alt === "" ? "Image" : alt}
    </span>
  );
}
const COMPONENTS: Components = { img: PictureName as Components["img"] };

const UserMessage = memo(function UserMessage({ text, waiting = false }: { text: string; waiting?: boolean }) {
  const { label, quote, text: words } = messageParts(text);
  return (
    <div className="group/user flex flex-col items-end gap-1.5">
      {label === null ? null : (
        <span className="flex max-w-9/12 items-center gap-1.5 text-ui-sm text-text-muted">
          <Icon name="select" size="sm" aria-hidden />
          <span className="truncate">{label}</span>
        </span>
      )}
      <Message from="user" className="relative w-fit max-w-9/12 max-sm:max-w-11/12">
        <MessageContent
          className={cn(
            "group-[.is-user]:rounded-xl group-[.is-user]:px-3.5 group-[.is-user]:py-2.5 group-[.is-user]:leading-5.25",
            waiting ? "border border-dashed border-control-ring group-[.is-user]:bg-transparent group-[.is-user]:text-text-muted" : "group-[.is-user]:bg-s3-fill",
          )}
        >
          {quote === null ? null : (
            <span className="flex items-start gap-2 text-ui-base text-text-muted" title={quote}>
              <Icon name="reply" size="sm" aria-hidden className="mt-0.5" />
              <span className="line-clamp-2 min-w-0">{quote}</span>
            </span>
          )}
          <span data-testid={waiting ? "guest-waiting" : "guest-user-text"} className="break-words whitespace-pre-wrap">
            {words}
          </span>
        </MessageContent>
        {waiting ? null : (
          <div className="absolute top-2 right-full mr-1 max-sm:hidden">
            <CopyAction text={words} label="Copy message" className="opacity-0 group-hover/user:opacity-100 focus:opacity-100" />
          </div>
        )}
      </Message>
      {waiting ? (
        <span className="flex items-center gap-1.5 text-ui-sm text-text-muted" title={GUEST_COPY.waiting}>
          <Icon name="clock" size="sm" aria-hidden />
          Waiting for the owner
        </span>
      ) : null}
    </div>
  );
});

const Reply = memo(function Reply({ text, scopeId }: { text: string; scopeId: string }) {
  return (
    <div className="flex flex-col gap-2">
      <Message from="assistant" data-testid="guest-reply" className="max-w-full">
        <MessageContent className="w-full overflow-visible">
          <RichMarkdown text={text} scopeId={scopeId} streaming={false} variant="turn" components={COMPONENTS} />
        </MessageContent>
      </Message>
      <div className="-ml-1.5 flex">
        <CopyAction text={text} label="Copy response" />
      </div>
    </div>
  );
});

function Turn({ turn, index }: { turn: GuestTurn; index: number }) {
  return (
    <div className="flex flex-col gap-5">
      {turn.user === null ? null : <UserMessage text={turn.user} />}
      {turn.replies.map((text, i) => (
        <Reply key={i} text={text} scopeId={`guest-${index}-${i}`} />
      ))}
    </div>
  );
}

function Header({ chat, offline, ended }: { chat: GuestChat; offline: boolean; ended: boolean }) {
  const now = useNow(true);
  return (
    <header className="shrink-0 border-b border-sidebar-line">
      <div className="flex h-12 items-center gap-2.5 px-5 whitespace-nowrap max-sm:px-4">
        <AftermathMark className="h-4 w-auto text-text" />
        <h1 data-testid="guest-title" title={chat.title} className="m-0 min-w-0 truncate text-ui-dialog font-bold text-text">
          {chat.title}
        </h1>
        <Badge variant="secondary">Guest</Badge>
        <span className="flex-1" />
        <span role="status" className="shrink-0 text-ui-sm text-text-muted tabular-nums">
          {offline ? (
            <span className="flex items-center gap-1.5">
              <Spinner className="size-3" aria-hidden role={undefined} aria-label={undefined} />
              Reconnecting
            </span>
          ) : null}
        </span>
        {offline || ended ? null : (
          <span title={new Date(chat.expiresAt).toLocaleString()} className="shrink-0 text-ui-sm text-text-muted tabular-nums max-sm:hidden">
            {expiresText(chat.expiresAt, now)}
          </span>
        )}
      </div>
    </header>
  );
}

function Composer({ session }: { session: GuestSession }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const tooLong = text.trim().length > GUEST_MESSAGE_MAX_CHARS;
  const said = tooLong ? PROPOSE_FAILED["too-long"] : failure;
  const submit = async (): Promise<void> => {
    if (sending || tooLong || text.trim() === "") return;
    setSending(true);
    setFailure(null);
    const why = await session.propose(text);
    if (why === null) setText("");
    else if (why !== "empty" && why !== "ended") setFailure(PROPOSE_FAILED[why]);
    setSending(false);
  };
  return (
    <PromptInput
      maxFiles={0}
      onSubmit={() => void submit()}
      className="am-composer-frame isolate rounded-xl border border-control-ring bg-bg [&_[data-slot=input-group]]:rounded-xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
    >
      <PromptInputBody>
        <PromptInputTextarea
          data-testid="guest-input"
          aria-label="Suggest a message"
          placeholder="Suggest a message"
          aria-describedby="guest-composer-note"
          value={text}
          readOnly={sending}
          className="min-h-15 pt-4 pr-4 pb-2 pl-4 max-sm:text-base"
          onChange={(e) => {
            setText(e.currentTarget.value);
            setFailure(null);
          }}
        />
      </PromptInputBody>
      <PromptInputFooter className="items-center justify-between gap-3 px-4 pt-1 pb-3">
        <span id="guest-composer-note" role={said === null ? undefined : "alert"} className={cn("min-w-0 text-ui-sm", said === null ? "text-text-muted" : "text-status-danger")}>
          {said ?? "The owner sees it first. It is posted when they accept it."}
        </span>
        <PromptInputSubmit
          data-testid="guest-send"
          aria-label="Send to the owner"
          title="Send to the owner"
          disabled={text.trim() === "" || sending || tooLong}
          className="h-7.5 w-8 shrink-0 rounded-md bg-text text-bg hover:bg-text/90 disabled:bg-s3-fill-2 disabled:text-text-muted disabled:opacity-100"
        >
          {sending ? <Spinner className="size-3.5" /> : undefined}
        </PromptInputSubmit>
      </PromptInputFooter>
    </PromptInput>
  );
}

const ENDED: Record<GuestEnd, { readonly title: string; readonly next: string }> = {
  expired: { title: GUEST_COPY.expired, next: "Ask the person who sent it for a new one." },
  "other-browser": { title: GUEST_COPY.otherBrowser, next: "Go back to that browser, or ask for a new link." },
};

/** The whole page, when there is no chat to show. */
function Alone({ children }: { children: React.ReactNode }) {
  return <main className="flex h-dvh items-center justify-center bg-bg text-text">{children}</main>;
}

export function GuestApp({ session }: { session: GuestSession }) {
  const { chat, ended, offline } = useSyncExternalStore(session.subscribe, session.get);
  const [all, setAll] = useState(false);
  useEffect(() => session.start(), [session]);
  const title = chat?.title;
  useEffect(() => {
    if (title !== undefined) document.title = `${title} · Aftermath`;
  }, [title]);

  if (chat === null) {
    if (ended !== null) {
      return (
        <Alone>
          <EmptyState data-testid="guest-status" icon={ended === "expired" ? "clock" : "lock"} tile title={ENDED[ended].title} description={ENDED[ended].next} />
        </Alone>
      );
    }
    return (
      <Alone>
        {offline ? (
          <EmptyState data-testid="guest-status" illustration="error" illustrationSize="md" title="The owner's Mac does not answer" description="It may be asleep or on another network. This page keeps trying." />
        ) : (
          <Spinner className="size-5 text-text-muted" />
        )}
      </Alone>
    );
  }

  const turns = turnsOf(chat.lines);
  const from = all ? 0 : Math.max(0, turns.length - TURNS_SHOWN);
  return (
    <main className="flex h-dvh flex-col bg-bg text-text">
      <Header chat={chat} offline={offline} ended={ended !== null} />
      <Conversation initial="instant" className="min-h-0" aria-label="Conversation">
        <ConversationContent data-testid="guest-lines" className={cn(COLUMN, "gap-8 py-8")}>
          {from === 0 ? null : (
            <Button type="button" variant="ghost" size="sm" className="self-center text-text-muted" onClick={() => setAll(true)}>
              Show earlier messages
            </Button>
          )}
          {turns.length === 0 && chat.waiting.length === 0 ? <EmptyState icon="chat" title="Nothing has been said yet" description="Messages show up here as they come." /> : null}
          {turns.slice(from).map((turn, i) => (
            <Turn key={from + i} turn={turn} index={from + i} />
          ))}
          {chat.waiting.map((w) => (
            <UserMessage key={w.id} text={w.text} waiting />
          ))}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>
      <div className={cn(COLUMN, "shrink-0 pb-6 max-sm:pb-4")}>
        {ended === null ? (
          <Composer session={session} />
        ) : (
          <div data-testid="guest-status" role="status" className="flex items-center gap-3 rounded-xl border border-control-ring px-4 py-3">
            <Icon name="clock" className="text-text-muted" aria-hidden />
            <span className="flex min-w-0 flex-col">
              <span className="text-ui-base font-medium text-text">{ENDED[ended].title}</span>
              <span className="text-ui-sm text-text-muted">{ENDED[ended].next}</span>
            </span>
          </div>
        )}
      </div>
    </main>
  );
}
