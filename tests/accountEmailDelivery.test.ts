import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { unavailableAccountEmailDelivery } from "../server/auth/accountEmailDelivery.ts";
import type { AccountEmailDelivery, AccountEmailMessage } from "../server/auth/accountEmailDelivery.ts";
import {
  consumeAccountActionToken,
  issueAccountActionToken,
} from "../server/auth/accountActionTokens.ts";
import type {
  AccountActionTokenRecord,
  AccountActionTokenStore,
} from "../server/auth/accountActionTokens.ts";

test("account email flows fail closed until a real delivery provider is configured", async () => {
  assert.equal(unavailableAccountEmailDelivery.isConfigured(), false);
  assert.deepEqual(
    await unavailableAccountEmailDelivery.send({
      recipient: "synthetic@example.test",
      purpose: "verification",
      actionUrl: "https://example.test/verify",
    }),
    { sent: false },
  );
});

test("account action tokens persist only hashes and are single-use, purpose-bound, and expiring", async () => {
  class MockTokenStore implements AccountActionTokenStore {
    readonly records = new Map<string, AccountActionTokenRecord>();
    async create(record: AccountActionTokenRecord) {
      this.records.set(record.tokenHash, record);
    }
    async consume(hash: string, purpose: AccountActionTokenRecord["purpose"], now: Date) {
      const record = this.records.get(hash);
      if (!record || record.purpose !== purpose) return null;
      this.records.delete(hash);
      return record.expiresAt > now ? record.userId : null;
    }
  }

  const store = new MockTokenStore();
  const now = new Date("2026-01-01T00:00:00.000Z");
  const token = await issueAccountActionToken(
    store,
    "user-1",
    "verification",
    new Date(now.getTime() + 60_000),
    now,
  );
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(store.records.size, 1);
  assert.equal([...store.records.keys()][0], crypto.createHash("sha256").update(token).digest("hex"));
  assert.equal(await consumeAccountActionToken(store, token, "password-recovery", now), null);
  assert.equal(await consumeAccountActionToken(store, token, "verification", now), "user-1");
  assert.equal(await consumeAccountActionToken(store, token, "verification", now), null);

  const expired = await issueAccountActionToken(
    store,
    "user-1",
    "password-recovery",
    new Date(now.getTime() + 1),
    now,
  );
  assert.equal(
    await consumeAccountActionToken(store, expired, "password-recovery", new Date(now.getTime() + 2)),
    null,
  );
});

test("mock email provider receives provider-neutral action messages", async () => {
  const sent: AccountEmailMessage[] = [];
  const mockProvider: AccountEmailDelivery = {
    isConfigured: () => true,
    send: async (message) => { sent.push(message); return { sent: true }; },
  };
  assert.deepEqual(
    await mockProvider.send({ recipient: "synthetic@example.test", purpose: "password-recovery", actionUrl: "https://example.test/reset?token=synthetic" }),
    { sent: true },
  );
  assert.equal(sent[0].purpose, "password-recovery");
});
