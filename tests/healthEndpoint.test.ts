import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import { publicLivenessHandler } from "../server/health.ts";

test("public liveness responds with only a minimal 2xx payload, including refresh requests", () => {
  const responseState: { statusCode: number; body: unknown } = {
    statusCode: 0,
    body: undefined,
  };
  const response = {
    status(code: number) {
      responseState.statusCode = code;
      return this;
    },
    json(body: unknown) {
      responseState.body = body;
      return this;
    },
  } as unknown as Response;

  publicLivenessHandler(
    { query: { refresh: "1" } } as unknown as Request,
    response,
  );

  assert.equal(responseState.statusCode, 200);
  assert.deepEqual(responseState.body, { ok: true });
});
