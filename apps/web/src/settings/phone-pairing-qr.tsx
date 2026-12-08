import { PAIRING_COPY } from "@aftermath/contracts";
import { useMemo } from "react";
import { encodeQr, qrPath } from "@/lib/qr";

const QUIET_ZONE = 4;

/**
 * "Pair a phone" (iPhone spec §5.1): the QR code of the window's pair link, and the link as text (a
 * phone on the same Mac's simulator, or a copy by hand). The link carries a one-time token that makes
 * the phone that scans it the owner's device; it lives only while this window is open.
 */
export function PhonePairingQr({ url }: { readonly url: string }) {
  const modules = useMemo(() => encodeQr(url), [url]);
  const side = modules.length + QUIET_ZONE * 2;
  return (
    <div
      data-testid="remote-phone-pairing"
      className="flex items-start gap-4 rounded-lg border border-border bg-surface-2 p-3"
    >
      <svg
        data-testid="remote-phone-qr"
        role="img"
        aria-label={PAIRING_COPY.phoneTitle}
        viewBox={`0 0 ${side} ${side}`}
        shapeRendering="crispEdges"
        className="size-44 shrink-0 rounded bg-qr-bg"
      >
        <path d={qrPath(modules, QUIET_ZONE)} className="fill-qr-fg" />
      </svg>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="text-sm font-medium text-text">{PAIRING_COPY.phoneTitle}</span>
        <span className="text-xs text-text-muted">{PAIRING_COPY.phoneScan}</span>
        <code
          data-testid="remote-phone-url"
          className="select-all break-all text-[10px] text-text-muted"
        >
          {url}
        </code>
      </div>
    </div>
  );
}
