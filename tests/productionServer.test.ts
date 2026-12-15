import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSafePublicError,
  formatRequestLogLine,
  isOriginAllowed,
  loadProductionConfig,
  normalizeOrigin,
  sanitizeUrlForLogging,
} from "../server/productionConfig.ts";
import {
  cleanupExpiredTempStorage,
  getTempStorageHealth,
} from "../server/videoPipeline.ts";
import {
  getApiUrl,
  getWebSocketUrl,
  normalizeApiBaseUrl,
} from "../src/utils/apiConfig.ts";

test("loadProductionConfig parses defaults, ignores placeholders, and validates bounds", () => {
  const cfg = loadProductionConfig({
    NODE_ENV: "production",
    PORT: "8080",
    APP_URL: "https://nihongo.example.com/path/ignored",
    ALLOWED_ORIGINS:
      "https://cdn.example.com, MY_APP_URL, invalid-url, http://localhost:5173/",
    MEDIA_TEMP_TTL_HOURS: "12",
  });

  assert.equal(cfg.nodeEnv, "production");
  assert.equal(cfg.isProduction, true);
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.appUrl, "https://nihongo.example.com");
  assert.deepEqual(cfg.allowedOrigins, [
    "https://cdn.example.com",
    "http://localhost:5173",
  ]);
  assert.equal(cfg.mediaTempTtlHours, 12);
  assert.equal(cfg.storageMode, "ephemeral-temp");

  const fallbackCfg = loadProductionConfig({
    PORT: "99999",
    APP_URL: "MY_APP_URL",
    MEDIA_TEMP_TTL_HOURS: "-5",
  });
  assert.equal(fallbackCfg.nodeEnv, "development");
  assert.equal(fallbackCfg.isProduction, false);
  assert.equal(fallbackCfg.port, 3000);
  assert.equal(fallbackCfg.appUrl, null);
  assert.equal(fallbackCfg.mediaTempTtlHours, 24);
  assert.equal(normalizeOrigin("null"), null);
});

test("isOriginAllowed enforces strict allowlist in production while allowing same-host and dev localhost", () => {
  const prodConfig = {
    isProduction: true,
    appUrl: "https://studio.example.com",
    allowedOrigins: ["https://preview.example.com"],
  };

  assert.equal(
    isOriginAllowed(undefined, "studio.example.com", prodConfig),
    true,
  );
  assert.equal(
    isOriginAllowed(
      "https://studio.example.com",
      "api.example.com",
      prodConfig,
    ),
    true,
  );
  assert.equal(
    isOriginAllowed(
      "https://preview.example.com",
      "api.example.com",
      prodConfig,
    ),
    true,
  );
  assert.equal(
    isOriginAllowed(
      "https://api.example.com",
      "api.example.com",
      prodConfig,
      "https:",
    ),
    true,
  );
  assert.equal(
    isOriginAllowed(
      "http://api.example.com",
      "api.example.com",
      prodConfig,
      "https:",
    ),
    false,
  );
  assert.equal(
    isOriginAllowed("https://api.example.com", "api.example.com", prodConfig),
    false,
  );

  assert.equal(
    isOriginAllowed(
      "https://evil.example.net",
      "studio.example.com",
      prodConfig,
    ),
    false,
  );
  assert.equal(
    isOriginAllowed("http://localhost:5173", "studio.example.com", prodConfig),
    false,
  );
  assert.equal(
    isOriginAllowed("null", "studio.example.com", prodConfig),
    false,
  );

  const devConfig = {
    isProduction: false,
    appUrl: null,
    allowedOrigins: [],
  };
  assert.equal(
    isOriginAllowed("http://localhost:5173", "localhost:3000", devConfig),
    true,
  );
  assert.equal(
    isOriginAllowed("https://evil.example.net", "localhost:3000", devConfig),
    false,
  );
});

test("buildSafePublicError scrubs internal filesystem paths and stack traces in production", () => {
  const enoent = new Error(
    "ENOENT: no such file or directory, open '/tmp/nihongo_studio_media/m_123.mp4'",
  );
  assert.equal(
    buildSafePublicError(enoent, "Media file unavailable.", true),
    "Media file unavailable.",
  );
  assert.match(
    buildSafePublicError(enoent, "Media file unavailable.", false),
    /ENOENT/,
  );

  const userFriendly = new Error("Uploaded file is empty.");
  assert.equal(
    buildSafePublicError(userFriendly, "Upload failed.", true),
    "Uploaded file is empty.",
  );
});

test("sanitizeUrlForLogging and formatRequestLogLine redact sensitive query parameters", () => {
  const sanitized = sanitizeUrlForLogging(
    "/api/health?token=secret123&key=AIzaFake&foo=bar",
  );
  assert.equal(
    sanitized,
    "/api/health?token=%5BREDACTED%5D&key=%5BREDACTED%5D&foo=bar",
  );

  const logLine = formatRequestLogLine({
    method: "GET",
    url: "/api/youtube/metadata?url=https://youtu.be/abc&api_key=xyz",
    statusCode: 200,
    durationMs: 14.23,
    requestId: "req123",
  });
  assert.ok(!logLine.includes("xyz"));
  assert.ok(logLine.includes("[http] GET"));
  assert.ok(logLine.includes("req=req123"));

  const mediaKey = `m_${"a".repeat(32)}`;
  const safeMediaPath = sanitizeUrlForLogging(
    `/api/media/${mediaKey}?track=audio`,
  );
  assert.equal(safeMediaPath, "/api/media/[REDACTED_MEDIA_KEY]?track=audio");
  const mediaLogLine = formatRequestLogLine({
    method: "GET",
    url: `/api/media/${mediaKey}?track=audio`,
    statusCode: 206,
    durationMs: 8,
  });
  assert.ok(!mediaLogLine.includes(mediaKey));
  assert.ok(mediaLogLine.includes("[REDACTED_MEDIA_KEY]"));
});

test("apiConfig resolves same-origin relative URLs by default and external base URLs when configured", () => {
  assert.equal(
    normalizeApiBaseUrl("https://api.nihongo.jp///"),
    "https://api.nihongo.jp",
  );
  assert.equal(normalizeApiBaseUrl("not-a-url"), "");

  assert.equal(getApiUrl("/api/health", ""), "/api/health");
  assert.equal(
    getApiUrl("api/health", "https://api.nihongo.jp/"),
    "https://api.nihongo.jp/api/health",
  );

  assert.equal(
    getWebSocketUrl("/ws/kaiwa-live", {
      apiBaseUrl: "",
      locationProtocol: "https:",
      locationHost: "nihongo.example.com",
    }),
    "wss://nihongo.example.com/ws/kaiwa-live",
  );

  assert.equal(
    getWebSocketUrl("/ws/kaiwa-live", {
      apiBaseUrl: "https://api.nihongo.jp/",
      locationProtocol: "http:",
      locationHost: "localhost:3000",
    }),
    "wss://api.nihongo.jp/ws/kaiwa-live",
  );
});

test("cleanupExpiredTempStorage & getTempStorageHealth safely manage ephemeral files without touching fresh items", async () => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "nihongo_p3_storage_"),
  );
  const mediaDir = path.join(root, "media");
  const jobsDir = path.join(root, "jobs");
  await fs.promises.mkdir(mediaDir, { recursive: true });
  await fs.promises.mkdir(jobsDir, { recursive: true });

  try {
    const expiredMediaPath = path.join(mediaDir, "m_expired1234.mp4");
    const expiredMetaPath = path.join(mediaDir, "m_expired1234.json");
    const expiredUploadPart = path.join(mediaDir, "u_expired9999.part");
    const freshMetaPath = path.join(mediaDir, "m_fresh5678.json");
    const freshMediaPath = path.join(mediaDir, "m_fresh5678.mp4");
    const pendingUploadMeta = path.join(mediaDir, "u_fresh1111.upload.json");

    await fs.promises.writeFile(expiredMediaPath, "old-video");
    await fs.promises.writeFile(
      expiredMetaPath,
      JSON.stringify({ mediaKey: "m_expired1234", filePath: expiredMediaPath }),
    );
    await fs.promises.writeFile(expiredUploadPart, "orphan-part");

    await fs.promises.writeFile(freshMediaPath, "new-video");
    await fs.promises.writeFile(
      freshMetaPath,
      JSON.stringify({ mediaKey: "m_fresh5678", filePath: freshMediaPath }),
    );
    await fs.promises.writeFile(
      pendingUploadMeta,
      JSON.stringify({ uploadId: "u_fresh1111" }),
    );

    const expiredJobDir = path.join(jobsDir, "job_expired1234");
    const freshJobDir = path.join(jobsDir, "job_fresh5678");
    await fs.promises.mkdir(expiredJobDir, { recursive: true });
    await fs.promises.mkdir(freshJobDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(expiredJobDir, "manifest.json"),
      "{}",
    );
    await fs.promises.writeFile(path.join(freshJobDir, "manifest.json"), "{}");

    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 48 * 60 * 60 * 1000);
    await fs.promises.utimes(expiredMediaPath, expiredDate, expiredDate);
    await fs.promises.utimes(expiredMetaPath, expiredDate, expiredDate);
    await fs.promises.utimes(expiredUploadPart, expiredDate, expiredDate);
    await fs.promises.utimes(
      path.join(expiredJobDir, "manifest.json"),
      expiredDate,
      expiredDate,
    );
    await fs.promises.utimes(expiredJobDir, expiredDate, expiredDate);

    const beforeHealth = await getTempStorageHealth({
      mediaDir,
      jobsDir,
      ttlHours: 24,
    });
    assert.equal(beforeHealth.writable, true);
    assert.equal(beforeHealth.persistent, false);
    assert.equal(beforeHealth.activeMediaFiles, 2);
    assert.equal(beforeHealth.pendingUploads, 1);
    assert.equal(beforeHealth.activeJobs, 2);

    const cleanupRes = await cleanupExpiredTempStorage({
      mediaDir,
      jobsDir,
      ttlHours: 24,
      nowMs,
    });
    assert.equal(cleanupRes.errors, 0);
    assert.ok(cleanupRes.removedCount >= 3);

    assert.equal(fs.existsSync(expiredMediaPath), false);
    assert.equal(fs.existsSync(expiredMetaPath), false);
    assert.equal(fs.existsSync(expiredUploadPart), false);
    assert.equal(fs.existsSync(expiredJobDir), false);

    assert.equal(fs.existsSync(freshMediaPath), true);
    assert.equal(fs.existsSync(freshMetaPath), true);
    assert.equal(fs.existsSync(pendingUploadMeta), true);
    assert.equal(fs.existsSync(freshJobDir), true);

    const afterHealth = await getTempStorageHealth({
      mediaDir,
      jobsDir,
      ttlHours: 24,
    });
    assert.equal(afterHealth.activeMediaFiles, 1);
    assert.equal(afterHealth.pendingUploads, 1);
    assert.equal(afterHealth.activeJobs, 1);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});
