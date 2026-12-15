import type { SyncStoreName } from "../types";

export const MEDIA_TRANSPORT_KEYS: ReadonlySet<string> = new Set([
  "r2ObjectKey",
  "r2Bucket",
  "storageProvider",
  "etag",
  "uploadStatus",
]);

function isBlobLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  const candidate = value as {
    arrayBuffer?: unknown;
    size?: unknown;
    type?: unknown;
  };
  return (
    typeof candidate.arrayBuffer === "function" &&
    typeof candidate.size === "number"
  );
}

function setOwnValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

export function canonicalizeSyncValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSyncValue(item));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined || isBlobLike(child)) continue;
      setOwnValue(output, key, canonicalizeSyncValue(child));
    }
    return output;
  }
  return String(value);
}

export function buildCanonicalSyncPayload(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
  binarySha256?: string,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  const keys = Object.keys(record).sort();
  for (const key of keys) {
    if (key === "blob") continue;
    if (
      (storeName === "audioFiles" || storeName === "speakingRecordings") &&
      MEDIA_TRANSPORT_KEYS.has(key)
    ) {
      continue;
    }
    const value = record[key];
    if (value === undefined || isBlobLike(value)) continue;
    setOwnValue(cleaned, key, canonicalizeSyncValue(value));
  }
  if (binarySha256) {
    setOwnValue(cleaned, "sha256Checksum", binarySha256);
  }
  return cleaned;
}

export function serializeCanonicalSyncPayload(
  storeName: SyncStoreName,
  record: Record<string, unknown>,
  binarySha256?: string,
): string {
  const serialized = JSON.stringify(
    buildCanonicalSyncPayload(storeName, record, binarySha256),
  );
  if (serialized === undefined) {
    throw new TypeError("Sync payload could not be serialized as JSON.");
  }
  return serialized;
}
