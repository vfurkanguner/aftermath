/*
 * An organization's logo (UI v3, P8c): what may be stored and shown. Shared by the auth Worker
 * (which stores it), the server (which checks it before sending) and the app (which checks it
 * before uploading). Browser-safe: no Node APIs.
 *
 * Only raster images (PNG, JPEG, WebP), at most `ORG_LOGO_MAX_BYTES`, whose first bytes match the
 * type they claim. Never SVG: a logo is drawn from a data URL, and nothing in a raster image runs.
 */

export const ORG_LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type OrgLogoType = (typeof ORG_LOGO_TYPES)[number];
/** 64 KiB: the app scales a picked image down to `ORG_LOGO_SIDE` px before uploading. */
export const ORG_LOGO_MAX_BYTES = 64 * 1024;
/** The side, in pixels, of the square the app scales a picked image to. */
export const ORG_LOGO_SIDE = 256;
/** A picked file larger than this is refused before it is even decoded. */
export const ORG_LOGO_PICK_MAX_BYTES = 10 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** True when `bytes` start the way an image of `type` does. */
export const logoBytesMatch = (type: OrgLogoType, bytes: Uint8Array): boolean => {
  const at = (i: number, ...want: number[]) => want.every((b, k) => bytes[i + k] === b);
  switch (type) {
    case "image/png":
      return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return at(0, 0xff, 0xd8, 0xff);
    case "image/webp":
      // "RIFF" <size> "WEBP"
      return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
  }
};

export const isOrgLogoType = (v: unknown): v is OrgLogoType => typeof v === "string" && (ORG_LOGO_TYPES as readonly string[]).includes(v);

/** Base64 to bytes, or null when it is not strict base64. */
export const decodeBase64 = (data: string): Uint8Array | null => {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return null;
  try {
    const bin = atob(data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
};

/** Why `{ type, data }` (data: base64) cannot be a logo, or null when it can. */
export const orgLogoProblem = (type: unknown, data: unknown): string | null => {
  if (!isOrgLogoType(type)) return "A logo is a PNG, JPEG or WebP image.";
  if (typeof data !== "string" || data.length > Math.ceil(ORG_LOGO_MAX_BYTES / 3) * 4) return "A logo is at most 64 KB.";
  const bytes = decodeBase64(data);
  if (bytes === null || bytes.length === 0) return "That image could not be read.";
  if (bytes.length > ORG_LOGO_MAX_BYTES) return "A logo is at most 64 KB.";
  if (!logoBytesMatch(type, bytes)) return "That file is not the image it says it is.";
  return null;
};

const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]*={0,2})$/;

/** A logo data URL's parts, or null when it is not one this app stores. */
export const parseOrgLogoDataUrl = (url: string): { readonly type: OrgLogoType; readonly data: string } | null => {
  const m = DATA_URL.exec(url);
  if (m === null) return null;
  const [, type, data] = m as unknown as [string, OrgLogoType, string];
  return orgLogoProblem(type, data) === null ? { type, data } : null;
};

export const orgLogoDataUrl = (type: OrgLogoType, data: string): string => `data:${type};base64,${data}`;
