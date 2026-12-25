import { Icon } from "@/components/ui/icon";
import { switchSkillsPage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";

/* What the Skills and Plugins panels share: the search field and the error line's text. */

/** The panel's search (UI v3 `.s3-field` at 36 px): a muted glyph on the card face, a quiet hairline. */
export function SearchBox({
  testId,
  label,
  value,
  onChange,
}: {
  readonly testId: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label className="flex h-9 shrink-0 items-center gap-2 rounded-field border border-sidebar-line bg-surface px-3 text-ui-base text-s3-muted focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
      <Icon name="search" size="sm" aria-hidden="true" />
      <span className="sr-only">{label}</span>
      <input
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={label}
        className="min-w-0 flex-1 border-0 bg-transparent text-text outline-none placeholder:text-s3-muted"
      />
    </label>
  );
}

/** An RPC failure as a sentence: the server's own message when it sent one. */
export const rpcErrorText = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const e = error as { _tag: unknown; message?: unknown; what?: unknown };
    if ((e._tag === "SettingsWriteFailed" || e._tag === "SkillInvalid" || e._tag === "PluginRepoFailed") && typeof e.message === "string") return e.message;
    if (e._tag === "NotFound") return `That ${typeof e.what === "string" ? e.what : "item"} is gone.`;
    if (e._tag === "Disconnected") return "Not connected to Aftermath.";
  }
  return "Something went wrong.";
};

/** The page's title is its switch: Skills and Plugins are two sides of one page. */
export function SkillsPageTitle({ current }: { readonly current: "skills" | "plugins" }) {
  return (
    <span className="flex items-center gap-4">
      {(["skills", "plugins"] as const).map((side) => (
        <button
          key={side}
          type="button"
          data-testid={`skills-page-${side}`}
          aria-current={side === current ? "page" : undefined}
          onClick={side === current ? undefined : () => switchSkillsPage(side)}
          className={cn(
            "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
            side === current ? "cursor-default text-text" : "font-medium text-text-muted hover:text-text",
          )}
        >
          {side === "skills" ? "Skills" : "Plugins"}
        </button>
      ))}
    </span>
  );
}
