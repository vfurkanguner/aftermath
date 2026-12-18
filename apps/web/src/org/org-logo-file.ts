import { ORG_LOGO_MAX_BYTES, ORG_LOGO_PICK_MAX_BYTES, ORG_LOGO_SIDE, parseOrgLogoDataUrl } from "@aftermath/contracts";

/*
 * Upload logo (UI v3, P8c: Create an organization and Settings › Organization): a picked image,
 * scaled to a `ORG_LOGO_SIDE` px square (centred, cropped to fit) and encoded as PNG, else WebP,
 * else JPEG, whichever first fits `ORG_LOGO_MAX_BYTES`. What comes out is checked the way the
 * server and the cloud check it (`org-logo.ts`), so only a raster data URL is ever stored.
 */

/** The image types a pick may be (SVG never: it is drawn, then re-encoded, only from raster). */
export const LOGO_PICK_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const PICK_TYPES = new Set(LOGO_PICK_ACCEPT.split(","));

export const LOGO_COPY = {
  upload: "Upload logo",
  change: "Change logo",
  remove: "Remove logo",
  hint: "Square, 128 px or more",
  wrongType: "Pick a PNG, JPEG, WebP or GIF image.",
  tooLarge: "That image is over 10 MB.",
  unreadable: "That image could not be read.",
} as const;

/** The centred square of a `width` × `height` image: `{ x, y, side }` in its pixels. */
export const squareCrop = (width: number, height: number): { readonly x: number; readonly y: number; readonly side: number } => {
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), side };
};

/** Why a picked file cannot be a logo before it is read, or null. */
export const pickProblem = (file: { readonly type: string; readonly size: number }): string | null => {
  if (!PICK_TYPES.has(file.type)) return LOGO_COPY.wrongType;
  if (file.size > ORG_LOGO_PICK_MAX_BYTES) return LOGO_COPY.tooLarge;
  return null;
};

/** The size in bytes of a base64 data URL's payload. */
export const dataUrlBytes = (url: string): number => {
  const data = url.slice(url.indexOf(",") + 1);
  return Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
};

/** The logo as a data URL, or the words of why it cannot be one. */
export const logoFromFile = async (file: File): Promise<{ readonly logo: string } | { readonly error: string }> => {
  const problem = pickProblem(file);
  if (problem !== null) return { error: problem };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { error: LOGO_COPY.unreadable };
  }
  try {
    const { x, y, side } = squareCrop(bitmap.width, bitmap.height);
    const out = Math.min(ORG_LOGO_SIDE, side);
    const canvas = document.createElement("canvas");
    canvas.width = out;
    canvas.height = out;
    const g = canvas.getContext("2d");
    if (g === null || side === 0) return { error: LOGO_COPY.unreadable };
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, x, y, side, side, 0, 0, out, out);
    for (const [type, quality] of [
      ["image/png", undefined],
      ["image/webp", 0.9],
      ["image/jpeg", 0.85],
      ["image/jpeg", 0.6],
    ] as const) {
      const url = canvas.toDataURL(type, quality);
      if (url.startsWith(`data:${type};`) && dataUrlBytes(url) <= ORG_LOGO_MAX_BYTES && parseOrgLogoDataUrl(url) !== null) return { logo: url };
    }
    return { error: LOGO_COPY.unreadable };
  } finally {
    bitmap.close();
  }
};
