import { ORG_NAME_MAX, type ShareInvite } from "@/board/share/share-plan";

/*
 * Goal 5 "Sharing and organizations", card 5: what the Create an organization dialog decides, as
 * plain data (screens V2CreateOrgName,
 * V2CreateOrgInvite, V2CreateOrgConnect, V2CreateOrgDone).
 *
 * 1. Name and address: the name, its address (`getaftermath.co/<address>`, used in invite links,
 *    made from the name until edited) and "Join by email domain" (a signed-in work email's domain;
 *    a public provider's never names an organization).
 * 2. Invite the team: addresses and roles, as the Share board dialog takes them (`share-plan.ts`).
 * 3. Connect tools: GitHub, Jira and Linear, connected once for the organization.
 * 4. Move boards in: the local boards that should live in the new organization.
 */

export const ADDRESS_HOST = "getaftermath.co/";
/** GitHub's own limit for an organization's login, which an address mirrors. */
export const ADDRESS_MAX = 39;

/** Latin letters that no accent-stripping decomposes, spelled in plain letters. */
const PLAIN: Readonly<Record<string, string>> = { ı: "i", ß: "ss", ø: "o", æ: "ae", œ: "oe", đ: "d", ł: "l", þ: "th" };

/** Turns a name into an address: lower case, accents dropped, anything else a single dash. */
export const addressFromName = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[ıßøæœđłþ]/g, (c) => PLAIN[c] ?? c)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, ADDRESS_MAX)
    .replace(/-+$/, "");

/** What the person typed into the address field, kept to what an address may hold. */
export const cleanAddress = (typed: string): string =>
  typed
    .toLowerCase()
    .replace(/^\s*(https?:\/\/)?(www\.)?getaftermath\.co\//, "")
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, ADDRESS_MAX);

const ADDRESS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** Why step 1 cannot go on yet, or null. */
export const nameStepProblem = (name: string, address: string): { readonly name?: string; readonly address?: string } | null => {
  const trimmed = name.trim();
  const nameProblem = trimmed === "" ? "Name the organization." : trimmed.length > ORG_NAME_MAX ? `Up to ${ORG_NAME_MAX} characters.` : undefined;
  const addressProblem =
    address === ""
      ? "Pick an address."
      : !ADDRESS.test(address) || address.includes("--")
        ? "Letters, numbers and single dashes, not at either end."
        : undefined;
  if (nameProblem === undefined && addressProblem === undefined) return null;
  return { ...(nameProblem === undefined ? {} : { name: nameProblem }), ...(addressProblem === undefined ? {} : { address: addressProblem }) };
};

/** The tools step's rows, in the design's order. */
export const ORG_TOOLS = ["github", "jira", "linear"] as const;
export type OrgTool = (typeof ORG_TOOLS)[number];

/** A local board that can move into the organization. */
export interface OrgBoard {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/** Everything the dialog decided, handed to whoever creates the organization. */
export interface CreateOrgPlan {
  readonly name: string;
  readonly address: string;
  /** The domain whose sign-ins join as Members, or null when "Join by email domain" is off. */
  readonly joinDomain: string | null;
  /** P8c: the uploaded logo (a checked raster data URL, `org-logo-file.ts`), or absent: its letter. */
  readonly logo?: string;
  readonly invites: readonly ShareInvite[];
  /** The boards (project ids) that move into the organization; the rest stay local. */
  readonly boards: readonly string[];
}

export const finishCreateOrgPlan = (plan: CreateOrgPlan): CreateOrgPlan => ({ ...plan, name: plan.name.trim() });

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The done step's line: who is invited, then which boards to move. */
export const doneSummary = (name: string, invites: number, boards: number): string => {
  const people = invites === 0 ? "" : `${plural(invites, "person", "people")} to invite. `;
  const pick =
    boards === 0
      ? `There are no local boards to move. New boards start local; share one into ${name} from its board.`
      : `Pick the boards that should live in ${name}. The rest stay local on this Mac`;
  return `${people}${pick}`;
};

/** Ticks or unticks a board in the done step's list. */
export const toggleBoard = (picked: readonly string[], id: string): readonly string[] =>
  picked.includes(id) ? picked.filter((b) => b !== id) : [...picked, id];
