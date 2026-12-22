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
const VALID_VTT = `WEBVTT
Kind: captions
Language: ja

00:00:01.000 --> 00:00:02.500
みなさん、こんにちは。
`;
const LOG_PREFIX = "[youtube-subtitles] ";

async function makeTempDir(t: any): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nihongo-yt-dlp-diag-test-"));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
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

function captureLogs(t: any): string[] {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = original;
  });
  return logs;
}

function parseLog(entry: string): Record<string, unknown> {
  assert.ok(entry.startsWith(LOG_PREFIX), `unexpected log prefix: ${entry}`);
  return JSON.parse(entry.slice(LOG_PREFIX.length));
}

test("diagnostic logging redacts secrets and preserves the extraction error", async (t) => {
  const tempDir = await makeTempDir(t);
  const logs = captureLogs(t);
  const cookiePath = path.join(tempDir, "cookies.txt");
  await fs.writeFile(cookiePath, "# Netscape HTTP Cookie File\n", "utf8");
  const stderr = [
    `cookies ${cookiePath} rejected`,
    "https://www.youtube.com/watch?v=tuNxsrFgOVw?access_token=SUPERSECRET",
    "Authorization=Bearer SUPERSECRET",
    "DATABASE_URL=postgresql://user:pass@example.com/db",
    "API_KEY=SUPERSECRET",
    "C:\\Users\\user\\AppData\\Local\\Temp\\secret",
  ].join("\n");
  const runner: ProcessRunner = async () => ({ code: 1, stderr });
  const service = makeService(tempDir, runner, { cookiesFile: cookiePath });

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: unknown) => {
      assert.ok(error instanceof YoutubeSubtitleError);
      assert.equal(error.code, "YTDLP_FAILED");
      return true;
    },
  );

  assert.equal(logs.length, 1);
  const entry = parseLog(logs[0]);
  assert.equal(entry.language, "ja");
  assert.equal(entry.exitCode, 1);
  assert.equal(entry.errorCategory, "YTDLP_FAILED");
  assert.equal(entry.cookiesConfigured, true);
  assert.equal(typeof entry.nodeOnPath, "boolean");
  assert.equal(typeof entry.jobId, "string");
  assert.equal(typeof entry.durationMs, "number");

  const loggedStderr = String(entry.stderr);
  assert.ok(loggedStderr.includes("[REDACTED"), "expected redaction markers");
  for (const forbidden of [cookiePath, "SUPERSECRET", "postgresql", "https://", "C:\\Users"]) {
    assert.ok(!loggedStderr.includes(forbidden), `log leaked: ${forbidden}`);
  }
});

test("bot verification stderr keeps its category and message after sanitization", async (t) => {
  const tempDir = await makeTempDir(t);
  const logs = captureLogs(t);
  const runner: ProcessRunner = async () => ({
    code: 1,
    stderr: "Sign in to confirm you're not a bot",
  });
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
    (error: unknown) => {
      assert.ok(error instanceof YoutubeSubtitleError);
      assert.equal(error.code, "YOUTUBE_BOT_VERIFICATION");
      return true;
    },
  );

  assert.equal(logs.length, 1);
  const entry = parseLog(logs[0]);
  assert.equal(entry.errorCategory, "YOUTUBE_BOT_VERIFICATION");
  assert.equal(entry.cookiesConfigured, false);
  assert.ok(String(entry.stderr).includes("not a bot"));
});

test("diagnostic stderr is truncated to the configured limit", async (t) => {
  const tempDir = await makeTempDir(t);
  const logs = captureLogs(t);
  const runner: ProcessRunner = async () => ({ code: 1, stderr: "x".repeat(5_000) });
  const service = makeService(tempDir, runner);

  await assert.rejects(
    service.extract({ url: VALID_URL, captionType: "manual", languages: ["ja"] }),
  );

  assert.equal(logs.length, 1);
  const entry = parseLog(logs[0]);
  assert.ok(String(entry.stderr).length <= 2_000);
});

test("successful extraction emits no diagnostic log and still succeeds", async (t) => {
  const tempDir = await makeTempDir(t);
  const logs = captureLogs(t);
  const runner: ProcessRunner = async ({ args }) => {
    await fs.writeFile(`${outputPrefix(args)}.ja.vtt`, VALID_VTT, "utf8");
    return { code: 0, stderr: "" };
  };
  const service = makeService(tempDir, runner);

  const result = await service.extract({
    url: VALID_URL,
    captionType: "manual",
    languages: ["ja"],
  });
  assert.equal(result.tracks?.length, 1);
  assert.equal(logs.length, 0);
});

function outputPrefix(args: string[]): string {
  const index = args.indexOf("--output");
  assert.ok(index >= 0);
  return args[index + 1];
}
