import assert from "node:assert/strict";
import test from "node:test";
import { buildContentSecurityPolicyReportOnly } from "../server/securityHeaders.ts";

test("CSP Report-Only includes reviewed app, font, and embedded media origins", () => {
  const policy = buildContentSecurityPolicyReportOnly();
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /object-src 'none'/);
  assert.match(policy, /base-uri 'self'/);
  assert.match(policy, /frame-ancestors 'self'/);
  assert.match(policy, /frame-src 'self' https:\/\/www\.youtube\.com https:\/\/www\.tiktok\.com/);
  assert.match(policy, /https:\/\/fonts\.googleapis\.com/);
  assert.match(policy, /https:\/\/fonts\.gstatic\.com/);
  assert.doesNotMatch(policy, /\*\.example|https:\/\/\*/);
});
