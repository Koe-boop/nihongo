import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

export const YOUTUBE_SUBTITLE_MAX_BYTES = 2 * 1024 * 1024;
export const YOUTUBE_SUBTITLE_MAX_DURATION_SECONDS = 4 * 60 * 60;

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_STDERR_CHARS = 8_192;
const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/;
const JAPANESE_PATTERN = /[\u3040-\u30ff\u3400-\u9fff]/;
const ENGLISH_PATTERN = /[A-Za-z]/;
const VTT_TIMESTAMP_PATTERN = /^(?:(\d+):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
const LANGUAGE_TAG_PATTERN = /^(ja|en)(?:[-_][a-z0-9]+)*$/i;

export type SubtitleLanguage = "ja" | "en";
export type SubtitleSource = "manual" | "automatic";
export type SubtitleSourcePreference = SubtitleSource | "any";

export interface CanonicalYouTubeUrl {
  videoId: string;
  canonicalUrl: string;
}

export interface ExtractSubtitlesInput {
  url: unknown;
  captionType?: SubtitleSourcePreference;
  language?: string;
  languages?: string | string[];
}

export interface SubtitleTrackResult {
  language: SubtitleLanguage;
  languageTag: string;
  content: string;
  format: "vtt";
  status: "completed";
  source: SubtitleSource;
  cueCount: number;
  durationSeconds: number;
}

export interface SubtitleTrackError {
  language: SubtitleLanguage;
  code: string;
  message: string;
}

export interface ExtractSubtitlesResult {
  videoId: string;
  content: string;
  language: SubtitleLanguage;
  format: "vtt";
  status: "completed";
  source: SubtitleSource;
  cueCount: number;
  durationSeconds: number;
  tracks?: SubtitleTrackResult[];
  missingLanguages?: SubtitleLanguage[];
  errors?: SubtitleTrackError[];
}

export interface ProcessResult {
  code: number | null;
  stderr: string;
}

export interface ProcessRunnerParameters {
  executablePath: string;
  args: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}

export type ProcessRunner = (
  parameters: ProcessRunnerParameters,
) => Promise<ProcessResult>;

export interface YoutubeSubtitleServiceOptions {
  executablePath?: string;
  timeoutMs?: number | string;
  maxConcurrent?: number | string;
  tempDir?: string;
  cookiesFile?: string;
  forbiddenTempDirs?: string[];
  maxFileBytes?: number;
  maxDurationSeconds?: number;
  runProcess?: ProcessRunner;
}

interface ResolvedServiceOptions {
  executablePath: string;
  timeoutMs: number;
  maxConcurrent: number;
  tempDir: string;
  cookiesFile: string | null;
  rateLimitState: { until: number };
  maxFileBytes: number;
  maxDurationSeconds: number;
  runProcess: ProcessRunner;
}

export interface YoutubeSubtitleErrorDetails {
  languages?: SubtitleLanguage[];
  errors?: Array<{ language: SubtitleLanguage; code: string }>;
}

export class YoutubeSubtitleError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly details?: YoutubeSubtitleErrorDetails;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
    details?: YoutubeSubtitleErrorDetails,
  ) {
    super(message);
    this.name = "YoutubeSubtitleError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }
}

function invalidUrl(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(400, "INVALID_YOUTUBE_URL", "Invalid YouTube URL.");
}

function invalidVtt(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(502, "INVALID_VTT", "The extracted subtitle file is invalid.");
}

function extractionFailed(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(502, "YTDLP_FAILED", "Subtitle extraction failed.");
}

function classifyYtDlpFailure(stderr: string): YoutubeSubtitleError {
  if (/HTTP Error 429|429 Too Many Requests/i.test(stderr)) {
    return new YoutubeSubtitleError(
      429,
      "YOUTUBE_RATE_LIMITED",
      "YouTube rate limit reached. Please try again later.",
      60,
    );
  }
  if (/HTTP Error 403|403 Forbidden/i.test(stderr)) {
    return new YoutubeSubtitleError(
      403,
      "YOUTUBE_FORBIDDEN",
      "YouTube denied access to this video's subtitles (HTTP 403).",
    );
  }
  if (/not a bot/i.test(stderr)) {
    return new YoutubeSubtitleError(
      502,
      "YOUTUBE_BOT_VERIFICATION",
      "YouTube requires browser verification before subtitles can be extracted.",
    );
  }
  return extractionFailed();
}

const YOUTUBE_DIAGNOSTIC_STDERR_MAX_CHARS = 2_000;

function sanitizeYtDlpStderr(stderr: string, cookiesFile: string | null): string {
  let sanitized = stderr;
  if (cookiesFile) {
    sanitized = sanitized.split(cookiesFile).join("[REDACTED_COOKIES_FILE]");
  }
  sanitized = sanitized
    .replace(/postgres(ql)?:\/\/\S+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/https?:\/\/\S+/gi, "[REDACTED_URL]")
    .replace(/[A-Za-z]:[\\/][Uu]sers[\\/][^\s]+/g, "[REDACTED_PATH]")
    .replace(/\/home\/[^\s]+/g, "[REDACTED_PATH]")
    .replace(/\/tmp\/[^\s]+/g, "[REDACTED_PATH]")
    .replace(/(authorization)\s*[:=][^\n]*/gi, "$1=[REDACTED]")
    .replace(/(authorization|api[_-]?key|access[_-]?key|secret|password|token)=[^\s&"']+/gi, "$1=[REDACTED]");
  return sanitized.slice(0, YOUTUBE_DIAGNOSTIC_STDERR_MAX_CHARS);
}

function logYtDlpDiagnostic(entry: Record<string, unknown>): void {
  try {
    console.error(`[youtube-subtitles] ${JSON.stringify(entry)}`);
  } catch {
    // Diagnostics must never affect extraction.
  }
}

const YOUTUBE_RATE_LIMIT_COOLDOWN_MS = 60_000;

function rateLimitedError(until: number): YoutubeSubtitleError {
  const retryAfterSeconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  return new YoutubeSubtitleError(
    429,
    "YOUTUBE_RATE_LIMITED",
    "YouTube rate limit reached. Please try again later.",
    retryAfterSeconds,
  );
}

function cancelled(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(499, "EXTRACTION_CANCELLED", "Subtitle extraction was cancelled.");
}

function invalidLanguage(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(400, "INVALID_LANGUAGE", "Invalid subtitle language.");
}

function noSubtitles(language: SubtitleLanguage): YoutubeSubtitleError {
  return language === "ja"
    ? new YoutubeSubtitleError(404, "NO_JAPANESE_SUBTITLES", "No Japanese subtitles are available for this video.")
    : new YoutubeSubtitleError(404, "NO_ENGLISH_SUBTITLES", "No English subtitles are available for this video.");
}

function temporaryFileFailed(): YoutubeSubtitleError {
  return new YoutubeSubtitleError(500, "TEMP_FILE_ERROR", "Subtitle temporary file handling failed.");
}

function asYoutubeSubtitleError(error: unknown): YoutubeSubtitleError {
  return error instanceof YoutubeSubtitleError ? error : extractionFailed();
}

function isFatalExtractionError(error: unknown): boolean {
  if (!(error instanceof YoutubeSubtitleError)) return false;
  return [
    "YTDLP_NOT_CONFIGURED",
    "YTDLP_INVALID_CONFIG",
    "YTDLP_NOT_FOUND",
    "YTDLP_TIMEOUT",
    "EXTRACTION_CANCELLED",
  ].includes(error.code);
}

function normalizeLanguageTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, "-");
}

function languageMatches(tag: string, language: SubtitleLanguage): boolean {
  const normalized = normalizeLanguageTag(tag);
  if (!LANGUAGE_TAG_PATTERN.test(normalized) && normalized !== "japanese" && normalized !== "english") {
    return false;
  }
  if (normalized === language || normalized.startsWith(`${language}-`)) return true;
  return language === "ja" ? normalized === "japanese" : normalized === "english";
}

interface LanguageRequest {
  language: SubtitleLanguage;
  tags: string[];
}

interface LanguageSelection {
  requests: LanguageRequest[];
  legacy: boolean;
}

function normalizeLanguageSelection(input: ExtractSubtitlesInput): LanguageSelection {
  const hasLanguage = input?.language !== undefined;
  const hasLanguages = input?.languages !== undefined;
  if (hasLanguage && hasLanguages) throw invalidLanguage();

  const legacy = !hasLanguage && !hasLanguages;
  const rawValues: unknown[] = legacy
    ? ["ja"]
    : hasLanguages
      ? Array.isArray(input.languages)
        ? input.languages
        : [input.languages]
      : [input.language];
  const values = rawValues.flatMap((value) =>
    typeof value === "string" ? value.split(",") : [value],
  );
  if (values.length === 0 || values.length > 8) throw invalidLanguage();

  const byLanguage = new Map<SubtitleLanguage, string[]>();
  let includeBoth = false;
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) throw invalidLanguage();
    const normalized = value.trim().toLowerCase();
    if (normalized === "both") {
      includeBoth = true;
      continue;
    }
    const alias = normalized === "japanese" ? "ja" : normalized === "english" ? "en" : normalized;
    if (!LANGUAGE_TAG_PATTERN.test(alias)) throw invalidLanguage();
    const language = alias.slice(0, 2) as SubtitleLanguage;
    const tag = normalizeLanguageTag(alias);
    const tags = byLanguage.get(language) ?? [];
    if (!tags.includes(tag)) tags.push(tag);
    byLanguage.set(language, tags);
  }

  if (includeBoth) {
    for (const language of ["ja", "en"] as const) {
      const tags = byLanguage.get(language) ?? [];
      if (!tags.includes(language)) tags.push(language);
      byLanguage.set(language, tags);
    }
  }
  if (byLanguage.size === 0) throw invalidLanguage();

  const requests = (["ja", "en"] as const)
    .filter((language) => byLanguage.has(language))
    .map((language) => {
      const tags = byLanguage.get(language) ?? [];
      if (tags.length > 4) throw invalidLanguage();
      return { language, tags };
    });
  return { requests, legacy };
}

function isAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}

function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function parseIntegerOption(
  value: number | string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp configuration is invalid.");
  }
  return parsed;
}

function childEnvironment(): NodeJS.ProcessEnv {
  const allowedKeys = [
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "SystemDrive",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "LANG",
    "LC_ALL",
  ];
  const environment: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function terminateProcessTree(child: ChildProcess): void {
  if (!child.pid) {
    try {
      child.kill();
    } catch {
      // The process may already have exited.
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => {
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
    }
    return;
  }

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already have exited.
    }
  }
}

export interface ChildProcessOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  spawnProcess?: typeof spawn;
  terminateProcess?: (child: ChildProcess) => void;
}

export async function runChildProcess(
  executablePath: string,
  args: string[],
  options: ChildProcessOptions,
): Promise<ProcessResult> {
  if (options.signal?.aborted) throw cancelled();

  const spawnProcess = options.spawnProcess ?? spawn;
  const terminateProcess = options.terminateProcess ?? terminateProcessTree;

  return new Promise<ProcessResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(executablePath, args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: childEnvironment(),
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      reject(
        code === "ENOENT"
          ? new YoutubeSubtitleError(503, "YTDLP_NOT_FOUND", "yt-dlp executable was not found.")
          : extractionFailed(),
      );
      return;
    }

    let stderr = "";
    let settled = false;
    let timeout: NodeJS.Timeout | null = null;

    const finish = (error?: YoutubeSubtitleError, result?: ProcessResult) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result ?? { code: null, stderr });
    };

    const terminate = () => {
      try {
        terminateProcess(child);
      } catch {
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
      }
    };

    const abort = () => {
      terminate();
      finish(cancelled());
    };

    if (options.signal) {
      options.signal.addEventListener("abort", abort, { once: true });
    }

    timeout = setTimeout(() => {
      terminate();
      finish(
        new YoutubeSubtitleError(504, "YTDLP_TIMEOUT", "Subtitle extraction timed out."),
      );
    }, options.timeoutMs);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(
        error.code === "ENOENT"
          ? new YoutubeSubtitleError(503, "YTDLP_NOT_FOUND", "yt-dlp executable was not found.")
          : extractionFailed(),
      );
    });

    child.once("close", (code) => {
      finish(undefined, { code, stderr });
    });
  });
}

export function canonicalizeYouTubeUrl(rawUrl: unknown): CanonicalYouTubeUrl {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0 || rawUrl.length > 2_048) {
    throw invalidUrl();
  }

  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsed = new URL(withProtocol);
  } catch {
    throw invalidUrl();
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    throw invalidUrl();
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  let videoId: string | null = null;

  if (host === "youtube.com" || host === "m.youtube.com") {
    if (parsed.pathname === "/watch" || parsed.pathname === "/watch/") {
      const ids = parsed.searchParams.getAll("v");
      if (ids.length === 1) videoId = ids[0];
    } else {
      const match = parsed.pathname.match(/^\/(?:shorts|embed)\/([a-zA-Z0-9_-]+)\/?$/);
      videoId = match?.[1] ?? null;
    }
  } else if (host === "youtu.be") {
    const match = parsed.pathname.match(/^\/([a-zA-Z0-9_-]+)\/?$/);
    videoId = match?.[1] ?? null;
  } else {
    throw invalidUrl();
  }

  if (!videoId || !VIDEO_ID_PATTERN.test(videoId)) throw invalidUrl();

  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

export interface YtDlpLanguageOptions {
  tag?: string;
  variant?: boolean;
  cookiesFile?: string;
}

const VARIANT_LANGUAGE_PATTERNS: Record<SubtitleLanguage, string> = {
  ja: "ja(?:[-_].+|panese)",
  en: "en(?:[-_].+|glish)",
};

export function buildYtDlpArguments(
  canonicalUrl: string,
  outputPrefix: string,
  source: SubtitleSource,
  language: SubtitleLanguage = "ja",
  options: YtDlpLanguageOptions = {},
): string[] {
  const variantPattern = VARIANT_LANGUAGE_PATTERNS[language];
  const subLanguage = options.variant ? variantPattern : options.tag ?? language;
  if (
    subLanguage !== VARIANT_LANGUAGE_PATTERNS.ja &&
    subLanguage !== VARIANT_LANGUAGE_PATTERNS.en &&
    !LANGUAGE_TAG_PATTERN.test(subLanguage)
  ) {
    throw invalidLanguage();
  }

  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cache-dir",
    "--no-remote-components",
    "--no-js-runtimes",
    "--js-runtimes",
    "node",
    ...(options.cookiesFile ? ["--cookies", options.cookiesFile] : []),
    "--skip-download",
    "--no-playlist",
    source === "manual" ? "--write-subs" : "--write-auto-subs",
    "--sub-langs",
    subLanguage,
    "--sub-format",
    "vtt",
    "--output",
    outputPrefix,
    canonicalUrl,
  ];
}

export function parseVttTimestamp(raw: string): number | null {
  const match = VTT_TIMESTAMP_PATTERN.exec(raw.trim());
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number(match[4]);
  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

export interface VttValidationResult {
  cueCount: number;
  durationSeconds: number;
}

export interface VttValidationOptions {
  maxDurationSeconds?: number;
  language?: SubtitleLanguage;
  languageTag?: string;
  requireLanguageTag?: boolean;
}

export function validateVttContent(
  content: string,
  options: VttValidationOptions = {},
): VttValidationResult {
  if (!content || content.includes("\uFFFD")) throw invalidVtt();

  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!/^WEBVTT(?:\s|$)/.test(normalized)) throw invalidVtt();

  const language = options.language ?? "ja";
  const headerTag = getVttLanguageHeader(normalized);
  const metadataTag = headerTag ?? options.languageTag ?? null;
  if (options.requireLanguageTag && !metadataTag) throw invalidVtt();
  if (metadataTag && !languageMatches(metadataTag, language)) throw invalidVtt();

  const maxDurationSeconds =
    options.maxDurationSeconds ?? YOUTUBE_SUBTITLE_MAX_DURATION_SECONDS;
  const blocks = normalized.split(/\n{2,}/);
  let cueCount = 0;
  let maxEnd = 0;
  let previousStart: number | null = null;
  let hasLanguageText = false;
  const textPattern = language === "ja" ? JAPANESE_PATTERN : ENGLISH_PATTERN;

  for (const block of blocks) {
    const lines = block.split("\n").map((line) => line.trimEnd());
    const firstLine = lines[0]?.trim() ?? "";
    if (!firstLine || /^(?:WEBVTT|NOTE|STYLE|REGION)\b/.test(firstLine)) continue;

    const timingIndex = lines.findIndex((line) => line.includes("-->"));
    if (timingIndex < 0) throw invalidVtt();

    const timingParts = lines[timingIndex].split("-->");
    if (timingParts.length !== 2) throw invalidVtt();
    const start = parseVttTimestamp(timingParts[0]);
    const end = parseVttTimestamp(timingParts[1].trim().split(/\s+/)[0] ?? "");
    if (start === null || end === null || end <= start) throw invalidVtt();
    if (previousStart !== null && start < previousStart) throw invalidVtt();
    previousStart = start;

    const text = lines
      .slice(timingIndex + 1)
      .join("\n")
      .replace(/<[^>]+>/g, "")
      .trim();
    if (!text) continue;
    if (textPattern.test(text)) hasLanguageText = true;

    cueCount += 1;
    maxEnd = Math.max(maxEnd, end);
  }

  if (cueCount === 0 || maxEnd > maxDurationSeconds) {
    if (maxEnd > maxDurationSeconds) {
      throw new YoutubeSubtitleError(
        413,
        "SUBTITLE_DURATION_EXCEEDED",
        "The extracted subtitle duration exceeds the allowed limit.",
      );
    }
    throw invalidVtt();
  }
  if (!hasLanguageText) throw invalidVtt();

  return {
    cueCount,
    durationSeconds: Number(maxEnd.toFixed(3)),
  };
}

function getVttLanguageHeader(content: string): string | null {
  const header = content.split(/\n{2,}/, 1)[0] ?? "";
  return header.match(/^Language:\s*([^\s]+)\s*$/im)?.[1] ?? null;
}

function languageTagFromFilename(filePath: string, outputPrefix: string): string | null {
  const fileName = path.basename(filePath).toLowerCase();
  const prefix = `${path.basename(outputPrefix).toLowerCase()}.`;
  if (!fileName.endsWith(".vtt") || !fileName.startsWith(prefix)) return null;
  const tag = fileName.slice(prefix.length, -".vtt".length);
  return tag || null;
}

interface SelectedVttFile {
  filePath: string;
  languageTag: string | null;
}

async function selectVttFile(
  directory: string,
  outputPrefix: string,
  language: SubtitleLanguage,
  preferredTag?: string,
): Promise<SelectedVttFile | null> {
  let files: string[];
  try {
    files = await findVttFiles(directory);
  } catch (error) {
    if (error instanceof YoutubeSubtitleError) throw error;
    throw temporaryFileFailed();
  }
  if (files.length === 0) return null;

  const candidates = files
    .map((filePath) => ({ filePath, languageTag: languageTagFromFilename(filePath, outputPrefix) }))
    .filter((candidate): candidate is SelectedVttFile & { languageTag: string } =>
      Boolean(candidate.languageTag && languageMatches(candidate.languageTag, language)),
    );
  if (candidates.length > 0) {
    const preferred = preferredTag ? normalizeLanguageTag(preferredTag) : null;
    const rank = (tag: string): number => {
      const normalized = normalizeLanguageTag(tag);
      if (preferred && normalized === preferred) return 0;
      return normalized === language ? 1 : 2;
    };
    candidates.sort((left, right) =>
      rank(left.languageTag) - rank(right.languageTag) || left.languageTag.localeCompare(right.languageTag),
    );
    return candidates[0];
  }

  if (files.length === 1) {
    return { filePath: files[0], languageTag: languageTagFromFilename(files[0], outputPrefix) };
  }
  throw new YoutubeSubtitleError(502, "AMBIGUOUS_SUBTITLES", "Multiple subtitle files were returned for the requested language.");
}

async function findVttFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".vtt")) continue;
    const filePath = path.resolve(directory, entry.name);
    const relative = path.relative(directory, filePath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw invalidVtt();
    files.push(filePath);
  }
  return files.sort();
}

async function readValidVtt(
  filePath: string,
  maxFileBytes: number,
  maxDurationSeconds: number,
  language: SubtitleLanguage,
  languageTag: string | null,
  requireLanguageTag: boolean,
): Promise<VttValidationResult & { content: string; languageTag: string | null }> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw temporaryFileFailed();
  }
  if (!stat.isFile() || stat.size === 0) throw invalidVtt();
  if (stat.size > maxFileBytes) {
    throw new YoutubeSubtitleError(
      413,
      "SUBTITLE_TOO_LARGE",
      "The extracted subtitle file is too large.",
    );
  }

  let buffer: Buffer;
  try {
    buffer = await fs.readFile(filePath);
  } catch {
    throw temporaryFileFailed();
  }
  if (buffer.length === 0 || buffer.length > maxFileBytes) throw invalidVtt();

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw invalidVtt();
  }
  if (decoded.includes("\uFFFD")) throw invalidVtt();

  const content = decoded.replace(/^\uFEFF/, "");
  const headerTag = getVttLanguageHeader(content);
  if (languageTag && !languageMatches(languageTag, language)) throw invalidVtt();
  if (headerTag && !languageMatches(headerTag, language)) throw invalidVtt();
  const metadataTag = headerTag ?? languageTag;
  if (requireLanguageTag && !metadataTag) throw invalidVtt();

  const validation = validateVttContent(content, {
    maxDurationSeconds,
    language,
    languageTag: metadataTag ?? undefined,
    requireLanguageTag,
  });
  return { ...validation, content, languageTag: metadataTag };
}

interface LanguageExtractionOutcome {
  track: SubtitleTrackResult | null;
  error: YoutubeSubtitleError | null;
}

interface SubtitleAttemptResult {
  track: SubtitleTrackResult | null;
  processFailed: boolean;
  error?: YoutubeSubtitleError;
}

async function extractLanguageTrack(
  options: ResolvedServiceOptions,
  canonical: CanonicalYouTubeUrl,
  request: LanguageRequest,
  captionType: SubtitleSourcePreference,
  legacy: boolean,
  jobDirectory: string,
  signal?: AbortSignal,
): Promise<LanguageExtractionOutcome> {
  const sources: SubtitleSource[] =
    captionType === "any" ? ["manual", "automatic"] : [captionType];
  let firstError: YoutubeSubtitleError | null = null;
  let attemptIndex = 0;
  const jobId = path.basename(jobDirectory);
  const nodeOnPath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .includes(path.dirname(process.execPath));

  const recordError = (error: unknown): void => {
    if (!firstError) firstError = asYoutubeSubtitleError(error);
  };

  const runAttempt = async (
    source: SubtitleSource,
    languageOptions: YtDlpLanguageOptions,
    preferredTag?: string,
  ): Promise<SubtitleAttemptResult> => {
    if (signal?.aborted) throw cancelled();
    if (options.rateLimitState.until > Date.now()) {
      const error = rateLimitedError(options.rateLimitState.until);
      recordError(error);
      return { track: null, processFailed: true, error };
    }
    const attemptDirectory = path.join(
      jobDirectory,
      request.language,
      source,
      String(attemptIndex++),
    );
    await fs.mkdir(attemptDirectory, { recursive: true, mode: 0o700 });
    const outputPrefix = path.join(attemptDirectory, "captions");

    const attemptStartedAt = Date.now();
    let processResult: ProcessResult;
    try {
      processResult = await options.runProcess({
        executablePath: options.executablePath,
        args: buildYtDlpArguments(
          canonical.canonicalUrl,
          outputPrefix,
          source,
          request.language,
          { ...languageOptions, cookiesFile: options.cookiesFile ?? undefined },
        ),
        timeoutMs: options.timeoutMs,
        signal,
      });
    } catch (error) {
      if (isFatalExtractionError(error)) throw error;
      const subtitleError = asYoutubeSubtitleError(error);
      recordError(subtitleError);
      return { track: null, processFailed: true, error: subtitleError };
    }

    if (processResult.code !== 0) {
      const error = classifyYtDlpFailure(processResult.stderr);
      if (error.code === "YOUTUBE_RATE_LIMITED") {
        options.rateLimitState.until = Date.now() + YOUTUBE_RATE_LIMIT_COOLDOWN_MS;
      }
      logYtDlpDiagnostic({
        jobId,
        language: request.language,
        exitCode: processResult.code,
        durationMs: Date.now() - attemptStartedAt,
        errorCategory: error.code,
        stderr: sanitizeYtDlpStderr(processResult.stderr, options.cookiesFile),
        cookiesConfigured: Boolean(options.cookiesFile),
        nodeOnPath,
      });
      recordError(error);
      return { track: null, processFailed: true, error };
    }

    try {
      const selected = await selectVttFile(
        attemptDirectory,
        outputPrefix,
        request.language,
        preferredTag,
      );
      if (!selected) return { track: null, processFailed: false };
      const validated = await readValidVtt(
        selected.filePath,
        options.maxFileBytes,
        options.maxDurationSeconds,
        request.language,
        selected.languageTag,
        !legacy,
      );
      return {
        track: {
          language: request.language,
          languageTag: validated.languageTag ?? selected.languageTag ?? request.language,
          content: validated.content,
          format: "vtt",
          status: "completed",
          source,
          cueCount: validated.cueCount,
          durationSeconds: validated.durationSeconds,
        },
        processFailed: false,
      };
    } catch (error) {
      if (isFatalExtractionError(error)) throw error;
      recordError(error);
      return { track: null, processFailed: false };
    }
  };

  for (const source of sources) {
    let processFailed = false;
    for (const tag of request.tags) {
      const attempt = await runAttempt(source, { tag }, tag);
      if (attempt.track) return { track: attempt.track, error: null };
      if (attempt.processFailed) processFailed = true;
      if (attempt.error?.code === "YOUTUBE_FORBIDDEN" || attempt.error?.code === "YOUTUBE_RATE_LIMITED") {
        return { track: null, error: attempt.error };
      }
    }
    if (processFailed) continue;

    const variantAttempt = await runAttempt(source, { variant: true });
    if (variantAttempt.track) return { track: variantAttempt.track, error: null };
    if (variantAttempt.error?.code === "YOUTUBE_FORBIDDEN" || variantAttempt.error?.code === "YOUTUBE_RATE_LIMITED") {
      return { track: null, error: variantAttempt.error };
    }
  }

  return { track: null, error: firstError ?? noSubtitles(request.language) };
}

export class YoutubeSubtitleService {
  private activeExtractions = 0;
  private readonly rateLimitState = { until: 0 };
  private readonly options: YoutubeSubtitleServiceOptions;

  constructor(options: YoutubeSubtitleServiceOptions = {}) {
    this.options = options;
  }

  private resolveOptions(): ResolvedServiceOptions {
    const executablePath = this.options.executablePath?.trim() ?? "";
    if (!executablePath) {
      throw new YoutubeSubtitleError(503, "YTDLP_NOT_CONFIGURED", "yt-dlp is not configured.");
    }
    if (!isAbsolutePath(executablePath)) {
      throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp configuration is invalid.");
    }

    const timeoutMs = parseIntegerOption(
      this.options.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      1_000,
      MAX_TIMEOUT_MS,
    );
    const maxConcurrent = parseIntegerOption(this.options.maxConcurrent, 1, 1, 4);
    const configuredTempDir = this.options.tempDir?.trim();
    if (configuredTempDir && !isAbsolutePath(configuredTempDir)) {
      throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp configuration is invalid.");
    }
    const tempDir = configuredTempDir
      ? path.resolve(configuredTempDir)
      : path.join(os.tmpdir(), "nihongo_studio_youtube_subtitles");
    const forbiddenTempDirs = (this.options.forbiddenTempDirs ?? []).map((directory) =>
      path.resolve(directory),
    );
    if (forbiddenTempDirs.some((directory) => isPathInside(tempDir, directory))) {
      throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp configuration is invalid.");
    }

    const configuredCookiesFile = (
      this.options.cookiesFile ??
      process.env.YOUTUBE_COOKIES_FILE ??
      ""
    ).trim();
    let cookiesFile: string | null = null;
    if (configuredCookiesFile) {
      if (!isAbsolutePath(configuredCookiesFile)) {
        throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp cookie file configuration is invalid.");
      }
      try {
        if (!statSync(configuredCookiesFile).isFile()) throw new Error("not a file");
        accessSync(configuredCookiesFile, fsConstants.R_OK);
        cookiesFile = configuredCookiesFile;
      } catch {
        throw new YoutubeSubtitleError(503, "YTDLP_INVALID_CONFIG", "yt-dlp cookie file configuration is invalid.");
      }
    }

    return {
      executablePath,
      cookiesFile,
      rateLimitState: this.rateLimitState,
      timeoutMs,
      maxConcurrent,
      tempDir,
      maxFileBytes:
        this.options.maxFileBytes ?? YOUTUBE_SUBTITLE_MAX_BYTES,
      maxDurationSeconds:
        this.options.maxDurationSeconds ?? YOUTUBE_SUBTITLE_MAX_DURATION_SECONDS,
      runProcess:
        this.options.runProcess ??
        ((parameters) =>
          runChildProcess(parameters.executablePath, parameters.args, {
            timeoutMs: parameters.timeoutMs,
            signal: parameters.signal,
          })),
    };
  }

  private acquire(maxConcurrent: number): void {
    if (this.activeExtractions >= maxConcurrent) {
      throw new YoutubeSubtitleError(
        429,
        "EXTRACTION_BUSY",
        "Too many subtitle extractions are already running.",
        1,
      );
    }
    this.activeExtractions += 1;
  }

  private release(): void {
    this.activeExtractions = Math.max(0, this.activeExtractions - 1);
  }

  async extract(
    input: ExtractSubtitlesInput,
    signal?: AbortSignal,
  ): Promise<ExtractSubtitlesResult> {
    const options = this.resolveOptions();
    const canonical = canonicalizeYouTubeUrl(input?.url);
    const captionType = input?.captionType ?? "any";
    if (!["any", "manual", "automatic"].includes(captionType)) {
      throw new YoutubeSubtitleError(400, "INVALID_CAPTION_TYPE", "Invalid subtitle source.");
    }
    const selection = normalizeLanguageSelection(input);

    if (options.rateLimitState.until > Date.now()) {
      throw rateLimitedError(options.rateLimitState.until);
    }

    this.acquire(options.maxConcurrent);
    let jobDirectory: string | null = null;
    let tracks: SubtitleTrackResult[] = [];
    let failures: Array<{ language: SubtitleLanguage; error: YoutubeSubtitleError }> = [];
    let failure: YoutubeSubtitleError | null = null;

    try {
      if (signal?.aborted) throw cancelled();
      await fs.mkdir(options.tempDir, { recursive: true, mode: 0o700 });
      jobDirectory = await fs.mkdtemp(path.join(options.tempDir, "job-"));

      const outcomes: Array<{ request: LanguageRequest; outcome: LanguageExtractionOutcome }> = [];
      for (const request of selection.requests) {
        const outcome = await extractLanguageTrack(
          options,
          canonical,
          request,
          captionType,
          selection.legacy,
          jobDirectory,
          signal,
        );
        outcomes.push({ request, outcome });
        if (outcome.track) tracks.push(outcome.track);
        else {
          failures.push({
            language: request.language,
            error: outcome.error ?? noSubtitles(request.language),
          });
        }
      }

      if (signal?.aborted) throw cancelled();
      if (tracks.length === 0) {
        if (selection.requests.length === 1) {
          failure = outcomes[0]?.outcome.error ?? noSubtitles(selection.requests[0].language);
        } else {
          const details = {
            languages: selection.requests.map((request) => request.language),
            errors: failures.map(({ language, error }) => ({ language, code: error.code })),
          };
          const isMissing = (error: YoutubeSubtitleError): boolean =>
            error.code === "NO_JAPANESE_SUBTITLES" || error.code === "NO_ENGLISH_SUBTITLES";
          const operational =
            failures.find(({ error }) => error.code === "YOUTUBE_BOT_VERIFICATION") ??
            failures.find(({ error }) => !isMissing(error));
          if (operational) {
            // Operational failures must stay visible instead of being
            // collapsed into "no subtitles".
            failure = new YoutubeSubtitleError(
              operational.error.status,
              operational.error.code,
              operational.error.message,
              operational.error.retryAfterSeconds,
              details,
            );
          } else {
            failure = new YoutubeSubtitleError(
              404,
              "NO_USABLE_SUBTITLES",
              "No usable Japanese or English subtitles are available for this video.",
              undefined,
              details,
            );
          }
        }
      }
    } catch (error) {
      failure = error instanceof YoutubeSubtitleError ? error : temporaryFileFailed();
    }

    try {
      if (jobDirectory) await fs.rm(jobDirectory, { recursive: true, force: true });
    } catch {
      if (!failure) {
        failure = new YoutubeSubtitleError(
          500,
          "TEMP_CLEANUP_FAILED",
          "Subtitle temporary cleanup failed.",
        );
      }
    } finally {
      this.release();
    }

    if (failure) throw failure;
    if (tracks.length === 0) throw extractionFailed();

    const primary = tracks.find((track) => track.language === "ja") ?? tracks[0];
    const result: ExtractSubtitlesResult = {
      videoId: canonical.videoId,
      content: primary.content,
      language: primary.language,
      format: "vtt",
      status: "completed",
      source: primary.source,
      cueCount: primary.cueCount,
      durationSeconds: primary.durationSeconds,
    };
    if (!selection.legacy) {
      result.tracks = tracks;
      if (failures.length > 0) {
        result.missingLanguages = failures.map(({ language }) => language);
        result.errors = failures.map(({ language, error }) => ({
          language,
          code: error.code,
          message: error.message,
        }));
      }
    }
    return result;
  }
}
