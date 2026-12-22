import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import express from "express";
import {
  SubtitleTranslationError,
  SubtitleTranslationService,
  type SubtitleTranslationDiagnostic,
  type SubtitleTranslationGeminiClient,
  type SubtitleTranslationInput,
  type SubtitleTranslationServiceOptions,
} from "../server/subtitleTranslationService.ts";
import {
  createSubtitleTranslationRouter,
  SUBTITLE_TRANSLATION_PATH,
} from "../server/subtitleTranslationRoutes.ts";
import { createPublicApiProtection } from "../server/publicApiProtection.ts";

type GenerateParams = Parameters<
  SubtitleTranslationGeminiClient["models"]["generateContent"]
>[0];
type FakeResponse = { text?: string };
type FakeHandler = (
  parameters: GenerateParams,
) => FakeResponse | Promise<FakeResponse>;

function makeService(
  handler: FakeHandler,
  options: Partial<SubtitleTranslationServiceOptions> = {},
) {
  const calls: GenerateParams[] = [];
  const ai: SubtitleTranslationGeminiClient = {
    models: {
      generateContent: async (parameters) => {
        calls.push(parameters);
        return handler(parameters);
      },
    },
  };
  const service = new SubtitleTranslationService({
    ai,
    model: "test-model",
    hasApiKey: () => true,
    retrySleep: async () => {},
    ...options,
  });
  return { service, calls };
}

function responseFor(
  language: "ja" | "en",
  cueIds: string[],
  texts: string[],
): FakeResponse {
  return {
    text: JSON.stringify({
      language,
      translations: cueIds.map((cueId, index) => ({
        cueId,
        text: texts[index],
      })),
    }),
  };
}

async function expectError(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SubtitleTranslationError);
    assert.equal(error.code, code);
    return true;
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

const JAPANESE_INPUT = {
  language: "ja",
  cues: [
    {
      id: "s001",
      japanese: "今日は学校へ行きます。",
      startTime: "1",
      endTime: "2.5",
    },
    {
      id: "s002",
      japanese: "明日も行きます。",
      startTime: "3",
      endTime: "4",
    },
  ],
};

test("translates multiple Japanese cues while preserving IDs and source timestamps", async () => {
  const original = structuredClone(JAPANESE_INPUT);
  const { service, calls } = makeService(() =>
    responseFor("ja", ["s001", "s002"], [
      "မင်္ဂလာပါ",
      "ကျေးဇူးတင်ပါတယ်",
    ]),
  );
  const result = await service.translate(JAPANESE_INPUT);

  assert.deepEqual(result, {
    language: "ja",
    translations: [
      { cueId: "s001", text: "မင်္ဂလာပါ" },
      { cueId: "s002", text: "ကျေးဇူးတင်ပါတယ်" },
    ],
  });
  assert.deepEqual(JAPANESE_INPUT, original);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "test-model");
  const prompt = String(calls[0].contents);
  assert.ok(prompt.includes("Japanese"));
  assert.ok(prompt.includes("numbers"));
  assert.ok(prompt.includes("Do not summarize or omit information"));
  assert.ok(!prompt.includes("startTime"));
  assert.ok(!prompt.includes("endTime"));
  assert.ok(!prompt.includes("00:00"));
  assert.equal(calls[0].config?.responseMimeType, "application/json");
});

test("preserves natural Burmese text containing names and numbers", async () => {
  const translatedText = "2024 ခုနှစ်တွင်တွေ့ဆုံပါမည်";
  const { service } = makeService(() => responseFor("ja", ["s001"], [translatedText]));
  const result = await service.translate({
    language: "ja",
    cues: [{ cueId: "s001", text: "2024年に会いましょう。", startTime: 1, endTime: 2 }],
  });

  assert.deepEqual(result.translations, [{ cueId: "s001", text: translatedText }]);

  const numeric = makeService(() => responseFor("ja", ["s002"], ["2024"]));
  const numericResult = await numeric.service.translate({
    language: "ja",
    cues: [{ cueId: "s002", text: "2024年" }],
  });
  assert.deepEqual(numericResult.translations, [{ cueId: "s002", text: "2024" }]);
});

test("translates English cues without allowing client model selection", async () => {
  const { service, calls } = makeService(() =>
    responseFor("en", ["e001"], ["မင်္ဂလာပါ"]),
  );
  const result = await service.translate({
    language: "en",
    model: "client-selected-model",
    cues: [
      {
        cueId: "e001",
        text: "Good morning.",
        startTime: 1,
        endTime: 2.5,
      },
    ],
  } as SubtitleTranslationInput);

  assert.deepEqual(result, {
    language: "en",
    translations: [{ cueId: "e001", text: "မင်္ဂလာပါ" }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "test-model");
  assert.ok(String(calls[0].contents).includes("English"));
  assert.ok(!String(calls[0].contents).includes("client-selected-model"));
});

test("rejects missing, duplicate, unknown, empty, and out-of-order translations", async () => {
  const input = {
    language: "en",
    cues: [
      { cueId: "a", text: "One" },
      { cueId: "b", text: "Two" },
    ],
  };
  const invalidBodies = [
    { language: "en", translations: [{ cueId: "a", text: "တစ်" }] },
    {
      language: "en",
      translations: [
        { cueId: "a", text: "တစ်" },
        { cueId: "a", text: "နှစ်" },
      ],
    },
    {
      language: "en",
      translations: [
        { cueId: "a", text: "တစ်" },
        { cueId: "unknown", text: "နှစ်" },
      ],
    },
    {
      language: "en",
      translations: [
        { cueId: "a", text: " " },
        { cueId: "b", text: "နှစ်" },
      ],
    },
    {
      language: "en",
      translations: [
        { cueId: "b", text: "နှစ်" },
        { cueId: "a", text: "တစ်" },
      ],
    },
    {
      language: "en",
      translations: [
        { cueId: "a", text: "Hello" },
        { cueId: "b", text: "နှစ်" },
      ],
    },
    {
      language: "en",
      translations: [
        { cueId: "a", text: "今日は学校へ行きます。" },
        { cueId: "b", text: "明日も行きます。" },
      ],
    },
    { language: "ja", translations: [] },
  ];

  for (const body of invalidBodies) {
    const { service } = makeService(() => ({ text: JSON.stringify(body) }));
    await expectError(service.translate(input), "INVALID_GEMINI_RESPONSE");
  }
});

test("rejects invalid JSON and invalid input before or after the provider call", async () => {
  const invalidJson = makeService(() => ({ text: "not-json" }));
  await expectError(
    invalidJson.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "INVALID_GEMINI_RESPONSE",
  );

  const { service, calls } = makeService(() => responseFor("ja", ["a"], ["တစ်"]));
  await expectError(
    service.translate({ language: "fr", cues: [{ cueId: "a", text: "Hello" }] }),
    "UNSUPPORTED_LANGUAGE",
  );
  await expectError(
    service.translate({
      language: "ja",
      cues: [
        { cueId: "same", text: "一" },
        { cueId: "same", text: "二" },
      ],
    }),
    "DUPLICATE_CUE_ID",
  );
  await expectError(
    service.translate({ language: "ja", cues: [{ id: "", japanese: "一" }] }),
    "INVALID_CUE_ID",
  );
  assert.equal(calls.length, 0);

  const oversized = makeService(() => responseFor("ja", ["a"], ["တစ်"]), {
    maxRequestBytes: 20,
  });
  await expectError(
    oversized.service.translate({
      language: "ja",
      cues: [{ cueId: "a", text: "這是一個很長的測試" }],
    }),
    "REQUEST_TOO_LARGE",
  );
  assert.equal(oversized.calls.length, 0);
});

test("maps provider failures, rate limits, and missing API keys safely", async () => {
  const failure = makeService(() => {
    throw new Error("internal provider detail must not escape");
  });
  await assert.rejects(
    failure.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof SubtitleTranslationError);
      assert.equal(error.code, "GEMINI_API_ERROR");
      assert.ok(!error.message.includes("internal provider detail"));
      return true;
    },
  );

  const authFailure = makeService(() => {
    throw Object.assign(new Error("API_KEY_INVALID"), { status: 403 });
  });
  await expectError(
    authFailure.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "GEMINI_AUTH_FAILED",
  );

  const rateLimited = makeService(() => {
    throw Object.assign(new Error("429 RESOURCE_EXHAUSTED retryDelay=2s"), {
      status: 429,
    });
  });
  await assert.rejects(
    rateLimited.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof SubtitleTranslationError);
      assert.equal(error.code, "GEMINI_RATE_LIMITED");
      assert.equal(error.status, 429);
      assert.equal(error.retryAfterSeconds, 2);
      return true;
    },
  );

  const missingKey = makeService(() => responseFor("en", ["a"], ["မင်္ဂလာပါ"]), {
    hasApiKey: () => false,
  });
  await expectError(
    missingKey.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "GEMINI_API_KEY_MISSING",
  );
  assert.equal(missingKey.calls.length, 0);
});

test("retries a transient 503 and preserves exact cue IDs", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
    }
    return responseFor("ja", ["s001", "s002"], ["မင်္ဂလာပါ", "ကျေးဇူးတင်ပါတယ်"]);
  }, {
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  const result = await service.translate(JAPANESE_INPUT);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2_000]);
  assert.deepEqual(result.translations.map((item) => item.cueId), ["s001", "s002"]);
  assert.equal(new Set(result.translations.map((item) => item.cueId)).size, 2);
});

test("classifies 503, 504, and 529 as retryable with consistent final errors", async () => {
  const cases = [
    {
      status: 503,
      message: "503 UNAVAILABLE",
      code: "GEMINI_PROVIDER_UNAVAILABLE",
      finalStatus: 503,
    },
    {
      status: 504,
      message: "504 Gateway Timeout",
      code: "GEMINI_TRANSLATION_TIMEOUT",
      finalStatus: 504,
    },
    {
      status: 529,
      message: "529 OVERLOADED",
      code: "GEMINI_PROVIDER_OVERLOADED",
      finalStatus: 503,
    },
  ] as const;
  const input = { language: "en", cues: [{ cueId: "a", text: "Hello" }] } as const;

  for (const item of cases) {
    let attempts = 0;
    const delays: number[] = [];
    const { service, calls } = makeService(() => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error(item.message), { status: item.status });
      }
      return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
    }, {
      retrySleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    const result = await service.translate(input);
    assert.equal(calls.length, 2, item.message);
    assert.deepEqual(delays, [2_000], item.message);
    assert.equal(result.translations[0]?.text, "မင်္ဂလာပါ");
  }

  for (const item of cases) {
    const { service, calls } = makeService(() => {
      throw Object.assign(new Error(item.message), { status: item.status });
    });
    await assert.rejects(service.translate(input), (error: unknown) => {
      assert.ok(error instanceof SubtitleTranslationError);
      assert.equal(error.code, item.code);
      assert.equal(error.status, item.finalStatus);
      return true;
    });
    assert.equal(calls.length, 4, item.message);
  }
});

test("emits sanitized provider diagnostics with bounded nested-cause metadata", async () => {
  const diagnostics: SubtitleTranslationDiagnostic[] = [];
  const cause = Object.assign(new Error("raw nested provider detail"), {
    name: "ApiError",
    code: "UPSTREAM",
    status: 503,
  });
  const failure = Object.assign(new Error("raw wrapper detail"), {
    name: "Error",
    code: "WRAPPER",
    cause,
  });
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts === 1) throw failure;
    return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
  }, {
    onDiagnostic: (event) => diagnostics.push(event),
  });

  await service.translate({ language: "en", cues: [{ cueId: "a", text: "Hello" }] });
  assert.equal(calls.length, 2);
  const event = diagnostics.find((item) => item.stage === "gemini_provider_error");
  assert.ok(event);
  assert.equal(event.providerStatus, 503);
  assert.equal(event.providerErrorName, "ApiError");
  assert.equal(event.providerErrorCode, "WRAPPER");
  assert.equal(event.category, "UNAVAILABLE");
  assert.equal(event.causeCategory, "UNAVAILABLE");
  assert.equal(event.attempt, 1);
  assert.equal(typeof event.attemptElapsedMs, "number");
  assert.equal(typeof event.overallElapsedMs, "number");
  assert.equal(typeof event.remainingMs, "number");
  const serialized = JSON.stringify(event);
  for (const forbidden of ["raw nested provider detail", "raw wrapper detail", "Hello"]) {
    assert.ok(!serialized.includes(forbidden));
  }
});

test("reads Retry-After from a nested provider error without exceeding bounds", async () => {
  const delays: number[] = [];
  const cause = Object.assign(new Error("503 UNAVAILABLE"), {
    status: 503,
    headers: new Headers({ "retry-after": "3" }),
  });
  const failure = Object.assign(new Error("wrapper"), { cause });
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts === 1) throw failure;
    return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
  }, {
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  await service.translate({ language: "en", cues: [{ cueId: "a", text: "Hello" }] });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [3_000]);
});

test("bounds transient retries to three retries after the initial attempt", async () => {
  const delays: number[] = [];
  const { service, calls } = makeService(() => {
    throw Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
  }, {
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  await expectError(
    service.translate({ language: "en", cues: [{ cueId: "a", text: "Hello" }] }),
    "GEMINI_PROVIDER_UNAVAILABLE",
  );
  assert.equal(calls.length, 4);
  assert.deepEqual(delays, [2_000, 4_000, 8_000]);
});

test("honors a valid Retry-After header for HTTP 429", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error("429 RATE_LIMIT"), {
        status: 429,
        headers: new Headers({ "retry-after": "3" }),
      });
    }
    return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
  }, {
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  const result = await service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [3_000]);
  assert.equal(result.translations[0]?.cueId, "a");
});

test("caps Retry-After and remains bounded when rate limits persist", async () => {
  const delays: number[] = [];
  const { service, calls } = makeService(() => {
    throw Object.assign(new Error("429 RATE_LIMIT"), {
      status: 429,
      headers: { "retry-after": "120" },
    });
  }, {
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  await assert.rejects(
    service.translate({ language: "en", cues: [{ cueId: "a", text: "Hello" }] }),
    (error: unknown) => {
      assert.ok(error instanceof SubtitleTranslationError);
      assert.equal(error.code, "GEMINI_RATE_LIMITED");
      assert.equal(error.retryAfterSeconds, 30);
      return true;
    },
  );
  assert.equal(calls.length, 4);
  assert.deepEqual(delays, [30_000, 30_000, 30_000]);
});

test("does not retry authentication, invalid model, or invalid request errors", async () => {
  for (const [status, message, code] of [
    [403, "API_KEY_INVALID", "GEMINI_AUTH_FAILED"],
    [404, "NOT_FOUND", "GEMINI_API_ERROR"],
    [400, "INVALID_ARGUMENT", "GEMINI_API_ERROR"],
    [503, "NOT_FOUND", "GEMINI_API_ERROR"],
  ] as const) {
    const { service, calls } = makeService(() => {
      throw Object.assign(new Error(message), { status });
    });
    await expectError(
      service.translate({ language: "en", cues: [{ cueId: "a", text: "Hello" }] }),
      code,
    );
    assert.equal(calls.length, 1);
  }
});

test("retries a request timeout and recovers", async () => {
  const delays: number[] = [];
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts === 1) return new Promise<FakeResponse>(() => {});
    return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
  }, {
    timeoutMs: 20,
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });

  const result = await service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2_000]);
  assert.equal(result.translations[0]?.text, "မင်္ဂလာပါ");
});

test("bounds timeout retries and leaves cancellation untouched", async () => {
  const delays: number[] = [];
  const timed = makeService(() => new Promise<FakeResponse>(() => {}), {
    timeoutMs: 20,
    retrySleep: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });
  await expectError(
    timed.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "GEMINI_TRANSLATION_TIMEOUT",
  );
  assert.equal(timed.calls.length, 4);
  assert.deepEqual(delays, [2_000, 4_000, 8_000]);

  const controller = new AbortController();
  controller.abort();
  const cancelled = makeService(() => responseFor("en", ["a"], ["မင်္ဂလာပါ"]));
  await expectError(
    cancelled.service.translate(
      { language: "en", cues: [{ cueId: "a", text: "Hello" }] },
      controller.signal,
    ),
    "SUBTITLE_TRANSLATION_CANCELLED",
  );
  assert.equal(cancelled.calls.length, 0);
});

test("retries temporary network and HTTP 408 failures without retrying permanent errors", async () => {
  for (const failure of [
    () => Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
    () => Object.assign(new TypeError("fetch failed"), { status: 0 }),
    () => Object.assign(new Error("408 Request Timeout"), { status: 408 }),
  ]) {
    const delays: number[] = [];
    let attempts = 0;
    const { service, calls } = makeService(() => {
      attempts += 1;
      if (attempts === 1) throw failure();
      return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
    }, {
      retrySleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    const result = await service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(delays, [2_000]);
    assert.equal(result.translations[0]?.cueId, "a");
  }

  const permanent = makeService(() => {
    throw new TypeError("invalid request");
  });
  await expectError(
    permanent.service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "GEMINI_API_ERROR",
  );
  assert.equal(permanent.calls.length, 1);
});

test("default retry sequence succeeds within the overall deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());
  const delays: number[] = [];
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  let attempts = 0;
  const { service, calls } = makeService(() => {
    attempts += 1;
    if (attempts < 4) {
      throw Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
    }
    return responseFor("en", ["a"], ["မင်္ဂလာပါ"]);
  }, {
    timeoutMs: 1_000,
    overallTimeoutMs: 15_000,
    retrySleep: (milliseconds) => {
      delays.push(milliseconds);
      return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    },
    onDiagnostic: (event) => diagnostics.push(event),
  });

  const pending = service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  await flushMicrotasks();
  for (const delay of [2_000, 4_000, 8_000]) {
    t.mock.timers.tick(delay);
    await flushMicrotasks();
  }

  const result = await pending;
  assert.equal(calls.length, 4);
  assert.deepEqual(delays, [2_000, 4_000, 8_000]);
  assert.ok(!diagnostics.some((event) => event.stage === "gemini_provider_attempt"));
  assert.deepEqual(result.translations, [{ cueId: "a", text: "မင်္ဂလာပါ" }]);
});

test("Retry-After cannot exceed the overall deadline or start another attempt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());
  const delays: number[] = [];
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { service, calls } = makeService(() => {
    throw Object.assign(new Error("429 RATE_LIMIT"), {
      status: 429,
      headers: { "retry-after": "120" },
    });
  }, {
    timeoutMs: 10_000,
    overallTimeoutMs: 5_000,
    retrySleep: (milliseconds) => {
      delays.push(milliseconds);
      return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    },
    onDiagnostic: (event) => diagnostics.push(event),
  });

  const pending = service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  await flushMicrotasks();
  t.mock.timers.tick(5_000);

  await expectError(pending, "GEMINI_RETRY_DEADLINE_EXCEEDED");
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, [5_000]);
  assert.ok(diagnostics.some((event) =>
    event.stage === "gemini_retry_deadline" &&
    event.code === "GEMINI_RETRY_DEADLINE_EXCEEDED"
  ));
  for (const event of diagnostics) {
    const keys = Object.keys(event);
    for (const required of ["code", "elapsedMs", "stage"]) {
      assert.ok(keys.includes(required));
    }
    assert.ok(!keys.includes("message"));
    assert.ok(!keys.includes("body"));
    assert.ok(!keys.includes("headers"));
    assert.ok(!JSON.stringify(event).includes("Hello"));
    assert.ok(!JSON.stringify(event).includes("retry-after"));
  }
});

test("provider 504 retries stop at the deadline and abort the active request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());
  const providerSignals: AbortSignal[] = [];
  let attempts = 0;
  const { service, calls } = makeService((parameters) => {
    attempts += 1;
    if (parameters.config?.abortSignal) providerSignals.push(parameters.config.abortSignal);
    if (attempts === 1) {
      throw Object.assign(new Error("504 Gateway Timeout"), { status: 504 });
    }
    return new Promise<FakeResponse>(() => {});
  }, {
    timeoutMs: 10_000,
    overallTimeoutMs: 5_000,
    retrySleep: async () => {},
  });

  const pending = service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(5_000);

  await expectError(pending, "GEMINI_RETRY_DEADLINE_EXCEEDED");
  assert.equal(calls.length, 2);
  assert.equal(providerSignals[1]?.aborted, true);
});

test("overall deadline aborts an active provider request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());
  const providerSignals: AbortSignal[] = [];
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { service, calls } = makeService((parameters) => {
    if (parameters.config?.abortSignal) providerSignals.push(parameters.config.abortSignal);
    return new Promise<FakeResponse>(() => {});
  }, {
    timeoutMs: 10_000,
    overallTimeoutMs: 5_000,
    onDiagnostic: (event) => diagnostics.push(event),
  });

  const pending = service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  });
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(5_000);

  await expectError(pending, "GEMINI_RETRY_DEADLINE_EXCEEDED");
  assert.equal(calls.length, 1);
  assert.equal(providerSignals[0]?.aborted, true);
  assert.ok(diagnostics.some((event) => event.stage === "gemini_retry_deadline"));
});

test("caller cancellation remains distinct during an active attempt", async () => {
  const controller = new AbortController();
  const providerSignals: AbortSignal[] = [];
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { service, calls } = makeService((parameters) => {
    if (parameters.config?.abortSignal) providerSignals.push(parameters.config.abortSignal);
    return new Promise<FakeResponse>(() => {});
  }, {
    timeoutMs: 10_000,
    overallTimeoutMs: 10_000,
    onDiagnostic: (event) => diagnostics.push(event),
  });

  const pending = service.translate({
    language: "en",
    cues: [{ cueId: "a", text: "Hello" }],
  }, controller.signal);
  await flushMicrotasks();
  controller.abort();

  await expectError(pending, "SUBTITLE_TRANSLATION_CANCELLED");
  assert.equal(calls.length, 1);
  assert.equal(providerSignals[0]?.aborted, true);
  assert.ok(diagnostics.some((event) =>
    event.stage === "caller_cancellation" &&
    event.code === "SUBTITLE_TRANSLATION_CANCELLED"
  ));
  assert.ok(!diagnostics.some((event) => event.stage === "gemini_retry_deadline"));
});

test("provider-reported timeouts emit safe provider diagnostics", async () => {
  const diagnostics: Array<{ stage: string; code: string; elapsedMs: number }> = [];
  const { service, calls } = makeService(() => {
    throw Object.assign(new Error("408 Request Timeout"), { status: 408 });
  }, {
    onDiagnostic: (event) => diagnostics.push(event),
  });

  await expectError(
    service.translate({
      language: "en",
      cues: [{ cueId: "a", text: "Hello" }],
    }),
    "GEMINI_TRANSLATION_TIMEOUT",
  );
  assert.equal(calls.length, 4);
  assert.ok(diagnostics.some((event) =>
    event.stage === "gemini_provider_attempt" &&
    event.code === "GEMINI_TRANSLATION_TIMEOUT"
  ));
  assert.ok(!JSON.stringify(diagnostics).includes("Hello"));
});

async function startTranslationServer(
  service: Pick<SubtitleTranslationService, "translate">,
  jsonLimit: string | number = "64kb",
) {
  const app = express();
  app.use(
    createSubtitleTranslationRouter({ service, jsonLimit }),
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

test("allows unauthenticated Japanese and English translation and rejects oversized or malformed JSON", async () => {
  const { service, calls } = makeService((parameters) => {
    const payload = String(parameters.contents).split("\n\n").at(-1) ?? "{}";
    const data = JSON.parse(payload) as {
      cues: Array<{ cueId: string }>;
    };
    const language = String(parameters.contents).includes("English") ? "en" : "ja";
    return responseFor(
      language,
      data.cues.map((cue) => cue.cueId),
      data.cues.map(() => "မင်္ဂလာပါ"),
    );
  });
  const server = await startTranslationServer(service, "128b");
  const headers = { "content-type": "application/json" };

  try {
    for (const [language, cueId, text] of [
      ["ja", "s001", "こんにちは"],
      ["en", "e001", "Good morning."],
    ] as const) {
      const response = await fetch(`${server.baseUrl}${SUBTITLE_TRANSLATION_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ language, cues: [{ cueId, text }] }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        language,
        translations: [{ cueId, text: "မင်္ဂလာပါ" }],
      });
    }
    assert.equal(calls.length, 2);

    const oversized = await fetch(`${server.baseUrl}${SUBTITLE_TRANSLATION_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        language: "ja",
        cues: [{ cueId: "s001", text: "x".repeat(100) }],
      }),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), {
      error: "Subtitle translation request is too large.",
      code: "REQUEST_TOO_LARGE",
    });
    assert.equal(calls.length, 2);

    const malformed = await fetch(`${server.baseUrl}${SUBTITLE_TRANSLATION_PATH}`, {
      method: "POST",
      headers,
      body: "{",
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), {
      error: "Invalid JSON request body.",
      code: "INVALID_JSON",
    });
    assert.equal(calls.length, 2);
  } finally {
    await server.close();
  }
});

test("applies the existing AI rate-limit bucket to subtitle translation", async () => {
  const app = express();
  const protection = createPublicApiProtection({
    ai: { windowMs: 1_000, maxAttempts: 1 },
  });
  app.use("/api", protection.middleware);
  app.post(SUBTITLE_TRANSLATION_PATH, (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}${SUBTITLE_TRANSLATION_PATH}`;

  try {
    const first = await fetch(url, { method: "POST" });
    assert.equal(first.status, 200);
    const second = await fetch(url, { method: "POST" });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).code, "RATE_LIMITED");
  } finally {
    protection.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
