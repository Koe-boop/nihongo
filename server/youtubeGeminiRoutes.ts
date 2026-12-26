import express from "express";
import type { NextFunction, Request, Response } from "express";
import { getTrustedClientIp } from "./auth/rateLimiter.ts";
import {
  parseYouTubeVideoInput,
  YouTubeGeminiError,
  transcribeYouTubeVideoWithGemini,
} from "./youtubeGeminiService.ts";
import type {
  YouTubeGeminiDiagnostic,
  YouTubeGeminiRequestInput,
  YouTubeGeminiResult,
} from "./youtubeGeminiService.ts";

export const YOUTUBE_GEMINI_TRANSCRIBE_PATH =
  "/api/listening-studio/youtube/transcribe";

type TranscribeYouTube = (
  input: YouTubeGeminiRequestInput,
  options: { signal?: AbortSignal; requestId?: string; diagnostic?: (diagnostic: YouTubeGeminiDiagnostic) => void },
) => Promise<YouTubeGeminiResult>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parserErrorType(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("type" in error)) {
    return undefined;
  }
  return (error as { type?: unknown }).type;
}

// Guest endpoint: scope in-flight dedupe to the client IP so one guest's
// disconnect cannot cancel another guest's shared request.
function dedupeKey(req: Request, body: unknown): string | null {
  if (!isRecord(body)) return null;
  try {
    const { videoId } = parseYouTubeVideoInput(body.videoUrl, body.videoId);
    return `${getTrustedClientIp(req)}:${videoId}:${JSON.stringify(body)}`;
  } catch {
    return null;
  }
}

export function createYouTubeGeminiRouter(options: {
  transcribe?: TranscribeYouTube;
  jsonLimit?: string | number;
  diagnostic?: (diagnostic: YouTubeGeminiDiagnostic) => void;
}) {
  const router = express.Router();
  const transcribe = options.transcribe ?? transcribeYouTubeVideoWithGemini;
  const inFlight = new Map<string, Promise<YouTubeGeminiResult>>();

  router.post(
    YOUTUBE_GEMINI_TRANSCRIBE_PATH,
    express.json({ limit: options.jsonLimit ?? "64kb" }),
    async (req, res) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      const onResponseClose = () => {
        if (!res.writableEnded) abort();
      };
      req.once("aborted", abort);
      res.once("close", onResponseClose);

      try {
        const body = (req.body ?? {}) as YouTubeGeminiRequestInput;
        const key = dedupeKey(req, body);
        let requestPromise = key ? inFlight.get(key) : undefined;
        if (!requestPromise) {
          requestPromise = Promise.resolve().then(() =>
            transcribe(body, {
              signal: controller.signal,
              requestId: String((req as Request & { requestId?: string }).requestId || ''),
              diagnostic: options.diagnostic,
            }),
          );
          if (key) inFlight.set(key, requestPromise);
        }

        try {
          const result = await requestPromise;
          if (!res.writableEnded) res.json(result);
        } finally {
          if (key && inFlight.get(key) === requestPromise) {
            inFlight.delete(key);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof YouTubeGeminiError) {
          res.status(error.status).json({
            error: error.message,
            code: error.code,
            ...(error.classification ? { classification: error.classification } : {}),
            ...(error.stage ? { stage: error.stage } : {}),
          });
          return;
        }
        res.status(500).json({
          error: "Unable to process YouTube video.",
          code: "INTERNAL_ERROR",
        });
      } finally {
        req.off("aborted", abort);
        res.off("close", onResponseClose);
      }
    },
  );

  router.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      const type = parserErrorType(error);
      if (type === "entity.too.large") {
        res.status(413).json({
          error: "YouTube transcription request is too large.",
          code: "REQUEST_TOO_LARGE",
        });
        return;
      }
      if (
        error instanceof SyntaxError ||
        (typeof type === "string" && type.startsWith("entity."))
      ) {
        res.status(400).json({
          error: "Invalid JSON request body.",
          code: "INVALID_JSON",
        });
        return;
      }
      next(error);
    },
  );

  return router;
}
