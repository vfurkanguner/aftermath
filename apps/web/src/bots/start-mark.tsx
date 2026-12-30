import type { BotWish, EventSource } from "@aftermath/contracts";
import { BrandLogo } from "@/components/brand-logo";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export type StartKind = EventSource["kind"] | BotWish["kind"];
const TONES: Readonly<Record<StartKind, string>> = {
  issue: "bg-s3-fill-2 text-text",
  "pull-request": "bg-hue-green-bg text-hue-green",
  slack: "bg-s3-fill-2 text-text",
  webhook: "bg-hue-amber-bg text-hue-amber",
  time: "bg-hue-blue-bg text-hue-blue",
};

/** What starts a bot, as its tile. */
export function StartMark({ kind }: { readonly kind: StartKind }) {
  return (
    <span aria-hidden="true" className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", TONES[kind])}>
      {kind === "issue" ? <BrandLogo id="github" size="md" /> : kind === "slack" ? <BrandLogo id="slack" size="md" /> : <Icon name={kind === "time" ? "clock" : kind === "webhook" ? "webhook" : "pullRequest"} size="sm" />}
    </span>
  );
}
