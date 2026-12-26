import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { transcribeText } from "../src/services/aiArchitecture.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(handler: (input: unknown, init?: RequestInit) => Response | Promise<Response>, captured?: { url?: string; init?: RequestInit }): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (captured) {
      captured.url = String(input);
      captured.init = init;
    }
    return handler(input, init);
  }) as typeof fetch;
}

const sampleSentences = [
  {
    sentenceId: "s001",
    originalText: "こんにちは。",
    language: "ja" as const,
    japanese: "こんにちは。",
    hiragana: "こんにちは。",
    burmese: "မင်္ဂလာပါ",
    startTime: null,
    endTime: null,
    timestampsAvailable: false,
  },
];

test("transcribeText: success returns language and sentences (button handler success path)", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  mockFetch(
    () =>
      new Response(JSON.stringify({ language: "ja", sentences: sampleSentences }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    captured
  );
  const result = await transcribeText("こんにちは。", "ja");
  assert.equal(result.language, "ja");
  assert.equal(result.sentences.length, 1);
  assert.equal(result.sentences[0].japanese, "こんにちは。");
  assert.equal(result.sentences[0].burmese, "မင်္ဂလာပါ");
  // Request contract used by the Process with Gemini button handler.
  assert.equal(captured.url, "/api/transcribe-text");
  assert.equal(captured.init?.method, "POST");
  const headers = captured.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(captured.init?.body as string), { text: "こんにちは。", language: "ja" });
});

test("transcribeText: auto language sends undefined language field", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  mockFetch(
    () =>
      new Response(JSON.stringify({ language: "ja", sentences: sampleSentences }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    captured
  );
  await transcribeText("こんにちは。", undefined);
  // JSON.stringify omits undefined fields, so auto mode sends only { text }.
  assert.deepEqual(JSON.parse(captured.init?.body as string), { text: "こんにちは。" });
});

test("transcribeText: HTTP 500 with backend error message throws that message", async () => {
  mockFetch(
    () =>
      new Response(JSON.stringify({ error: "Simulated backend failure" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })
  );
  await assert.rejects(
    transcribeText("こんにちは。", "ja"),
    (err: Error) => err.message === "Simulated backend failure"
  );
});

test("transcribeText: HTTP 404 API-not-found error message is preserved", async () => {
  mockFetch(
    () =>
      new Response(JSON.stringify({ error: "API endpoint not found." }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })
  );
  await assert.rejects(
    transcribeText("こんにちは。", "ja"),
    (err: Error) => err.message === "API endpoint not found."
  );
});

test("transcribeText: HTTP 200 without sentences array is treated as failure", async () => {
  mockFetch(
    () =>
      new Response(JSON.stringify({ language: "ja" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
  );
  await assert.rejects(
    transcribeText("こんにちは。", "ja"),
    (err: Error) => err.message === "Text transcription failed (HTTP 200)."
  );
});

test("transcribeText: network failure rejects so the handler can surface it", async () => {
  mockFetch(() => {
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(
    transcribeText("こんにちは。", "ja"),
    (err: Error) => err.message === "Failed to fetch"
  );
});
