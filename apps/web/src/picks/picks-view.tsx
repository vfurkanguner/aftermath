import { isLocalPage, type MediaSource, type PagePick, type StoredAttachmentRef } from "@aftermath/contracts";
import { useEffect, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useMediaGrant } from "@/media/grants";
import { finishChanging, markChanging, dropPicks, pickAgain, type PickChange, usePickChanges, usePicks } from "./picks";

/*
 * What was selected on a page, around the composer and in the thread: the chips that wait with the
 * next message, the note when the page changed under them, the sent message's cards, and how it
 * looked before and after.
 */

const hostOf = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
};
const KIND = { button: "Button", link: "Link", field: "Field", heading: "Heading", image: "Image", text: "Text", area: "Area" } as const;
const Num = ({ n }: { n: number }) => (
  <span aria-hidden className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-tint text-ui-xs font-semibold text-tint-foreground">
    {n}
  </span>
);

export function PickChips({ chatKey }: { chatKey: string }) {
  const picks = usePicks(chatKey);
  if (picks.length === 0) return null;
  return (
    <ul data-testid="composer-picks" aria-label="Selected on the page" className="flex w-full flex-wrap gap-1.5 px-3 pt-3">
      {picks.map((p, i) => {
        const area = p.kind === "area" && p.label !== "";
        const name = area && isLocalPage(p.url) ? "An area" : p.label === "" ? KIND[p.kind] : p.label;
        const more = !isLocalPage(p.url) ? hostOf(p.url) : area ? p.label : p.label === "" ? "" : p.kind;
        return (
          <li
            key={p.id}
            data-testid="composer-pick"
            data-kind={p.kind}
            data-gone={p.gone}
            className={
              p.gone
                ? "inline-flex h-7.5 max-w-full items-center gap-1.5 rounded-md border border-sidebar-line pl-2 text-ui-base text-text-muted"
                : "inline-flex h-7.5 max-w-full items-center gap-1.5 rounded-md border border-tint bg-tint/15 pl-2 text-ui-base text-text"
            }
          >
            {picks.length > 1 ? <Num n={i + 1} /> : <Icon name={area ? "group" : "select"} size="sm" aria-hidden className="shrink-0" />}
            <span className="max-w-52 truncate">{name}</span>
            {more === "" ? null : <span className="max-w-52 truncate text-text-muted">{more}</span>}
            <Button type="button" variant="quiet" size="icon-xs" className="mr-0.5" aria-label={`Remove ${name}`} data-testid="composer-pick-remove" onClick={() => dropPicks(chatKey, [p.id])}>
              <Icon name="close" size="sm" aria-hidden />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function PicksChanged({ chatKey, agent }: { chatKey: string; agent: string }) {
  const gone = usePicks(chatKey).filter((p) => p.gone);
  if (gone.length === 0) return null;
  return (
    <div data-testid="composer-picks-changed" role="status" className="mb-2 flex items-center gap-3 rounded-card border border-sidebar-line bg-surface py-2.5 pr-2.5 pl-3.5">
      <Icon name="reload" size="md" aria-hidden className="shrink-0 text-text-muted" />
      <div className="min-w-0 flex-1">
        <p className="text-ui-base font-semibold text-text">The page changed</p>
        <p className="text-ui-sm text-text-muted">{`${agent} still gets the picture you selected.`}</p>
      </div>
      <Button type="button" variant="chip" size="compact" data-testid="composer-picks-again" onClick={() => pickAgain(chatKey, agent)}>
        Select again
      </Button>
    </div>
  );
}

function Picture({ attachment }: { attachment: Pick<StoredAttachmentRef, "id"> }) {
  const source = useMemo((): MediaSource => ({ kind: "attachment", attachmentId: attachment.id }), [attachment.id]);
  const grant = useMediaGrant(source);
  return (
    <span className="flex h-10 w-23 shrink-0 items-center justify-center overflow-hidden rounded-md bg-surface">
      {grant.state === "ready" ? <img src={grant.src} alt="" className="max-h-full max-w-full object-contain" /> : null}
    </span>
  );
}

/** A sent message's selection: a picture, what it is and where. */
export function SentPicks({ picks, attachments }: { picks: ReadonlyArray<PagePick>; attachments: ReadonlyArray<Pick<StoredAttachmentRef, "id">> }) {
  return (
    <ul data-testid="message-picks" className="mb-2 flex flex-wrap gap-2 last:mb-0">
      {picks.map((p, i) => {
        const picture = p.image === null ? undefined : attachments[p.image - 1];
        const { kind, label } = p.target;
        return (
          <li key={i} data-testid="message-pick" className="flex max-w-full items-center gap-2.5 rounded-lg bg-bg p-1.25 pr-3">
            {picture === undefined ? null : <Picture attachment={picture} />}
            {picks.length > 1 ? <Num n={i + 1} /> : null}
            <span className="flex min-w-0 flex-col text-ui-sm">
              <span className="truncate text-text">{label === "" ? KIND[kind] : label}</span>
              <span className="truncate text-text-muted">{`${KIND[kind]} on ${isLocalPage(p.url) && p.page !== "" ? p.page : hostOf(p.url)}`}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const Side = ({ src, label }: { src: string; label: string }) => (
  <figure className="min-w-0 flex-1">
    <img src={src} alt={label} className="h-26 w-full rounded-lg border border-sidebar-line bg-surface object-contain" />
    <figcaption className="mt-1.5 text-ui-sm text-text-muted">{label}</figcaption>
  </figure>
);

/** Follows a turn that carries a selection sent from here, and shows what changed once it ended. */
export function PickChanges({ turnId, text, running, agent }: { turnId: string; text: string; running: boolean; agent: string }) {
  const found: ReadonlyArray<PickChange> | undefined = usePickChanges(turnId);
  useEffect(() => {
    if (running) markChanging(text, agent);
    else void finishChanging(turnId, text);
  }, [turnId, text, running, agent]);
  if (running || found === undefined) return null;
  return (
    <div data-testid="pick-changes" className="flex max-w-115 flex-col gap-3">
      {found.map((c, i) => (
        <div key={i} className="flex gap-3">
          <Side src={c.before} label="Before" />
          <Side src={c.now} label="Now" />
        </div>
      ))}
    </div>
  );
}
