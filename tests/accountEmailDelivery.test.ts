import assert from "node:assert/strict";
import test from "node:test";
import { unavailableAccountEmailDelivery } from "../server/auth/accountEmailDelivery.ts";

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
