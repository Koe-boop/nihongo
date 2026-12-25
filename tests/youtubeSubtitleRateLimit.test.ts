import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  YoutubeSubtitleError,
  YoutubeSubtitleService,
  type ProcessRunner,
} from "../server/youtubeSubtitleService.ts";

const VALID_URL = "https://www.youtube.com/watch?v=tuNxsrFgOVw";
const RATE_LIMIT_STDERR = "WARNING: Unable to download webpage: HTTP Error 429: Too Many Requests";
const VALID_VTT = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.500
みなさん、こんにちは。
`;

async function makeTempDir(t: any): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nihongo-yt-dlp-ratelimit-test-"));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function makeService(tempDir: string, runProcess: ProcessRunner) {
  return new YoutubeSubtitleService({
    executablePath: path.resolve("yt-dlp"),
    tempDir,
    timeoutMs: 1_000,
    maxConcurrent: 1,
    runProcess,
  });
}

function outputPrefix(args: string[]): string {
  const index = args.indexOf("--output");
  assert.ok(index >= 0);
  return args[index + 1];
}

test("upstream YouTube 429 maps to YOUTUBE_RATE_LIMITED with retry metadata", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 1, stderr: RATE_LIMIT_STDERR };
  };
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: unknown) => {
      assert.ok(error instanceof YoutubeSubtitleError);
      const rateLimitError = error as YoutubeSubtitleError & { retryAfterSeconds?: number };
      assert.equal(rateLimitError.code, "YOUTUBE_RATE_LIMITED");
      assert.equal(rateLimitError.status, 429);
      assert.ok(
        (rateLimitError.retryAfterSeconds ?? 0) >= 1 &&
          (rateLimitError.retryAfterSeconds ?? 0) <= 60,
        "expected a bounded retryAfterSeconds",
      );
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("cooldown blocks new extractions without spawning yt-dlp and expires cleanly", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 1, stderr: RATE_LIMIT_STDERR };
  };
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_RATE_LIMITED",
  );
  assert.equal(calls, 1);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_RATE_LIMITED" && error.status === 429,
  );
  assert.equal(calls, 1, "cooldown must prevent a new yt-dlp process");

  (service as any).rateLimitState.until = 0;
  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_RATE_LIMITED",
  );
  assert.equal(calls, 2, "after cooldown expiry a new attempt must be allowed");
});

test("manual-to-automatic fallback does not amplify requests after upstream 429", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 1, stderr: RATE_LIMIT_STDERR };
  };
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "any", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_RATE_LIMITED",
  );
  assert.equal(calls, 1, "automatic fallback must not spawn after the manual attempt was rate limited");
});

test("HTTP 403 is classified distinctly, stays bounded, and does not trigger the rate-limit cooldown", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 1, stderr: "WARNING: Unable to download webpage: HTTP Error 403: Forbidden" };
  };
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "any", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_FORBIDDEN" && error.status === 403,
  );
  assert.equal(calls, 1, "403 must stop automatic fallback instead of amplifying requests");

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: any) => error.code === "YOUTUBE_FORBIDDEN" && error.status === 403,
  );
  assert.equal(calls, 2, "403 must not start a rate-limit cooldown");
});

test("generic yt-dlp failures are not misclassified as upstream 429", async (t) => {
  const tempDir = await makeTempDir(t);
  let calls = 0;
  const runner: ProcessRunner = async () => {
    calls += 1;
    return { code: 1, stderr: "generic failure" };
  };
  const service = makeService(tempDir, runner);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(
      service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
      (error: any) => error.code === "YTDLP_FAILED",
    );
  }
  assert.equal(calls, 2, "generic failures must not trigger a cooldown");
});

test("internal busy 429 is distinct, duplicates spawn no process, and failed jobs release slots", async (t) => {
  const tempDir = await makeTempDir(t);
  let releaseGate: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let calls = 0;
  let failNext = false;
  const runner: ProcessRunner = async ({ args }) => {
    calls += 1;
    markStarted?.();
    await gate;
    if (failNext) return { code: 1, stderr: "generic failure" };
    await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, VALID_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);

  const first = service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] });
  await started;
  assert.equal(calls, 1, "first request should have spawned its yt-dlp process");
  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: any) => {
      assert.equal(error.code, "EXTRACTION_BUSY");
      assert.equal(error.status, 429);
      assert.notEqual(error.code, "YOUTUBE_RATE_LIMITED");
      return true;
    },
  );
  assert.equal(calls, 1, "concurrent duplicate request must not spawn a second process");

  failNext = true;
  releaseGate!();
  await assert.rejects(first, (error: any) => error.code === "YTDLP_FAILED");

  failNext = false;
  const result = await service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] });
  assert.equal(result.tracks?.length, 1);
  assert.equal(calls, 2, "failed jobs must release the concurrency slot");
});

test("Japanese success is preserved when English extraction is rate limited", async (t) => {
  const tempDir = await makeTempDir(t);
  const runner: ProcessRunner = async ({ args }) => {
    const language = args[args.indexOf("--sub-langs") + 1];
    if (language === "ja") {
      await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, VALID_VTT, "utf8");
      return { code: 0, stderr: "" };
    }
    return { code: 1, stderr: RATE_LIMIT_STDERR };
  };
  const service = makeService(tempDir, runner);

  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    languages: ["ja", "en"],
  });
  assert.deepEqual(result.tracks?.map((track) => track.language), ["ja"]);
  assert.deepEqual(result.missingLanguages, ["en"]);
  assert.equal(result.errors?.[0].code, "YOUTUBE_RATE_LIMITED");
});
