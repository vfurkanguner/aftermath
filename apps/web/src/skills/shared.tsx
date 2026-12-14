import { Icon } from "@/components/ui/icon";

/* What the Skills and Plugins panels share: the search field and the error line's text. */

/** The panel's search: a 34 px field on the sidebar's hover fill (Skills.dc.html). */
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
    <label className="flex h-8.5 items-center gap-2 rounded-lg border border-sidebar-line bg-sidebar-hover px-2.5 text-ui-base text-text-muted">
      <Icon name="search" size="sm" aria-hidden="true" />
      <span className="sr-only">{label}</span>
      <input
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={label}
        className="min-w-0 flex-1 border-0 bg-transparent text-text outline-none placeholder:text-text-muted"
      />
    </label>
  );
}

/** An RPC failure as a sentence: the server's own message when it sent one. */
export const rpcErrorText = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const e = error as { _tag: unknown; message?: unknown; what?: unknown };
    if ((e._tag === "SettingsWriteFailed" || e._tag === "SkillInvalid") && typeof e.message === "string") return e.message;
    if (e._tag === "NotFound") return `That ${typeof e.what === "string" ? e.what : "item"} is gone.`;
    if (e._tag === "Disconnected") return "Not connected to Aftermath.";
  }
  return "Something went wrong.";
};
