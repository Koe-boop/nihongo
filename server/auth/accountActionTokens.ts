import crypto from "node:crypto";
import type { AccountEmailPurpose } from "./accountEmailDelivery.ts";

export interface AccountActionTokenRecord {
  userId: string;
  purpose: AccountEmailPurpose;
  tokenHash: string;
  expiresAt: Date;
}

/** Implementations must atomically consume-and-delete only an unexpired token. */
export interface AccountActionTokenStore {
  create(record: AccountActionTokenRecord): Promise<void>;
  consume(tokenHash: string, purpose: AccountEmailPurpose, now: Date): Promise<string | null>;
}

export async function issueAccountActionToken(
  store: AccountActionTokenStore,
  userId: string,
  purpose: AccountEmailPurpose,
  expiresAt: Date,
  now = new Date(),
): Promise<string> {
  if (!userId || !Number.isFinite(expiresAt.getTime()) || expiresAt <= now) {
    throw new Error("A valid user and future token expiry are required.");
  }
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
  await store.create({ userId, purpose, tokenHash, expiresAt });
  return rawToken;
}

export async function consumeAccountActionToken(
  store: AccountActionTokenStore,
  rawToken: string,
  purpose: AccountEmailPurpose,
  now = new Date(),
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return null;
  const tokenHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
  return store.consume(tokenHash, purpose, now);
}
