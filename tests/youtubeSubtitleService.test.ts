import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import express from "express";
import { createPublicApiProtection } from "../server/publicApiProtection.ts";
import {
  YoutubeSubtitleError,
  YoutubeSubtitleService,
  buildYtDlpArguments,
  canonicalizeYouTubeUrl,
  parseVttTimestamp,
  runChildProcess,
  validateVttContent,
  type ProcessRunner,
} from "../server/youtubeSubtitleService.ts";

const VALID_URL = "https://www.youtube.com/watch?v=tuNxsrFgOVw";
const VALID_VTT = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.500
みなさん、こんにちは。

00:00:03.000 --> 00:00:04.000
日本語のテストです。
`;
const AUTOMATIC_VTT = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.000 align:start
 
[音楽]

00:00:02.000 --> 00:00:03.000
皆さん、<00:00:02.500><c>こんにちは。</c>
`;
const VTT_WITH_EMPTY_CUES = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.000
みなさん、こんにちは。

00:00:02.000 --> 00:00:03.000
   

00:00:03.000 --> 00:00:04.000
<00:00:03.500><c></c>

00:00:04.000 --> 00:00:05.000
<font></font>

00:00:05.000 --> 00:00:06.000
日本語のテストです。
`;
const ENGLISH_VTT = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:02.500
Good morning.

00:00:03.000 --> 00:00:04.000
This is a test.
`;
const AUTOMATIC_ENGLISH_VTT = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:02.000
<00:00:01.500><c>Good</c> morning.
`;
const JAPANESE_VARIANT_VTT = `WEBVTT
Kind: captions
Language: ja-JP

00:00:01.000 --> 00:00:02.500
みなさん、こんにちは。
`;

async function makeTempDir(t: any): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nihongo-yt-dlp-test-"));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function outputPrefix(args: string[]): string {
  const index = args.indexOf("--output");
  assert.ok(index >= 0);
  return args[index + 1];
}

function runnerReturning(content: string, code = 0): ProcessRunner {
  return async ({ args }) => {
    if (code === 0 && content.length > 0) {
      await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, content, "utf8");
    }
    return { code, stderr: "" };
  };
}

function makeService(tempDir: string, runProcess: ProcessRunner, extra: object = {}) {
  return new YoutubeSubtitleService({
    executablePath: path.resolve("yt-dlp"),
    tempDir,
    timeoutMs: 1_000,
    maxConcurrent: 1,
    runProcess,
    ...extra,
  });
}

async function expectError(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof YoutubeSubtitleError);
    assert.equal(error.code, code);
    return true;
  });
}

test("canonicalizeYouTubeUrl accepts supported hosts and canonicalizes the video ID", () => {
  const urls = [
    VALID_URL,
    "https://youtu.be/tuNxsrFgOVw",
    "https://www.youtube.com/shorts/tuNxsrFgOVw",
    "https://www.youtube.com/embed/tuNxsrFgOVw",
  ];
  for (const url of urls) {
    assert.deepEqual(canonicalizeYouTubeUrl(url), {
      videoId: "tuNxsrFgOVw",
      canonicalUrl: VALID_URL,
    });
  }
});

test("canonicalizeYouTubeUrl rejects unsupported hosts, local paths, and injection attempts", () => {
  const invalidUrls = [
    "https://example.com/watch?v=tuNxsrFgOVw",
    "http://www.youtube.com/watch?v=tuNxsrFgOVw",
    "https://www.youtube.com/watch?v=short",
    "file:///etc/passwd",
    String.raw`C:\Windows\System32\calc.exe`,
    "https://www.youtube.com/watch?v=tuNxsrFgOVw;calc.exe",
    "https://user:pass@youtube.com/watch?v=tuNxsrFgOVw",
    "https://www.youtube.com/watch?v=tuNxsrFgOVw%0Acalc.exe",
  ];
  for (const url of invalidUrls) {
    assert.throws(
      () => canonicalizeYouTubeUrl(url),
      (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_YOUTUBE_URL",
    );
  }
});

test("buildYtDlpArguments uses fixed safe flags and Japanese VTT output", () => {
  const args = buildYtDlpArguments(VALID_URL, path.resolve("captions"), "manual");
  for (const flag of [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cache-dir",
    "--no-remote-components",
    "--skip-download",
    "--no-playlist",
    "--write-subs",
    "--sub-langs",
    "ja",
    "--sub-format",
    "vtt",
  ]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.ok(args.includes("node"));
  assert.equal(args.at(-1), VALID_URL);
  assert.ok(args.every((arg) => !arg.includes(";")));
});

test("VTT validation preserves Japanese text and accepts automatic caption markup", () => {
  const result = validateVttContent(AUTOMATIC_VTT);
  assert.equal(result.cueCount, 2);
  assert.equal(result.durationSeconds, 3);
  assert.equal(parseVttTimestamp("00:00:01.250"), 1.25);
  assert.equal(parseVttTimestamp("00:01:02.003"), 62.003);
  assert.equal(parseVttTimestamp("00:60.000"), null);
});

test("VTT validation skips empty cues and preserves valid Japanese content", async (t) => {
  const result = validateVttContent(VTT_WITH_EMPTY_CUES);
  assert.equal(result.cueCount, 2);
  assert.equal(result.durationSeconds, 6);

  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning(VTT_WITH_EMPTY_CUES));
  const extracted = await service.extract({ url: VALID_URL, captionType: "automatic" });
  assert.equal(extracted.cueCount, 2);
  assert.equal(extracted.content, VTT_WITH_EMPTY_CUES);
  assert.ok(
    extracted.content.indexOf("みなさん、こんにちは。") <
      extracted.content.indexOf("日本語のテストです。"),
  );
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("VTT validation still rejects malformed timestamps and documents with no valid cues", () => {
  for (const document of [
    "WEBVTT\nLanguage: ja\n\n00:00:01.000 --> invalid\n   \n",
    "WEBVTT\nLanguage: ja\n\n00:00:01.000 --> 00:00:02.000\n   \n",
  ]) {
    assert.throws(
      () => validateVttContent(document),
      (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_VTT",
    );
  }
});

test("VTT validation rejects malformed, non-Japanese, and invalid timestamp input", () => {
  const invalidDocuments = [
    "not vtt",
    "WEBVTT\n\n00:00:02.000 --> 00:00:01.000\n日本語\n",
    "WEBVTT\n\nnot-a-time --> 00:00:02.000\n日本語\n",
    "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n",
    "WEBVTT\n\n",
  ];
  for (const document of invalidDocuments) {
    assert.throws(
      () => validateVttContent(document),
      (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_VTT",
    );
  }
  assert.throws(
    () => validateVttContent(VALID_VTT, { maxDurationSeconds: 1 }),
    (error: unknown) =>
      error instanceof YoutubeSubtitleError && error.code === "SUBTITLE_DURATION_EXCEEDED",
  );
});

test("service returns validated Japanese VTT and removes its temporary job directory", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning(VALID_VTT));
  const result = await service.extract({ url: VALID_URL, captionType: "manual" });
  assert.equal(result.videoId, "tuNxsrFgOVw");
  assert.equal(result.language, "ja");
  assert.equal(result.format, "vtt");
  assert.equal(result.status, "completed");
  assert.equal(result.source, "manual");
  assert.equal(result.cueCount, 2);
  assert.ok(result.content.includes("みなさん、こんにちは。"));
  assert.ok(result.content.includes("00:00:01.000 --> 00:00:02.500"));
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service falls back to automatic Japanese captions after a manual failure", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async (parameters) => {
    calls += 1;
    if (parameters.args.includes("--write-subs")) return { code: 1, stderr: "no manual track" };
    await fs.writeFile(`${outputPrefix(parameters.args)}.ja.vtt`, AUTOMATIC_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({ url: VALID_URL, captionType: "any" });
  assert.equal(result.source, "automatic");
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service reports missing Japanese subtitles without returning internal errors", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning("", 0));
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "NO_JAPANESE_SUBTITLES",
  );
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service maps non-zero exits and invalid VTT to safe errors", async (t) => {
  const tempDir = await makeTempDir(t);
  const failedService = makeService(tempDir, runnerReturning("", 1));
  await expectError(
    failedService.extract({ url: VALID_URL, captionType: "manual" }),
    "YTDLP_FAILED",
  );

  const invalidService = makeService(tempDir, runnerReturning("not a subtitle"));
  await expectError(
    invalidService.extract({ url: VALID_URL, captionType: "manual" }),
    "INVALID_VTT",
  );
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service rejects invalid UTF-8 subtitle bytes", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, Buffer.from([0xff, 0xfe, 0x00]));
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "INVALID_VTT",
  );
});

test("service rejects temporary directories inside media directories", async (t) => {
  const tempDir = await makeTempDir(t);
  const mediaDir = path.join(tempDir, "nihongo_studio_media");
  const service = makeService(mediaDir, runnerReturning(VALID_VTT), {
    forbiddenTempDirs: [mediaDir],
  });
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "YTDLP_INVALID_CONFIG",
  );
});

test("service enforces the maximum subtitle file size", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning(VALID_VTT), { maxFileBytes: 10 });
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "SUBTITLE_TOO_LARGE",
  );
});

test("service reports a missing yt-dlp executable", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = new YoutubeSubtitleService({
    executablePath: path.join(os.tmpdir(), "missing-nihongo-yt-dlp"),
    tempDir,
    timeoutMs: 1_000,
  });
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "YTDLP_NOT_FOUND",
  );
});

class FakeChild extends EventEmitter {
  pid = 4242;
  stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

test("process timeout terminates the child and returns a safe timeout error", async () => {
  const child = new FakeChild();
  let terminated = false;
  const spawnProcess = (() => child) as unknown as typeof spawn;
  await assert.rejects(
    runChildProcess("C:\\yt-dlp.exe", [], {
      timeoutMs: 20,
      spawnProcess,
      terminateProcess: (target) => {
        terminated = true;
        target.kill();
      },
    }),
    (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "YTDLP_TIMEOUT",
  );
  assert.equal(terminated, true);
  assert.equal(child.killed, true);
});

test("service enforces concurrency and releases the slot after completion", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  let releaseFirst: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const runner: ProcessRunner = async ({ args }) => {
    calls += 1;
    if (calls === 1) {
      markStarted?.();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, VALID_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const first = service.extract({ url: VALID_URL, captionType: "manual" });
  await started;
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual" }),
    "EXTRACTION_BUSY",
  );
  releaseFirst?.();
  assert.equal((await first).status, "completed");
  assert.equal((await service.extract({ url: VALID_URL, captionType: "manual" })).status, "completed");
});

test("the existing API protection applies the dedicated subtitle rate limit", async () => {
  const app = express();
  const protection = createPublicApiProtection({
    "youtube-subtitles": { windowMs: 1_000, maxAttempts: 1 },
  });
  app.use("/api", protection.middleware);
  app.post("/api/listening-studio/youtube/subtitles", (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/api/listening-studio/youtube/subtitles`;
  try {
    const first = await fetch(url, { method: "POST" });
    assert.equal(first.status, 200);
    const second = await fetch(url, { method: "POST" });
    assert.equal(second.status, 429);
    assert.deepEqual(await second.json(), {
      error: "Request rate limit reached. Please retry later.",
      code: "RATE_LIMITED",
    });
  } finally {
    protection.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("unauthenticated extraction requests succeed and invalid URLs remain rejected", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning(VALID_VTT));
  const app = express();
  app.post(
    "/api/listening-studio/youtube/subtitles",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const result = await service.extract({
          url: req.body?.url,
          captionType: req.body?.captionType,
          language: req.body?.language,
          languages: req.body?.languages,
        });
        res.json(result);
      } catch (error) {
        if (error instanceof YoutubeSubtitleError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(500).json({ error: "Unable to extract subtitles.", code: "INTERNAL_ERROR" });
      }
    },
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/api/listening-studio/youtube/subtitles`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: VALID_URL,
        captionType: "manual",
        languages: ["ja"],
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.language, "ja");
    assert.ok(payload.content.includes("みなさん、こんにちは。"));

    const invalid = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/watch?v=tuNxsrFgOVw" }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "INVALID_YOUTUBE_URL");
    assert.deepEqual(await fs.readdir(tempDir), []);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("service returns an English track when only English is requested", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    const language = args[args.indexOf("--sub-langs") + 1];
    if (language === "en") {
      await fs.writeFile(`${outputPrefix(args)}.en.vtt`, ENGLISH_VTT, "utf8");
    }
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    language: "en",
  });
  assert.equal(result.language, "en");
  assert.equal(result.tracks?.length, 1);
  assert.equal(result.tracks?.[0].language, "en");
  assert.equal(result.tracks?.[0].languageTag, "en");
  assert.ok(result.content.includes("Good morning."));
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service returns separate Japanese and English tracks without merging cues", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    assert.ok(args.includes("--skip-download"));
    const language = args[args.indexOf("--sub-langs") + 1];
    if (language === "ja") {
      await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, VALID_VTT, "utf8");
    } else if (language === "en") {
      await fs.writeFile(`${outputPrefix(args)}.en.vtt`, ENGLISH_VTT, "utf8");
    }
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    languages: ["ja", "en"],
  });
  assert.equal(result.language, "ja");
  assert.deepEqual(result.tracks?.map((track) => track.language), ["ja", "en"]);
  assert.equal(result.tracks?.[0].cueCount, 2);
  assert.equal(result.tracks?.[1].cueCount, 2);
  assert.notEqual(result.tracks?.[0].content, result.tracks?.[1].content);
  assert.equal(result.missingLanguages, undefined);
  assert.equal(result.errors, undefined);
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service returns an available track when the other language is missing", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    const language = args[args.indexOf("--sub-langs") + 1];
    if (language === "en") {
      await fs.writeFile(`${outputPrefix(args)}.en.vtt`, ENGLISH_VTT, "utf8");
    }
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    languages: "ja,en",
  });
  assert.equal(result.language, "en");
  assert.deepEqual(result.tracks?.map((track) => track.language), ["en"]);
  assert.deepEqual(result.missingLanguages, ["ja"]);
  assert.equal(result.errors?.[0].code, "NO_JAPANESE_SUBTITLES");
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service returns structured NO_USABLE_SUBTITLES when both tracks are missing", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning("", 0));
  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja", "en"] }),
    (error: unknown) => {
      assert.ok(error instanceof YoutubeSubtitleError);
      assert.equal(error.code, "NO_USABLE_SUBTITLES");
      assert.deepEqual(error.details?.languages, ["ja", "en"]);
      assert.deepEqual(error.details?.errors, [
        { language: "ja", code: "NO_JAPANESE_SUBTITLES" },
        { language: "en", code: "NO_ENGLISH_SUBTITLES" },
      ]);
      return true;
    },
  );
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service falls back to automatic English captions independently", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async ({ args }) => {
    calls += 1;
    if (args.includes("--write-subs")) return { code: 1, stderr: "no manual track" };
    await fs.writeFile(`${outputPrefix(args)}.en.vtt`, AUTOMATIC_ENGLISH_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({
    url: VALID_URL,
    captionType: "any",
    language: "en",
  });
  assert.equal(result.source, "automatic");
  assert.equal(result.tracks?.[0].source, "automatic");
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("service selects a language variant after the exact tag has no file", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    const language = args[args.indexOf("--sub-langs") + 1];
    if (language === "ja") return { code: 0, stderr: "" };
    assert.ok(language.includes("ja("));
    await fs.writeFile(`${outputPrefix(args)}.ja-JP.vtt`, JAPANESE_VARIANT_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    language: "ja",
  });
  assert.equal(result.tracks?.[0].languageTag, "ja-JP");
  assert.ok(result.content.includes("みなさん"));
  assert.deepEqual(await fs.readdir(tempDir), []);
});

test("language-aware validation rejects wrong metadata, empty cues, and reversed cue order", () => {
  assert.equal(
    validateVttContent(ENGLISH_VTT, { language: "en", requireLanguageTag: true }).cueCount,
    2,
  );
  assert.throws(
    () => validateVttContent(ENGLISH_VTT, { language: "ja" }),
    (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_VTT",
  );
  assert.throws(
    () => validateVttContent(
      "WEBVTT\nLanguage: en\n\n00:00:03.000 --> 00:00:04.000\nLater.\n\n00:00:01.000 --> 00:00:02.000\nEarlier.\n",
      { language: "en" },
    ),
    (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_VTT",
  );
  assert.throws(
    () => validateVttContent(
      "WEBVTT\nLanguage: en\n\n00:00:01.000 --> 00:00:02.000\n   \n",
      { language: "en" },
    ),
    (error: unknown) => error instanceof YoutubeSubtitleError && error.code === "INVALID_VTT",
  );
});

test("service rejects invalid language input before starting a process", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual", language: "fr" }),
    "INVALID_LANGUAGE",
  );
  await expectError(
    service.extract({ url: VALID_URL, captionType: "manual", language: "ja", languages: "en" }),
    "INVALID_LANGUAGE",
  );
  assert.equal(calls, 0);
});

test("legacy requests keep the original response shape", async (t) => {
  const tempDir = await makeTempDir(t);
  const service = makeService(tempDir, runnerReturning(VALID_VTT));
  const result = await service.extract({ url: VALID_URL, captionType: "manual" });
  assert.equal(result.language, "ja");
  assert.equal(result.tracks, undefined);
  assert.equal(result.missingLanguages, undefined);
  assert.equal(result.errors, undefined);
});
