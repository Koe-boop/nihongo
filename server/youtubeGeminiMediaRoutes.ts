import express from "express";
import type { NextFunction, Request, Response } from "express";
import { getTrustedClientIp } from "./auth/rateLimiter.ts";
import {
  YouTubeGeminiError,
  transcribeYouTubeMediaWithGemini,
} from "./youtubeGeminiService.ts";
import type {
  YouTubeGeminiMediaInput,
  YouTubeGeminiMediaOptions,
  YouTubeGeminiResult,
} from "./youtubeGeminiService.ts";

export const YOUTUBE_GEMINI_MEDIA_TRANSCRIBE_PATH =
  "/api/listening-studio/youtube/transcribe-media";

type TranscribeMedia = (
  input: YouTubeGeminiMediaInput,
  options: YouTubeGeminiMediaOptions,
) => Promise<YouTubeGeminiResult>;

function parserErrorType(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("type" in error)) {
    return undefined;
  }
  return (error as { type?: unknown }).type;
}

// Header values that may contain non-ASCII text (file names, titles) are
// URI-encoded by the client, matching the existing /api/transcribe convention.
function decodeHeader(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Guest-accessible media upload fallback for YouTube videos without captions.
// The client uploads the media bytes themselves; a YouTube URL is only carried
// as identifying metadata and is never used as a Gemini fileUri.
export function createYouTubeGeminiMediaRouter(options: {
  transcribe?: TranscribeMedia;
  rawLimit?: string | number;
  tempDir?: string;
}) {
  const router = express.Router();
  const transcribe = options.transcribe ?? transcribeYouTubeMediaWithGemini;
  const inFlight = new Map<string, Promise<YouTubeGeminiResult>>();

  router.post(
    YOUTUBE_GEMINI_MEDIA_TRANSCRIBE_PATH,
    express.raw({ type: "*/*", limit: options.rawLimit ?? "55mb" }),
    async (req, res) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      const onResponseClose = () => {
        if (!res.writableEnded) abort();
      };
      req.once("aborted", abort);
      res.once("close", onResponseClose);

      try {
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          throw new YouTubeGeminiError(
            400,
            "EMPTY_MEDIA",
            "No media data was provided.",
          );
        }

        const fileName = decodeHeader(req.headers["x-file-name"]) || "media.bin";
        const input: YouTubeGeminiMediaInput = {
          videoUrl: decodeHeader(req.headers["x-video-url"]) || undefined,
          videoId: decodeHeader(req.headers["x-video-id"]) || undefined,
          metadata: (() => {
            const title = decodeHeader(req.headers["x-video-title"]);
            return title ? { title } : undefined;
          })(),
        };

        // Dedupe identical concurrent uploads from the same client IP.
        const key = `${getTrustedClientIp(req)}:${input.videoId ?? ""}:${fileName}:${body.length}`;
        let requestPromise = inFlight.get(key);
        if (!requestPromise) {
          requestPromise = Promise.resolve().then(() =>
            transcribe(input, {
              media: {
                data: new Uint8Array(body),
                mimeType: String(req.headers["x-mime-type"] || ""),
                fileName,
              },
              tempDir: options.tempDir,
              signal: controller.signal,
            }),
          );
          inFlight.set(key, requestPromise);
        }

        try {
          const result = await requestPromise;
          if (!res.writableEnded) res.json(result);
        } finally {
          if (inFlight.get(key) === requestPromise) {
            inFlight.delete(key);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof YouTubeGeminiError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(500).json({
          error: "Unable to process the uploaded media.",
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
          error: "The uploaded media exceeds the request size limit.",
          code: "REQUEST_TOO_LARGE",
        });
        return;
      }
      next(error);
    },
  );

  return router;
}
