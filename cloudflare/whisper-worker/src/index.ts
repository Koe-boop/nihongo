interface Env {
  AI: Ai;
  ALLOWED_ORIGIN: string;
  TRANSCRIPTION_API_SECRET: string;
}

const MODEL = "@cf/openai/whisper";
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MIME_EXTENSIONS: Record<string, string[]> = {
  "audio/mpeg": ["mp3"],
  "audio/mp3": ["mp3"],
  "audio/mp4": ["m4a", "mp4"],
  "audio/x-m4a": ["m4a"],
  "audio/wav": ["wav"],
  "audio/x-wav": ["wav"],
  "audio/ogg": ["ogg", "oga"],
  "audio/flac": ["flac"],
  "audio/webm": ["webm"],
};

function json(body: unknown, status: number, origin: string | null): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (origin) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function providerError(error: unknown): { status: number; code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.match(/(?:code|error)["'=: ]+([0-9]{4})/i)?.[1];
  if (code === "3036" || /daily free allocation|account limited|quota.*exceed/i.test(message)) {
    return { status: 429, code: "AI_DAILY_QUOTA_EXHAUSTED", message: "The Workers AI free daily allocation is exhausted. Try again after the daily reset." };
  }
  if (code === "3040" || /out of capacity|temporarily exceeded/i.test(message)) {
    return { status: 503, code: "AI_CAPACITY_UNAVAILABLE", message: "Workers AI is temporarily at capacity. Please retry later." };
  }
  if (code === "3006" || /request too large/i.test(message)) {
    return { status: 413, code: "AUDIO_TOO_LARGE", message: "Audio exceeds the Workers AI request limit." };
  }
  return { status: 502, code: "TRANSCRIPTION_FAILED", message: "Workers AI could not transcribe this audio." };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestOrigin = request.headers.get("origin");
    const allowedOrigin = env.ALLOWED_ORIGIN;
    if (!allowedOrigin || (requestOrigin && requestOrigin !== allowedOrigin)) {
      return json({ error: { code: "ORIGIN_NOT_ALLOWED", message: "This origin is not allowed." } }, 403, null);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": allowedOrigin,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
        vary: "Origin",
      } });
    }
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/transcribe") {
      return json({ error: { code: "NOT_FOUND", message: "Endpoint not found." } }, 404, allowedOrigin);
    }
    if (!env.TRANSCRIPTION_API_SECRET || request.headers.get("authorization") !== `Bearer ${env.TRANSCRIPTION_API_SECRET}`) {
      return json({ error: { code: "UNAUTHORIZED", message: "A valid transcription service credential is required." } }, 401, allowedOrigin);
    }

    const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/octet-stream") {
      return json({ error: { code: "UNSUPPORTED_FORMAT", message: "Send one supported audio file as application/octet-stream, with X-File-Name and X-Mime-Type headers." } }, 415, allowedOrigin);
    }

    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_AUDIO_BYTES) {
      return json({ error: { code: "AUDIO_TOO_LARGE", message: "Audio exceeds the 25 MB upload limit." } }, 413, allowedOrigin);
    }
    const mime = request.headers.get("x-mime-type")?.split(";", 1)[0].trim().toLowerCase() || "";
    const fileName = decodeURIComponent(request.headers.get("x-file-name") || "");
    const extension = fileName.split(".").pop()?.toLowerCase() || "";
    if (!MIME_EXTENSIONS[mime]?.includes(extension)) {
      return json({ error: { code: "UNSUPPORTED_FORMAT", message: "Supported audio formats are MP3, M4A, WAV, OGG, FLAC, and WEBM." } }, 415, allowedOrigin);
    }

    try {
      if (!request.body) {
        return json({ error: { code: "EMPTY_AUDIO", message: "No audio payload received." } }, 400, allowedOrigin);
      }
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_AUDIO_BYTES) {
          await reader.cancel();
          return json({ error: { code: "AUDIO_TOO_LARGE", message: "Audio exceeds the 25 MB upload limit." } }, 413, allowedOrigin);
        }
        chunks.push(value);
      }
      if (!totalBytes) return json({ error: { code: "EMPTY_AUDIO", message: "No audio payload received." } }, 400, allowedOrigin);
      const audio = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.byteLength; }

      const result = await env.AI.run(MODEL, { audio: Array.from(audio) });
      if (!result || typeof result.text !== "string") throw new Error("Unexpected Whisper response structure");

      return json({
        model: MODEL,
        text: result.text,
        vtt: result.vtt ?? null,
        words: result.words ?? [],
      }, 200, allowedOrigin);
    } catch (error) {
      const failure = providerError(error);
      return json({ error: { code: failure.code, message: failure.message } }, failure.status, allowedOrigin);
    }
  },
};
