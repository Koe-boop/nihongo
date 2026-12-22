const YOUTUBE_OEMBED_TIMEOUT_MS = 4_500;

export class YouTubeMetadataError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "YouTubeMetadataError";
    this.status = status;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): YouTubeMetadataError {
  return new YouTubeMetadataError(
    502,
    "YOUTUBE_METADATA_INVALID_RESPONSE",
    "YouTube metadata returned an invalid response.",
  );
}

function providerStatusError(status: number): YouTubeMetadataError {
  if (status === 404) {
    return new YouTubeMetadataError(
      404,
      "YOUTUBE_METADATA_NOT_FOUND",
      "YouTube video metadata was not found.",
    );
  }
  if (status === 429) {
    return new YouTubeMetadataError(
      429,
      "YOUTUBE_METADATA_RATE_LIMITED",
      "YouTube metadata rate limit reached. Please try again later.",
    );
  }
  if (status === 401 || status === 403) {
    return new YouTubeMetadataError(
      403,
      "YOUTUBE_METADATA_FORBIDDEN",
      "YouTube metadata access was denied.",
    );
  }
  if (status === 408) {
    return new YouTubeMetadataError(
      504,
      "YOUTUBE_METADATA_TIMEOUT",
      "YouTube metadata request timed out.",
    );
  }
  if (status >= 500) {
    return new YouTubeMetadataError(
      503,
      "YOUTUBE_METADATA_UNAVAILABLE",
      "YouTube metadata provider is temporarily unavailable.",
    );
  }
  return new YouTubeMetadataError(
    502,
    "YOUTUBE_METADATA_PROVIDER_ERROR",
    "YouTube metadata provider returned an error.",
  );
}

const YOUTUBE_OEMBED_RETRY_DELAY_MS = 500;
const YOUTUBE_OEMBED_MAX_ATTEMPTS = 2;

class OEmbedJsonParseError extends Error {}

async function fetchOEmbedJson(oembedUrl: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), YOUTUBE_OEMBED_TIMEOUT_MS);
  try {
    const resp = await fetch(oembedUrl, { signal: controller.signal });
    if (!resp.ok) throw providerStatusError(resp.status);
    try {
      return await resp.json();
    } catch {
      if (controller.signal.aborted) {
        throw new YouTubeMetadataError(
          504,
          "YOUTUBE_METADATA_TIMEOUT",
          "YouTube metadata request timed out.",
        );
      }
      throw new OEmbedJsonParseError();
    }
  } catch (error) {
    if (
      error instanceof OEmbedJsonParseError ||
      error instanceof YouTubeMetadataError
    ) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new YouTubeMetadataError(
        504,
        "YOUTUBE_METADATA_TIMEOUT",
        "YouTube metadata request timed out.",
      );
    }
    throw new YouTubeMetadataError(
      502,
      "YOUTUBE_METADATA_NETWORK_ERROR",
      "Could not reach YouTube metadata provider.",
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSafeYouTubeOEmbedTitle(
  canonicalUrl: string,
): Promise<string | null> {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
  let data: unknown = null;
  for (let attempt = 0; attempt < YOUTUBE_OEMBED_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, YOUTUBE_OEMBED_RETRY_DELAY_MS),
      );
    }
    try {
      data = await fetchOEmbedJson(oembedUrl);
      break;
    } catch (error) {
      if (error instanceof OEmbedJsonParseError) {
        if (attempt + 1 < YOUTUBE_OEMBED_MAX_ATTEMPTS) continue;
        throw invalidResponse();
      }
      throw error;
    }
  }
  if (!isRecord(data)) throw invalidResponse();
  if (
    data.title !== undefined &&
    data.title !== null &&
    typeof data.title !== "string"
  ) {
    throw invalidResponse();
  }
  return typeof data.title === "string" && data.title.trim()
    ? data.title.trim()
    : null;
}
