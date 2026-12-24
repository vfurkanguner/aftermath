import { PAIRING_COPY } from "@aftermath/contracts";
import { type ComponentProps, useMemo } from "react";
import { encodeQr, qrPath } from "@/lib/qr";
import { cn } from "@/lib/utils";

const QUIET_ZONE = 4;

/** The QR code of `url`, dark on its own light plate in every theme (a phone camera reads it). */
export function QrCode({ url, label, className, ...props }: { readonly url: string; readonly label: string } & Omit<ComponentProps<"svg">, "children">) {
  const modules = useMemo(() => encodeQr(url), [url]);
  const side = modules.length + QUIET_ZONE * 2;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      className={cn("size-44 shrink-0 rounded-md bg-qr-bg", className)}
      {...props}
    >
      <path d={qrPath(modules, QUIET_ZONE)} className="fill-qr-fg" />
    </svg>
  );
}

/**
 * "Add your iPhone" (iPhone spec §5.1): the QR code of the window's pair link. The link carries a
 * one-time token that makes the phone that scans it the owner's device; it lives only while this
 * window is open. `data-url` is the link itself (a simulator has no camera to scan with).
 */
export function PhonePairingQr({ url }: { readonly url: string }) {
  return <QrCode data-testid="remote-phone-qr" data-url={url} url={url} label={PAIRING_COPY.phoneTitle} className="size-45 rounded-xl" />;
}
