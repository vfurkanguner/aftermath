import { Schema } from "effect";
import { NonNegativeInt } from "./domain.js";

/*
 * The owner's keys to other services (`bots/keys.ts`). A key is sealed on the owner's machine, is
 * good for one address, and is used only by the bots it is switched on for. A bot never has the key:
 * it says what to ask, and Aftermath makes the request.
 */

export const VaultKey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The one address it is sent to: "api.stripe.com". */
  host: Schema.String,
  createdAt: NonNegativeInt,
  usedAt: Schema.NullOr(NonNegativeInt),
  /** The bots it is on for, by id. */
  bots: Schema.Array(Schema.String),
});
export type VaultKey = typeof VaultKey.Type;
export const KEY_NAME_MAX = 40;
export const KEY_SECRET_MAX = 4_000;
export const KEYS_MAX = 100;

/** A key a bot asked its owner for. */
export const BotKeyWish = Schema.Struct({
  name: Schema.String,
  host: Schema.String,
  /** What for, in a few words. */
  why: Schema.String,
  /** The owner has one for that address already: it only has to be switched on. */
  keyId: Schema.NullOr(Schema.String),
});
export type BotKeyWish = typeof BotKeyWish.Type;

/** Where a service takes its key, when that is not `Authorization: Bearer KEY`. */
export const KEY_SERVICES: ReadonlyArray<{ readonly name: string; readonly host: string; readonly auth?: string }> = [
  { name: "Stripe", host: "api.stripe.com" },
  { name: "Sentry", host: "sentry.io" },
  { name: "Snyk", host: "api.snyk.io", auth: "Authorization: token KEY" },
  { name: "Linear", host: "api.linear.app", auth: "Authorization: KEY" },
  { name: "Notion", host: "api.notion.com" },
  { name: "Figma", host: "api.figma.com", auth: "X-Figma-Token: KEY" },
  { name: "Vercel", host: "api.vercel.com" },
  { name: "Cloudflare", host: "api.cloudflare.com" },
  { name: "OpenAI", host: "api.openai.com" },
  { name: "Anthropic", host: "api.anthropic.com", auth: "x-api-key: KEY" },
  { name: "Statuspage", host: "api.statuspage.io", auth: "Authorization: OAuth KEY" },
];
export const keyServiceOf = (host: string): (typeof KEY_SERVICES)[number] | undefined => KEY_SERVICES.find((s) => s.host === host);

const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** The address alone, from what was typed or pasted ("https://api.stripe.com/v1"); null: not one. Never an IP or a port. */
export const keyHostOf = (raw: string): string | null => {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/.*$/s, "");
  return HOST.test(host) ? host : null;
};
/** Why a pasted key cannot be kept; null: it can. */
export const keySecretProblem = (secret: string): string | null =>
  secret === "" ? "Paste the key first." : secret.length > KEY_SECRET_MAX ? "That is too long for a key." : /^[\x21-\x7e]+$/.test(secret) ? null : "A key has no spaces or line breaks.";

export const KEY_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type KeyMethod = (typeof KEY_METHODS)[number];
/** The method of a `use_key` call; what cannot be read counts as a change. */
export const keyMethodOf = (input: unknown): KeyMethod | null => {
  const raw = (input as { readonly method?: unknown } | null)?.method;
  return KEY_METHODS.find((m) => m === raw) ?? null;
};
/** It only reads: the owner is not asked. */
export const keyOnlyReads = (input: unknown): boolean => keyMethodOf(input) === "GET";
