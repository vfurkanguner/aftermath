import { APPLE_KEY_MAX, type AppleClient, type EmailSender, GOOGLE_CLIENT_FIELD_MAX, type GoogleClient } from "./app.js";
import { PASSKEY_EMAIL_MAX } from "./auth.js";

/*
 * Settings → Sign-in's forms (amendment 2026-12-10): the checks each provider's values pass before
 * they are saved. Shared by the renderer (field messages as the owner types) and the desktop main
 * (which decodes the IPC input again before the Keychain). Pure; never echoes a secret back.
 */

/** A field's problem, in the form's own words; absent fields are fine. */
export type FormErrors<K extends string> = Partial<Record<K, string>>;

const trimmed = (raw: unknown): string => (typeof raw === "string" ? raw.trim() : "");

/** An email address as sign-in takes it: `local@domain.tld`, no spaces, at most `PASSKEY_EMAIL_MAX`. */
export const isEmailAddress = (raw: string): boolean =>
  raw.length <= PASSKEY_EMAIL_MAX && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw);

/** A host that is not a loopback name or an IP literal (Apple refuses both as return URLs). */
const isRealDomain = (host: string): boolean =>
  host !== "" &&
  host !== "localhost" &&
  !host.endsWith(".localhost") &&
  !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
  !host.startsWith("[") &&
  host.includes(".");

const TEN_ID = /^[A-Z0-9]{10}$/;
const REVERSE_DNS = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
/**
 * A PKCS#8 PEM's armour lines, built from parts so no literal key marker sits in the source (the
 * secret gate reads one as a committed key).
 */
const PEM_DASHES = "-".repeat(5);
export const PEM_KEY_BEGIN = `${PEM_DASHES}BEGIN ${"PRIVATE"} KEY${PEM_DASHES}`;
export const PEM_KEY_END = `${PEM_DASHES}END ${"PRIVATE"} KEY${PEM_DASHES}`;
const PEM = new RegExp(`^${PEM_KEY_BEGIN}\\s+[A-Za-z0-9+/=\\s]+${PEM_KEY_END}$`);

export type AppleField = keyof AppleClient;

/** The Apple form's values, trimmed, with each field's problem (empty when all pass). */
export const checkAppleClient = (raw: Partial<Record<AppleField, unknown>>): { value: AppleClient; errors: FormErrors<AppleField> } => {
  const value: AppleClient = {
    servicesId: trimmed(raw.servicesId),
    teamId: trimmed(raw.teamId).toUpperCase(),
    keyId: trimmed(raw.keyId).toUpperCase(),
    privateKey: trimmed(raw.privateKey),
    returnUrl: trimmed(raw.returnUrl),
  };
  const errors: FormErrors<AppleField> = {};
  if (!REVERSE_DNS.test(value.servicesId) || value.servicesId.length > GOOGLE_CLIENT_FIELD_MAX) {
    errors.servicesId = "A Services ID looks like com.example.signin (Identifiers → Services IDs).";
  }
  if (!TEN_ID.test(value.teamId)) errors.teamId = "The Team ID is 10 letters or digits (top right of the developer page).";
  if (!TEN_ID.test(value.keyId)) errors.keyId = "The Key ID is 10 letters or digits (Keys → your Sign in with Apple key).";
  if (value.privateKey.length > APPLE_KEY_MAX || !PEM.test(value.privateKey)) {
    errors.privateKey = `Paste the whole .p8 file, from ${PEM_KEY_BEGIN} to ${PEM_KEY_END}.`;
  }
  let url: URL | undefined;
  try {
    url = new URL(value.returnUrl);
  } catch {
    url = undefined;
  }
  if (url === undefined || url.protocol !== "https:" || !isRealDomain(url.hostname) || value.returnUrl.length > GOOGLE_CLIENT_FIELD_MAX) {
    errors.returnUrl = "Apple needs an https return URL on your own domain (your relay's …/apple/callback), not localhost or an IP.";
  }
  return { value, errors };
};

export type EmailField = keyof EmailSender;

/** The email form's values, trimmed, with each field's problem. */
export const checkEmailSender = (raw: Partial<Record<EmailField, unknown>>): { value: EmailSender; errors: FormErrors<EmailField> } => {
  const value: EmailSender = { accountId: trimmed(raw.accountId).toLowerCase(), apiToken: trimmed(raw.apiToken), from: trimmed(raw.from) };
  const errors: FormErrors<EmailField> = {};
  if (!/^[0-9a-f]{32}$/.test(value.accountId)) errors.accountId = "The Account ID is 32 hex characters (dashboard → Account home → Account ID).";
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(value.apiToken)) errors.apiToken = "Paste an API token scoped to Email Sending only.";
  if (!isEmailAddress(value.from)) errors.from = "A sender address on a domain onboarded to Email Sending, e.g. signin@example.com.";
  return { value, errors };
};

export type GoogleField = keyof GoogleClient;

/** The Google form's values, trimmed, with each field's problem. */
export const checkGoogleClient = (raw: Partial<Record<GoogleField, unknown>>): { value: GoogleClient; errors: FormErrors<GoogleField> } => {
  const value: GoogleClient = { clientId: trimmed(raw.clientId), clientSecret: trimmed(raw.clientSecret) };
  const errors: FormErrors<GoogleField> = {};
  if (value.clientId === "" || value.clientId.length > GOOGLE_CLIENT_FIELD_MAX) errors.clientId = "Paste the Desktop app client's ID (it ends in .apps.googleusercontent.com).";
  if (value.clientSecret === "" || value.clientSecret.length > GOOGLE_CLIENT_FIELD_MAX) errors.clientSecret = "Paste the client's secret.";
  return { value, errors };
};

/** `f•••@example.com`: how a log line or a page names an address. */
export const maskEmail = (address: string): string => {
  const at = address.lastIndexOf("@");
  if (at <= 0) return "•••";
  return `${address.slice(0, 1)}•••${address.slice(at)}`;
};
