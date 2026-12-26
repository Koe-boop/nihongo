import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  prepareVideoTranscriptionJob,
  runLargeVideoTranscriptionJob,
  transcribeMediaFile,
} from "../src/services/aiArchitecture.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(
  handler: (input: unknown, init?: RequestInit) => Response | Promise<Response>,
  captured?: { url?: string; init?: RequestInit }
): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (captured) {
      captured.url = String(input);
      captured.init = init;
    }
    return handler(input, init);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ndjsonResponse(lines: unknown[], status = 200): Response {
  return new Response(lines.map((line) => JSON.stringify(line)).join("\n") + "\n", {
    status,
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

const noop = () => {};

test("transcribeMediaFile: 404 JSON error body preserves the backend message", async () => {
  mockFetch(() => jsonResponse({ error: "API endpoint not found." }, 404));
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message === "API endpoint not found."
  );
});

test("transcribeMediaFile: 429 rate limit message is preserved", async () => {
  mockFetch(() =>
    jsonResponse(
      { error: "Request rate limit reached. Please retry later.", code: "RATE_LIMITED" },
      429
    )
  );
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message === "Request rate limit reached. Please retry later."
  );
});

test("transcribeMediaFile: 500 JSON error message is preserved", async () => {
  mockFetch(() => jsonResponse({ error: "Internal transcription failure." }, 500));
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message === "Internal transcription failure."
  );
});

test("transcribeMediaFile: non-JSON error body (dev-server 404 text) is preserved", async () => {
  mockFetch(() => new Response("Cannot POST /api/transcribe", { status: 404 }));
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message === "Cannot POST /api/transcribe"
  );
});

test("transcribeMediaFile: HTTP error is never interpreted as a transcript event", async () => {
  // A 500 whose body looks like a completed NDJSON event must still throw.
  mockFetch(() =>
    ndjsonResponse(
      [
        {
          stage: "completed",
          sentences: [
            {
              sentenceId: "s001",
              japanese: "テスト",
              hiragana: "テスト",
              romaji: "tesuto",
              burmese: "စမ်းသပ်မှု",
              startTime: 0,
              endTime: 1,
            },
          ],
        },
      ],
      500
    )
  );
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message.includes("500")
  );
});

test("transcribeMediaFile: NDJSON success stream resolves sentences and reports progress", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  mockFetch(
    () =>
      ndjsonResponse([
        { stage: "extracting", message: "Preparing audio stream..." },
        { stage: "transcribing", message: "Transcribing spoken Japanese..." },
        {
          stage: "completed",
          sentences: [
            {
              sentenceId: "s001",
              japanese: "こんにちは",
              hiragana: "こんにちは",
              romaji: "konnichiwa",
              burmese: "မင်္ဂလာပါ",
              startTime: 0,
              endTime: 1.5,
              confidence: 0.9,
            },
          ],
        },
      ]),
    captured
  );
  const progress: Array<{ stage?: string }> = [];
  const sentences = await transcribeMediaFile(
    new Blob(["audio"]),
    "a.mp3",
    "audio/mpeg",
    2,
    (evt) => progress.push(evt)
  );
  assert.equal(sentences.length, 1);
  assert.equal(sentences[0].japanese, "こんにちは");
  assert.ok(progress.some((evt) => evt.stage === "extracting"));
  assert.ok(progress.some((evt) => evt.stage === "transcribing"));
  assert.ok(progress.some((evt) => evt.stage === "completed"));
  // Request contract: POST the raw blob to /api/transcribe with metadata headers.
  assert.equal(captured.url, "/api/transcribe");
  assert.equal(captured.init?.method, "POST");
  const headers = captured.init?.headers as Record<string, string>;
  assert.equal(headers["Content-Type"], "application/octet-stream");
  assert.equal(headers["x-mime-type"], "audio/mpeg");
  assert.equal(headers["x-duration-seconds"], "2");
  assert.ok(headers["x-file-name"]);
});

test("transcribeMediaFile: HTTP 200 NDJSON failed event still throws the server message", async () => {
  mockFetch(() =>
    ndjsonResponse([
      { stage: "failed", error: "GEMINI_API_KEY is not configured in Settings > Secrets." },
    ])
  );
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop),
    (err: Error) => err.message === "GEMINI_API_KEY is not configured in Settings > Secrets."
  );
});

test("transcribeMediaFile: abort during error-body read re-throws AbortError", async () => {
  const res = new Response("server error", { status: 500 });
  res.text = () => Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  mockFetch(() => res);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    transcribeMediaFile(new Blob(["audio"]), "a.mp3", "audio/mpeg", 1, noop, controller.signal),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError"
  );
});

test("prepareVideoTranscriptionJob: 500 JSON error message is preserved", async () => {
  mockFetch(() => jsonResponse({ error: "Job preparation failed on server." }, 500));
  await assert.rejects(
    prepareVideoTranscriptionJob("media_test1234", {}, noop),
    (err: Error) => err.message === "Job preparation failed on server."
  );
});

test("prepareVideoTranscriptionJob: NDJSON prepared event resolves the job", async () => {
  mockFetch(() =>
    ndjsonResponse([
      {
        stage: "prepared",
        jobId: "job_test1234",
        mediaKey: "media_test1234",
        durationSeconds: 65,
        chunks: [],
      },
    ])
  );
  const result = await prepareVideoTranscriptionJob("media_test1234", {}, noop);
  assert.equal(result.jobId, "job_test1234");
  assert.equal(result.mediaKey, "media_test1234");
  assert.equal(result.durationSeconds, 65);
});

test("runLargeVideoTranscriptionJob: 429 rate limit message is preserved", async () => {
  mockFetch(() =>
    jsonResponse(
      { error: "Request rate limit reached. Please retry later.", code: "RATE_LIMITED" },
      429
    )
  );
  await assert.rejects(
    runLargeVideoTranscriptionJob("media_test1234", {}, noop),
    (err: Error) => err.message === "Request rate limit reached. Please retry later."
  );
});
