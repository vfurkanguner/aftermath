import { cn } from "@/lib/utils";

/** The six digits two devices compare, each in its own tile, in two groups of three. */
const GROUP = 3;

export function CodeDigits({ code, muted = false, ...props }: { readonly code: string; readonly muted?: boolean; readonly "data-testid"?: string }) {
  return (
    <p className="flex gap-4" aria-label={`Code ${code.split("").join(" ")}`} role="group" {...props}>
      {[code.slice(0, GROUP), code.slice(GROUP)].map((group, g) => (
        <span key={g} className="flex gap-1.5">
          {group.split("").map((digit, i) => (
            <span key={i} className={cn("flex h-11.5 w-9.5 items-center justify-center rounded-lg bg-s3-fill text-xl font-semibold tabular-nums", muted ? "text-text-muted" : "text-text")}>
              {digit}
            </span>
          ))}
        </span>
      ))}
    </p>
  );
}
