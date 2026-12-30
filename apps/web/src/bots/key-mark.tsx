import type { BrandLogoId } from "@/components/brand-logo-map";
import { BrandLogo } from "@/components/brand-logo";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** By address, never by the name someone gave it: a key for another address does not wear a known logo. */
const LOGOS: Readonly<Record<string, readonly [BrandLogoId, string]>> = {
  "api.stripe.com": ["stripe", "bg-hue-violet-bg text-hue-violet"],
  "sentry.io": ["sentry", "bg-hue-violet-bg text-hue-violet"],
  "api.snyk.io": ["snyk", "bg-hue-violet-bg text-hue-violet"],
  "api.linear.app": ["linear", "bg-s3-fill-2 text-text"],
  "api.notion.com": ["notion", "bg-s3-fill-2 text-text"],
  "api.figma.com": ["figma", "bg-s3-fill-2 text-text"],
  "api.vercel.com": ["vercel", "bg-s3-fill-2 text-text"],
  "api.cloudflare.com": ["cloudflare", "bg-hue-orange-bg text-hue-orange"],
  "api.openai.com": ["openai", "bg-s3-fill-2 text-text"],
  "api.anthropic.com": ["claude", "bg-s3-fill-2 text-text"],
};

/** The service a key is for, as its tile. */
export function KeyMark({ host }: { readonly host: string }) {
  const [logo, tone] = LOGOS[host] ?? [null, "bg-hue-amber-bg text-hue-amber"];
  return (
    <span aria-hidden="true" className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", tone)}>
      {logo === null ? <Icon name="key" size="sm" /> : <BrandLogo id={logo} size="md" />}
    </span>
  );
}
