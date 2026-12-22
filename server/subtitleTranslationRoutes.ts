import express from "express";
import type { NextFunction, Request, Response } from "express";
import { SubtitleTranslationError } from "./subtitleTranslationService.ts";
import type {
  SubtitleTranslationInput,
  SubtitleTranslationService,
} from "./subtitleTranslationService.ts";

export const SUBTITLE_TRANSLATION_PATH =
  "/api/listening-studio/subtitles/translate";

function parserErrorType(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("type" in error)) {
    return undefined;
  }
  return (error as { type?: unknown }).type;
}

export function createSubtitleTranslationRouter(options: {
  service: Pick<SubtitleTranslationService, "translate">;
  jsonLimit?: string | number;
}) {
  const router = express.Router();

  router.post(
    SUBTITLE_TRANSLATION_PATH,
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
        const result = await options.service.translate(
          req.body as SubtitleTranslationInput,
          controller.signal,
        );
        if (!res.writableEnded) res.json(result);
      } catch (error) {
        if (controller.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (error instanceof SubtitleTranslationError) {
          if (error.retryAfterSeconds) {
            res.setHeader("Retry-After", String(error.retryAfterSeconds));
          }
          res.status(error.status).json({
            error: error.message,
            code: error.code,
          });
          return;
        }
        res.status(500).json({
          error: "Unable to translate subtitles.",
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
          error: "Subtitle translation request is too large.",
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
