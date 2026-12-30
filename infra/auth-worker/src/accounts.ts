import type { D1Database, Env } from "./env.js";
import { randomToken } from "./jose.js";

/*
 * Accounts and identities (spec: "Accounts"). `sub` is a random Aftermath account id. An identity
 * (provider + provider subject) maps to one account; a new identity joins an existing account only
 * when both carry the same verified email (so an Apple private-relay address makes its own account).
 */

export type Provider = "google" | "apple" | "email";

export interface Identity {
  provider: Provider;
  subject: string;
  email: string | undefined;
  emailVerified: boolean;
}

export interface Account {
  id: string;
  email: string | null;
  emailVerified: boolean;
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const accountById = async (db: D1Database, id: string): Promise<Account | null> => {
  const row = await db.prepare("SELECT id, email, email_verified FROM accounts WHERE id = ?").bind(id).first<{ id: string; email: string | null; email_verified: number }>();
  return row === null ? null : { id: row.id, email: row.email, emailVerified: row.email_verified === 1 };
};

/** Whether a verified `email` may sign in here: everyone's, but on a test deployment only the testers'. */
export const mayEnter = (env: Env, email: string | null): boolean =>
  env.TESTERS_ONLY?.trim() !== "1" || (email !== null && (env.TESTERS ?? "").split(",").map(normalizeEmail).includes(email) && email !== "");

/** As `mayEnter`, for someone already signed in: a tester taken off the list is out at once. */
export const mayStay = async (env: Env, accountId: string): Promise<boolean> => {
  if (env.TESTERS_ONLY?.trim() !== "1") return true;
  const account = await accountById(env.DB, accountId);
  return account !== null && mayEnter(env, account.emailVerified ? account.email : null);
};

/** The account this identity signs in to, made (or joined, by verified email) on first sight. */
export const resolveAccount = async (env: Env, identity: Identity, nowS: number): Promise<Account> => {
  const email = identity.email === undefined || identity.email.trim() === "" ? null : normalizeEmail(identity.email);
  const verified = email !== null && identity.emailVerified ? 1 : 0;
  if (!mayEnter(env, verified === 1 ? email : null)) throw new Error("not a tester of this deployment");
  const db = env.DB;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const known = await db
      .prepare("SELECT account_id FROM identities WHERE provider = ? AND subject = ?")
      .bind(identity.provider, identity.subject)
      .first<{ account_id: string }>();
    if (known !== null) {
      await db
        .prepare("UPDATE identities SET email = ?, email_verified = ? WHERE provider = ? AND subject = ?")
        .bind(email, verified, identity.provider, identity.subject)
        .run();
      const account = await accountById(db, known.account_id);
      if (account !== null) return account;
      throw new Error("identity without account");
    }

    const sibling =
      verified === 1
        ? await db
            .prepare("SELECT account_id FROM identities WHERE email = ? AND email_verified = 1 ORDER BY created_at LIMIT 1")
            .bind(email)
            .first<{ account_id: string }>()
        : null;

    try {
      if (sibling !== null) {
        await db
          .prepare("INSERT INTO identities (provider, subject, account_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(identity.provider, identity.subject, sibling.account_id, email, verified, nowS)
          .run();
        const account = await accountById(db, sibling.account_id);
        if (account !== null) return account;
        throw new Error("identity without account");
      }
      const id = randomToken(16);
      await db.batch([
        db.prepare("INSERT INTO accounts (id, email, email_verified, created_at) VALUES (?, ?, ?, ?)").bind(id, email, verified, nowS),
        db
          .prepare("INSERT INTO identities (provider, subject, account_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(identity.provider, identity.subject, id, email, verified, nowS),
      ]);
      return { id, email, emailVerified: verified === 1 };
    } catch (error) {
      // Another request made this identity first: read it again.
      if (attempt === 1) throw error;
    }
  }
  throw new Error("unreachable");
};
