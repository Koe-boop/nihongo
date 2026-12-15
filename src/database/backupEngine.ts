import {
  AudioFileRecord,
  ConversationHistorySession,
  LearningMaterial,
  LearningProgress,
  PracticeSession,
  ShadowingSession,
  SpeakingRecording,
  SubtitleProject,
  Transcript,
  TranscriptSentence,
  UserSettings,
  VocabularyEntry,
} from '../types';

export const BACKUP_FORMAT_ID = 'nihongo-studio-full-backup' as const;
export const BACKUP_VERSION = 1 as const;
export const BACKUP_DB_NAME = 'nihongo_studio_db' as const;
export const BACKUP_DB_VERSION = 3 as const;
export const BACKUP_APP_VERSION = '0.0.0' as const;

export const ALL_STORE_NAMES = [
  'userSettings',
  'learningMaterials',
  'audioFiles',
  'transcripts',
  'transcriptSentences',
  'vocabulary',
  'practiceSessions',
  'shadowingSessions',
  'speakingRecordings',
  'learningProgress',
  'conversationHistory',
  'subtitleProjects',
] as const;

export type BackupStoreName = (typeof ALL_STORE_NAMES)[number];

export interface StoreRecordMap {
  userSettings: UserSettings[];
  learningMaterials: LearningMaterial[];
  audioFiles: AudioFileRecord[];
  transcripts: Transcript[];
  transcriptSentences: TranscriptSentence[];
  vocabulary: VocabularyEntry[];
  practiceSessions: PracticeSession[];
  shadowingSessions: ShadowingSession[];
  speakingRecordings: SpeakingRecording[];
  learningProgress: LearningProgress[];
  conversationHistory: ConversationHistorySession[];
  subtitleProjects: SubtitleProject[];
}

export type RestoreMode = 'safe-merge' | 'full-replace';

export interface BackupProgressEvent {
  phase:
    | 'reading_stores'
    | 'encoding_binary'
    | 'computing_checksums'
    | 'assembling_file'
    | 'validating_file'
    | 'decoding_binary'
    | 'creating_safety_backup'
    | 'writing_stores'
    | 'verifying_restore'
    | 'completed';
  percent: number;
  message: string;
  recordsProcessed: number;
  totalRecords: number;
  binaryFilesProcessed: number;
  totalBinaryFiles?: number;
}

export interface SerializedBinaryDescriptor {
  __nsBinaryType: string;
  mimeType: string;
  sizeBytes: number;
  fileName?: string;
  lastModified?: number;
  byteOffset?: number;
  sha256: string;
  base64: string;
}

export interface BinaryManifestItem {
  store: BackupStoreName;
  recordId: string;
  fieldPath: string;
  binaryType: string;
  fileName?: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupEnvelopeMeta {
  format: typeof BACKUP_FORMAT_ID;
  backupVersion: typeof BACKUP_VERSION;
  dbName: typeof BACKUP_DB_NAME;
  dbVersion: number;
  appVersion: string;
  exportedAt: string;
  counts: Record<BackupStoreName, number>;
  binaryManifest: {
    encoding: 'base64';
    totalFiles: number;
    totalBytes: number;
    items: BinaryManifestItem[];
  };
  checksums: {
    algorithm: 'SHA-256';
    overall: string;
    stores: Record<BackupStoreName, string>;
  };
}

export interface BackupExportResult {
  blob: Blob;
  fileName: string;
  fileSizeBytes: number;
  totalRecords: number;
  totalBinaryFiles: number;
  totalBinaryBytes: number;
  counts: Record<BackupStoreName, number>;
  overallChecksum: string;
  exportedAt: string;
}

export interface StoreInspectionStats {
  store: BackupStoreName;
  incomingCount: number;
  existingCount: number;
  newCount: number;
  duplicateIdCount: number;
  materialIdConflictCount: number;
}

export interface BackupInspectionResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  fileName: string;
  fileSizeBytes: number;
  metadata?: {
    format: string;
    backupVersion: number;
    dbName: string;
    dbVersion: number;
    appVersion: string;
    exportedAt: string;
    totalRecords: number;
    totalBinaryFiles: number;
    totalBinaryBytes: number;
    overallChecksum: string;
  };
  perStore: StoreInspectionStats[];
  reconstructedStores?: StoreRecordMap;
}

export interface RestoreVerificationReport {
  verified: boolean;
  mode: RestoreMode;
  errors: string[];
  warnings: string[];
  perStoreCounts: Record<
    BackupStoreName,
    {
      expected: number;
      actual: number;
      inserted: number;
      skipped: number;
      match: boolean;
    }
  >;
  blobChecks: {
    audioFilesChecked: number;
    audioFilesValid: number;
    speakingRecordingsChecked: number;
    speakingRecordingsValid: number;
    totalVerifiedBytes: number;
  };
  relationshipChecks: {
    orphanTranscriptSentences: number;
    missingMaterialTranscripts: number;
    missingMaterialAudioFiles: number;
  };
  safetyBackupFileName?: string;
}

// ---------------------------------------------------------------------------
// Pure Incremental SHA-256 (FIPS 180-4) - works in HTTP, HTTPS, and Node.js
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

export class IncrementalSha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private w = new Uint32Array(64);

  updateBytes(data: Uint8Array): this {
    let offset = 0;
    const len = data.length;
    this.totalBytes += len;

    if (this.blockLen > 0) {
      const copy = Math.min(64 - this.blockLen, len);
      this.block.set(data.subarray(0, copy), this.blockLen);
      this.blockLen += copy;
      offset += copy;
      if (this.blockLen === 64) {
        this.compressBlock(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= len) {
      this.compressBlock(data, offset);
      offset += 64;
    }

    if (offset < len) {
      const rem = len - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockLen = rem;
    }

    return this;
  }

  updateString(str: string): this {
    // Process large strings in slices to keep temporary UTF-8 buffer bounded
    const SLICE_CHARS = 32768;
    if (str.length <= SLICE_CHARS) {
      return this.updateBytes(textEncoder.encode(str));
    }
    for (let i = 0; i < str.length; i += SLICE_CHARS) {
      this.updateBytes(textEncoder.encode(str.slice(i, i + SLICE_CHARS)));
    }
    return this;
  }

  private compressBlock(buf: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  digestHex(): string {
    const padBlock = new Uint8Array(64);
    padBlock.set(this.block.subarray(0, this.blockLen), 0);
    padBlock[this.blockLen] = 0x80;

    if (this.blockLen >= 56) {
      this.compressBlock(padBlock, 0);
      padBlock.fill(0);
    }

    const totalBits = this.totalBytes * 8;
    const highBits = Math.floor(totalBits / 0x100000000);
    const lowBits = totalBits >>> 0;

    padBlock[56] = (highBits >>> 24) & 0xff;
    padBlock[57] = (highBits >>> 16) & 0xff;
    padBlock[58] = (highBits >>> 8) & 0xff;
    padBlock[59] = highBits & 0xff;
    padBlock[60] = (lowBits >>> 24) & 0xff;
    padBlock[61] = (lowBits >>> 16) & 0xff;
    padBlock[62] = (lowBits >>> 8) & 0xff;
    padBlock[63] = lowBits & 0xff;

    this.compressBlock(padBlock, 0);

    const words = [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7];
    return words.map((n) => n.toString(16).padStart(8, '0')).join('');
  }
}

export function sha256HexBytes(bytes: Uint8Array): string {
  return new IncrementalSha256().updateBytes(bytes).digestHex();
}

export function sha256HexString(str: string): string {
  return new IncrementalSha256().updateString(str).digestHex();
}

// ---------------------------------------------------------------------------
// Memory-Efficient Chunked Base64 Encoding & Decoding
// ---------------------------------------------------------------------------

// Multiple of 3 so intermediate chunks produce unpadded Base64 segments
const BASE64_SLICE_BYTES = 24576; // 24 KB
const BLOB_READ_CHUNK_BYTES = 196608; // 192 KB (exact multiple of 3 & 24 KB)

export function encodeUint8ArrayToBase64Chunks(bytes: Uint8Array): string[] {
  if (bytes.byteLength === 0) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_SLICE_BYTES) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + BASE64_SLICE_BYTES));
    let binary = '';
    for (let i = 0; i < slice.length; i++) {
      binary += String.fromCharCode(slice[i]);
    }
    chunks.push(btoa(binary));
  }
  return chunks;
}

export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('Corrupted Base64 binary payload.');
  }

  // Decode in 64 KB character slices (multiple of 4) to avoid huge intermediate binary strings
  const paddingLen = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const totalBytes = (clean.length / 4) * 3 - paddingLen;
  const out = new Uint8Array(totalBytes);

  const CHAR_SLICE = 65536;
  let byteOffset = 0;
  for (let i = 0; i < clean.length; i += CHAR_SLICE) {
    const part = clean.slice(i, Math.min(clean.length, i + CHAR_SLICE));
    const binary = atob(part);
    for (let j = 0; j < binary.length; j++) {
      out[byteOffset++] = binary.charCodeAt(j);
    }
  }
  return out;
}

interface InternalSerializedBinary {
  __nsBinaryType: string;
  mimeType: string;
  sizeBytes: number;
  fileName?: string;
  lastModified?: number;
  byteOffset?: number;
  sha256: string;
  base64Chunks: string[];
}

function isInternalBinary(val: unknown): val is InternalSerializedBinary {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__nsBinaryType' in val &&
    'base64Chunks' in val &&
    Array.isArray((val as InternalSerializedBinary).base64Chunks)
  );
}

function isSerializedBinaryDescriptor(val: unknown): val is SerializedBinaryDescriptor {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as SerializedBinaryDescriptor).__nsBinaryType === 'string' &&
    typeof (val as SerializedBinaryDescriptor).base64 === 'string' &&
    typeof (val as SerializedBinaryDescriptor).sha256 === 'string' &&
    typeof (val as SerializedBinaryDescriptor).sizeBytes === 'number'
  );
}

async function encodeBlobOrFile(
  blob: Blob,
  binaryType: 'Blob' | 'File',
  fileName?: string,
  lastModified?: number
): Promise<InternalSerializedBinary> {
  const sha = new IncrementalSha256();
  const base64Chunks: string[] = [];

  for (let offset = 0; offset < blob.size; offset += BLOB_READ_CHUNK_BYTES) {
    const end = Math.min(blob.size, offset + BLOB_READ_CHUNK_BYTES);
    const buffer = await blob.slice(offset, end).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    sha.updateBytes(bytes);
    const encoded = encodeUint8ArrayToBase64Chunks(bytes);
    for (const chunk of encoded) {
      base64Chunks.push(chunk);
    }
  }

  return {
    __nsBinaryType: binaryType,
    mimeType: blob.type || 'application/octet-stream',
    sizeBytes: blob.size,
    ...(fileName !== undefined ? { fileName } : {}),
    ...(lastModified !== undefined ? { lastModified } : {}),
    sha256: sha.digestHex(),
    base64Chunks,
  };
}

function encodeBufferViewOrArrayBuffer(
  value: ArrayBuffer | ArrayBufferView
): InternalSerializedBinary {
  let bytes: Uint8Array;
  let binaryType: string;
  let byteOffset = 0;

  if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
    binaryType = 'ArrayBuffer';
  } else {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    binaryType = value.constructor?.name || 'Uint8Array';
    byteOffset = value.byteOffset;
  }

  return {
    __nsBinaryType: binaryType,
    mimeType: 'application/octet-stream',
    sizeBytes: bytes.byteLength,
    ...(byteOffset > 0 ? { byteOffset } : {}),
    sha256: sha256HexBytes(bytes),
    base64Chunks: encodeUint8ArrayToBase64Chunks(bytes),
  };
}

function reconstructTypedBinary(desc: SerializedBinaryDescriptor, bytes: Uint8Array): unknown {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  if (desc.__nsBinaryType === 'File') {
    const mime = desc.mimeType || 'application/octet-stream';
    if (typeof File !== 'undefined') {
      return new File([buf], desc.fileName || 'restored-file', {
        type: mime,
        lastModified: desc.lastModified ?? Date.now(),
      });
    }
    return new Blob([buf], { type: mime });
  }
  if (desc.__nsBinaryType === 'Blob') {
    return new Blob([buf], { type: desc.mimeType || 'application/octet-stream' });
  }
  if (desc.__nsBinaryType === 'ArrayBuffer') {
    return buf;
  }
  switch (desc.__nsBinaryType) {
    case 'Uint8Array':
      return new Uint8Array(buf);
    case 'Int8Array':
      return new Int8Array(buf);
    case 'Uint8ClampedArray':
      return new Uint8ClampedArray(buf);
    case 'Int16Array':
      return new Int16Array(buf);
    case 'Uint16Array':
      return new Uint16Array(buf);
    case 'Int32Array':
      return new Int32Array(buf);
    case 'Uint32Array':
      return new Uint32Array(buf);
    case 'Float32Array':
      return new Float32Array(buf);
    case 'Float64Array':
      return new Float64Array(buf);
    case 'DataView':
      return new DataView(buf);
    default:
      throw new Error(`Unsupported binary type "${desc.__nsBinaryType}" in backup.`);
  }
}

// ---------------------------------------------------------------------------
// Deterministic Canonical Hasher (format-whitespace invariant, low RAM)
// ---------------------------------------------------------------------------

function hashCanonicalValue(sha: IncrementalSha256, value: unknown): void {
  if (value === null) {
    sha.updateString('null');
    return;
  }
  if (value === undefined) {
    sha.updateString('undefined');
    return;
  }
  if (typeof value === 'boolean') {
    sha.updateString(value ? 'B:1' : 'B:0');
    return;
  }
  if (typeof value === 'number') {
    sha.updateString(`N:${Number.isFinite(value) ? String(value) : 'null'}`);
    return;
  }
  if (typeof value === 'string') {
    sha.updateString(`S:${value.length}:`);
    sha.updateString(value);
    return;
  }
  if (isInternalBinary(value)) {
    sha.updateString('{__nsBinary:');
    sha.updateString(`type=${value.__nsBinaryType};mime=${value.mimeType};size=${value.sizeBytes};`);
    if (value.fileName !== undefined) {
      sha.updateString(`file=${value.fileName};`);
    }
    if (value.lastModified !== undefined) {
      sha.updateString(`lm=${value.lastModified};`);
    }
    if (value.byteOffset !== undefined) {
      sha.updateString(`bo=${value.byteOffset};`);
    }
    sha.updateString(`sha=${value.sha256};b64=`);
    for (const chunk of value.base64Chunks) {
      sha.updateString(chunk);
    }
    sha.updateString('}');
    return;
  }
  if (isSerializedBinaryDescriptor(value)) {
    sha.updateString('{__nsBinary:');
    sha.updateString(`type=${value.__nsBinaryType};mime=${value.mimeType};size=${value.sizeBytes};`);
    if (value.fileName !== undefined) {
      sha.updateString(`file=${value.fileName};`);
    }
    if (value.lastModified !== undefined) {
      sha.updateString(`lm=${value.lastModified};`);
    }
    if (value.byteOffset !== undefined) {
      sha.updateString(`bo=${value.byteOffset};`);
    }
    sha.updateString(`sha=${value.sha256};b64=`);
    sha.updateString(value.base64);
    sha.updateString('}');
    return;
  }
  if (Array.isArray(value)) {
    sha.updateString('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) sha.updateString(',');
      hashCanonicalValue(sha, value[i]);
    }
    sha.updateString(']');
    return;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    sha.updateString('{');
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) sha.updateString(',');
      const k = keys[i];
      sha.updateString(`K:${k.length}:${k}=`);
      hashCanonicalValue(sha, obj[k]);
    }
    sha.updateString('}');
    return;
  }
  throw new Error(`Unsupported value type "${typeof value}" encountered during checksum.`);
}

export function computeStoreChecksum(records: unknown[]): string {
  const sha = new IncrementalSha256();
  hashCanonicalValue(sha, records);
  return sha.digestHex();
}

export function computeOverallChecksum(params: {
  format: string;
  backupVersion: number;
  dbName: string;
  dbVersion: number;
  counts: Record<BackupStoreName, number>;
  binaryManifest: BackupEnvelopeMeta['binaryManifest'];
  storeChecksums: Record<BackupStoreName, string>;
}): string {
  const sha = new IncrementalSha256();
  hashCanonicalValue(sha, params);
  return sha.digestHex();
}

// ---------------------------------------------------------------------------
// Recursive Serialization (Export) & Streaming BlobPart Assembly
// ---------------------------------------------------------------------------

async function serializeFieldValue(
  value: unknown,
  storeName: BackupStoreName,
  recordId: string,
  fieldPath: string,
  manifestItems: BinaryManifestItem[],
  onBinaryProcessed?: (bytes: number) => void
): Promise<unknown> {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`Unsupported non-finite number at ${storeName}.${recordId}.${fieldPath}`);
    }
    return value;
  }

  if (typeof File !== 'undefined' && value instanceof File) {
    const encoded = await encodeBlobOrFile(value, 'File', value.name, value.lastModified);
    manifestItems.push({
      store: storeName,
      recordId,
      fieldPath,
      binaryType: 'File',
      fileName: value.name,
      mimeType: encoded.mimeType,
      sizeBytes: encoded.sizeBytes,
      sha256: encoded.sha256,
    });
    onBinaryProcessed?.(encoded.sizeBytes);
    return encoded;
  }

  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    const encoded = await encodeBlobOrFile(value, 'Blob');
    manifestItems.push({
      store: storeName,
      recordId,
      fieldPath,
      binaryType: 'Blob',
      mimeType: encoded.mimeType,
      sizeBytes: encoded.sizeBytes,
      sha256: encoded.sha256,
    });
    onBinaryProcessed?.(encoded.sizeBytes);
    return encoded;
  }

  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const encoded = encodeBufferViewOrArrayBuffer(value);
    manifestItems.push({
      store: storeName,
      recordId,
      fieldPath,
      binaryType: encoded.__nsBinaryType,
      mimeType: encoded.mimeType,
      sizeBytes: encoded.sizeBytes,
      sha256: encoded.sha256,
    });
    onBinaryProcessed?.(encoded.sizeBytes);
    return encoded;
  }

  if (value instanceof Date) {
    return { __nsType: 'Date', iso: value.toISOString() };
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(
        await serializeFieldValue(
          value[i],
          storeName,
          recordId,
          `${fieldPath}[${i}]`,
          manifestItems,
          onBinaryProcessed
        )
      );
    }
    return out;
  }

  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(
        `Unsupported object type "${value.constructor?.name ?? 'Unknown'}" at ${storeName}.${recordId}.${fieldPath}`
      );
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (obj[key] === undefined) continue;
      out[key] = await serializeFieldValue(
        obj[key],
        storeName,
        recordId,
        fieldPath ? `${fieldPath}.${key}` : key,
        manifestItems,
        onBinaryProcessed
      );
    }
    return out;
  }

  throw new Error(
    `Unsupported data type "${typeof value}" at ${storeName}.${recordId}.${fieldPath}`
  );
}

function appendJsonToBlobParts(value: unknown, parts: BlobPart[]): void {
  if (isInternalBinary(value)) {
    parts.push(
      `{"__nsBinaryType":${JSON.stringify(value.__nsBinaryType)},"mimeType":${JSON.stringify(
        value.mimeType
      )},"sizeBytes":${value.sizeBytes}`
    );
    if (value.fileName !== undefined) {
      parts.push(`,"fileName":${JSON.stringify(value.fileName)}`);
    }
    if (value.lastModified !== undefined) {
      parts.push(`,"lastModified":${value.lastModified}`);
    }
    if (value.byteOffset !== undefined) {
      parts.push(`,"byteOffset":${value.byteOffset}`);
    }
    parts.push(`,"sha256":${JSON.stringify(value.sha256)},"base64":"`);
    for (const chunk of value.base64Chunks) {
      parts.push(chunk);
    }
    parts.push('"}');
    return;
  }

  if (Array.isArray(value)) {
    parts.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) parts.push(',');
      appendJsonToBlobParts(value[i], parts);
    }
    parts.push(']');
    return;
  }

  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    parts.push('{');
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) parts.push(',');
      const k = keys[i];
      parts.push(`${JSON.stringify(k)}:`);
      appendJsonToBlobParts(obj[k], parts);
    }
    parts.push('}');
    return;
  }

  parts.push(JSON.stringify(value));
}

export function formatBackupFileName(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `nihongo-studio-full-backup-${yyyy}-${mm}-${dd}.json`;
}

export function formatSafetyBackupFileName(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `nihongo-studio-pre-restore-safety-${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}.json`;
}

export async function buildFullBackupFromSnapshot(
  snapshot: StoreRecordMap,
  options: {
    exportedAt?: string;
    appVersion?: string;
    fileName?: string;
    onProgress?: (evt: BackupProgressEvent) => void;
  } = {}
): Promise<BackupExportResult> {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const appVersion = options.appVersion ?? BACKUP_APP_VERSION;
  const onProgress = options.onProgress;

  const totalRecords = ALL_STORE_NAMES.reduce(
    (sum, name) => sum + (snapshot[name]?.length ?? 0),
    0
  );

  let recordsProcessed = 0;
  let binaryFilesProcessed = 0;
  let totalBinaryBytes = 0;

  onProgress?.({
    phase: 'reading_stores',
    percent: 5,
    message: `Preparing ${totalRecords} records across 12 stores...`,
    recordsProcessed: 0,
    totalRecords,
    binaryFilesProcessed: 0,
  });

  const manifestItems: BinaryManifestItem[] = [];
  const serializedStores = {} as Record<BackupStoreName, unknown[]>;
  const counts = {} as Record<BackupStoreName, number>;
  const storeChecksums = {} as Record<BackupStoreName, string>;

  for (const storeName of ALL_STORE_NAMES) {
    const records = (snapshot[storeName] ?? []) as unknown[];
    const serializedList: unknown[] = [];

    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx];
      const recId =
        typeof rec === 'object' && rec !== null && typeof (rec as { id?: unknown }).id === 'string'
          ? (rec as { id: string }).id
          : `idx_${idx}`;

      const serializedRec = await serializeFieldValue(
        rec,
        storeName,
        recId,
        '',
        manifestItems,
        (bytes) => {
          binaryFilesProcessed += 1;
          totalBinaryBytes += bytes;
        }
      );
      serializedList.push(serializedRec);
      recordsProcessed += 1;

      if (recordsProcessed % 15 === 0 || idx === records.length - 1) {
        const pct = totalRecords === 0 ? 75 : Math.min(80, 10 + Math.round((recordsProcessed / totalRecords) * 70));
        onProgress?.({
          phase: binaryFilesProcessed > 0 ? 'encoding_binary' : 'reading_stores',
          percent: pct,
          message: `Processed ${recordsProcessed} / ${totalRecords} records (${binaryFilesProcessed} binary payloads)...`,
          recordsProcessed,
          totalRecords,
          binaryFilesProcessed,
        });
      }
    }

    serializedStores[storeName] = serializedList;
    counts[storeName] = serializedList.length;
    storeChecksums[storeName] = computeStoreChecksum(serializedList);
  }

  onProgress?.({
    phase: 'computing_checksums',
    percent: 88,
    message: 'Computing SHA-256 backup integrity checksums...',
    recordsProcessed,
    totalRecords,
    binaryFilesProcessed,
  });

  const binaryManifest: BackupEnvelopeMeta['binaryManifest'] = {
    encoding: 'base64',
    totalFiles: manifestItems.length,
    totalBytes: totalBinaryBytes,
    items: manifestItems,
  };

  const overallChecksum = computeOverallChecksum({
    format: BACKUP_FORMAT_ID,
    backupVersion: BACKUP_VERSION,
    dbName: BACKUP_DB_NAME,
    dbVersion: BACKUP_DB_VERSION,
    counts,
    binaryManifest,
    storeChecksums,
  });

  const envelopeHeader: BackupEnvelopeMeta = {
    format: BACKUP_FORMAT_ID,
    backupVersion: BACKUP_VERSION,
    dbName: BACKUP_DB_NAME,
    dbVersion: BACKUP_DB_VERSION,
    appVersion,
    exportedAt,
    counts,
    binaryManifest,
    checksums: {
      algorithm: 'SHA-256',
      overall: overallChecksum,
      stores: storeChecksums,
    },
  };

  onProgress?.({
    phase: 'assembling_file',
    percent: 94,
    message: 'Assembling portable JSON backup file...',
    recordsProcessed,
    totalRecords,
    binaryFilesProcessed,
  });

  const parts: BlobPart[] = [];
  parts.push('{\n');
  parts.push(`  "format": ${JSON.stringify(envelopeHeader.format)},\n`);
  parts.push(`  "backupVersion": ${envelopeHeader.backupVersion},\n`);
  parts.push(`  "dbName": ${JSON.stringify(envelopeHeader.dbName)},\n`);
  parts.push(`  "dbVersion": ${envelopeHeader.dbVersion},\n`);
  parts.push(`  "appVersion": ${JSON.stringify(envelopeHeader.appVersion)},\n`);
  parts.push(`  "exportedAt": ${JSON.stringify(envelopeHeader.exportedAt)},\n`);
  parts.push(`  "counts": ${JSON.stringify(envelopeHeader.counts)},\n`);
  parts.push(`  "binaryManifest": ${JSON.stringify(envelopeHeader.binaryManifest)},\n`);
  parts.push(`  "checksums": ${JSON.stringify(envelopeHeader.checksums)},\n`);
  parts.push('  "stores": {\n');

  for (let sIdx = 0; sIdx < ALL_STORE_NAMES.length; sIdx++) {
    const storeName = ALL_STORE_NAMES[sIdx];
    parts.push(`    ${JSON.stringify(storeName)}: `);
    appendJsonToBlobParts(serializedStores[storeName], parts);
    parts.push(sIdx < ALL_STORE_NAMES.length - 1 ? ',\n' : '\n');
  }

  parts.push('  }\n}\n');

  const blob = new Blob(parts, { type: 'application/json;charset=utf-8' });
  const fileName = options.fileName ?? formatBackupFileName(new Date(exportedAt));

  onProgress?.({
    phase: 'completed',
    percent: 100,
    message: 'Full database backup ready.',
    recordsProcessed,
    totalRecords,
    binaryFilesProcessed,
  });

  return {
    blob,
    fileName,
    fileSizeBytes: blob.size,
    totalRecords,
    totalBinaryFiles: manifestItems.length,
    totalBinaryBytes,
    counts,
    overallChecksum,
    exportedAt,
  };
}

// ---------------------------------------------------------------------------
// Validation & Binary Reconstruction (Restore Pre-Flight)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateStoreRecordShape(
  storeName: BackupStoreName,
  rec: Record<string, unknown>
): string | null {
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0) {
    return `${storeName}: record is missing a valid string "id" primary key.`;
  }

  switch (storeName) {
    case 'userSettings':
      if (typeof rec.learnerName !== 'string' || !isPlainObject(rec.displayLayers) || !isPlainObject(rec.dailyGoals)) {
        return `userSettings[${rec.id}]: missing required profile/displayLayers/dailyGoals fields.`;
      }
      return null;
    case 'learningMaterials':
      if (typeof rec.title !== 'string' || typeof rec.sourceType !== 'string' || typeof rec.createdAt !== 'string') {
        return `learningMaterials[${rec.id}]: missing title, sourceType, or createdAt.`;
      }
      return null;
    case 'audioFiles':
      if (
        typeof rec.materialId !== 'string' ||
        typeof rec.fileName !== 'string' ||
        typeof rec.sizeBytes !== 'number' ||
        !isSerializedBinaryDescriptor(rec.blob)
      ) {
        return `audioFiles[${rec.id}]: missing materialId, fileName, sizeBytes, or binary blob payload.`;
      }
      return null;
    case 'transcripts':
      if (typeof rec.materialId !== 'string' || !Array.isArray(rec.sentences)) {
        return `transcripts[${rec.id}]: missing materialId or sentences array.`;
      }
      return null;
    case 'transcriptSentences':
      if (typeof rec.transcriptId !== 'string' || typeof rec.japanese !== 'string' || typeof rec.index !== 'number') {
        return `transcriptSentences[${rec.id}]: missing transcriptId, index, or japanese text.`;
      }
      return null;
    case 'vocabulary':
      if (typeof rec.word !== 'string' || typeof rec.burmeseMeaning !== 'string' || !Array.isArray(rec.tags)) {
        return `vocabulary[${rec.id}]: missing word, burmeseMeaning, or tags array.`;
      }
      return null;
    case 'practiceSessions':
      if (typeof rec.type !== 'string' || typeof rec.date !== 'string' || typeof rec.createdAt !== 'string') {
        return `practiceSessions[${rec.id}]: missing type, date, or createdAt.`;
      }
      return null;
    case 'shadowingSessions':
      if (typeof rec.materialId !== 'string' || typeof rec.practiceMode !== 'string') {
        return `shadowingSessions[${rec.id}]: missing materialId or practiceMode.`;
      }
      return null;
    case 'speakingRecordings':
      if (
        typeof rec.targetJapanese !== 'string' ||
        typeof rec.mode !== 'string' ||
        !isSerializedBinaryDescriptor(rec.blob)
      ) {
        return `speakingRecordings[${rec.id}]: missing targetJapanese, mode, or binary blob payload.`;
      }
      return null;
    case 'learningProgress':
      if (typeof rec.totalListeningSeconds !== 'number' || typeof rec.todayDate !== 'string') {
        return `learningProgress[${rec.id}]: missing numeric progress counters or todayDate.`;
      }
      return null;
    case 'conversationHistory':
      if (typeof rec.mode !== 'string' || typeof rec.level !== 'string' || !Array.isArray(rec.messages)) {
        return `conversationHistory[${rec.id}]: missing mode, level, or messages array.`;
      }
      return null;
    case 'subtitleProjects':
      if (typeof rec.title !== 'string' || !Array.isArray(rec.segments)) {
        return `subtitleProjects[${rec.id}]: missing title or segments array.`;
      }
      return null;
    default:
      return null;
  }
}

interface DecodedBinaryRecord {
  store: BackupStoreName;
  recordId: string;
  fieldPath: string;
  binaryType: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  fileName?: string;
}

function reconstructFieldValue(
  value: unknown,
  storeName: BackupStoreName,
  recordId: string,
  fieldPath: string,
  decodedBinaries: DecodedBinaryRecord[]
): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (isSerializedBinaryDescriptor(value)) {
    const bytes = decodeBase64ToUint8Array(value.base64);
    if (bytes.byteLength !== value.sizeBytes) {
      throw new Error(
        `Binary size mismatch at ${storeName}[${recordId}].${fieldPath}: expected ${value.sizeBytes} bytes, decoded ${bytes.byteLength} bytes.`
      );
    }
    const actualSha = sha256HexBytes(bytes);
    if (actualSha !== value.sha256) {
      throw new Error(
        `Binary SHA-256 checksum mismatch at ${storeName}[${recordId}].${fieldPath}.`
      );
    }
    const reconstructed = reconstructTypedBinary(value, bytes);
    if ((value.__nsBinaryType === 'Blob' || value.__nsBinaryType === 'File') && !(reconstructed instanceof Blob)) {
      throw new Error(`Failed to reconstruct Blob at ${storeName}[${recordId}].${fieldPath}.`);
    }
    if (reconstructed instanceof Blob && reconstructed.size !== value.sizeBytes) {
      throw new Error(`Reconstructed Blob size mismatch at ${storeName}[${recordId}].${fieldPath}.`);
    }
    decodedBinaries.push({
      store: storeName,
      recordId,
      fieldPath,
      binaryType: value.__nsBinaryType,
      mimeType: value.mimeType,
      sizeBytes: value.sizeBytes,
      sha256: actualSha,
      fileName: value.fileName,
    });
    return reconstructed;
  }

  if (
    isPlainObject(value) &&
    value.__nsType === 'Date' &&
    typeof value.iso === 'string'
  ) {
    const parsedDate = new Date(value.iso);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new Error(`Invalid serialized Date at ${storeName}[${recordId}].${fieldPath}.`);
    }
    return parsedDate;
  }

  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      reconstructFieldValue(item, storeName, recordId, `${fieldPath}[${idx}]`, decodedBinaries)
    );
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      out[key] = reconstructFieldValue(
        value[key],
        storeName,
        recordId,
        fieldPath ? `${fieldPath}.${key}` : key,
        decodedBinaries
      );
    }
    return out;
  }

  return value;
}

export async function inspectAndValidateBackup(
  rawJsonText: string,
  fileMeta: { fileName: string; fileSizeBytes: number },
  existingSnapshot: StoreRecordMap,
  onProgress?: (evt: BackupProgressEvent) => void
): Promise<BackupInspectionResult> {
  const errors: string[] = [];
  const warnings: string[] = [];

  onProgress?.({
    phase: 'validating_file',
    percent: 10,
    message: 'Parsing backup JSON file...',
    recordsProcessed: 0,
    totalRecords: 0,
    binaryFilesProcessed: 0,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (err) {
    return {
      valid: false,
      errors: [
        `Invalid JSON syntax: ${err instanceof Error ? err.message : 'Unable to parse file.'}`,
      ],
      warnings: [],
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      valid: false,
      errors: ['Backup root must be a JSON object.'],
      warnings: [],
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  // Detect legacy metadata-only backup from original Settings export
  if (parsed.app === 'Nihongo Studio' && !('format' in parsed)) {
    return {
      valid: false,
      errors: [
        'This file is a legacy metadata-only export (created before Full Database Backup). It omits audioFiles, speakingRecordings, and SHA-256 integrity checksums, so it cannot be restored as a full backup.',
      ],
      warnings: [],
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  if (parsed.format !== BACKUP_FORMAT_ID) {
    errors.push(`Unsupported backup format "${String(parsed.format ?? 'missing')}". Expected "${BACKUP_FORMAT_ID}".`);
  }
  if (parsed.backupVersion !== BACKUP_VERSION) {
    errors.push(`Unsupported backupVersion "${String(parsed.backupVersion ?? 'missing')}". Expected ${BACKUP_VERSION}.`);
  }
  if (parsed.dbName !== BACKUP_DB_NAME) {
    errors.push(`Incompatible database name "${String(parsed.dbName ?? 'missing')}". Expected "${BACKUP_DB_NAME}".`);
  }
  if (
    typeof parsed.dbVersion !== 'number' ||
    !Number.isInteger(parsed.dbVersion) ||
    parsed.dbVersion < 1 ||
    parsed.dbVersion > BACKUP_DB_VERSION
  ) {
    errors.push(
      `Incompatible database version ${String(parsed.dbVersion ?? 'missing')}. Current schema supports versions 1 to ${BACKUP_DB_VERSION}.`
    );
  }
  if (typeof parsed.exportedAt !== 'string' || Number.isNaN(Date.parse(parsed.exportedAt))) {
    errors.push('Missing or invalid "exportedAt" timestamp.');
  }

  const rawStores = parsed.stores;
  const rawCounts = parsed.counts;
  const rawManifest = parsed.binaryManifest;
  const rawChecksums = parsed.checksums;

  if (!isPlainObject(rawStores)) {
    errors.push('Missing "stores" object in backup.');
  }
  if (!isPlainObject(rawCounts)) {
    errors.push('Missing "counts" object in backup.');
  }
  if (!isPlainObject(rawManifest) || !Array.isArray(rawManifest.items)) {
    errors.push('Missing or invalid "binaryManifest" in backup.');
  }
  if (!isPlainObject(rawChecksums) || rawChecksums.algorithm !== 'SHA-256' || !isPlainObject(rawChecksums.stores)) {
    errors.push('Missing or invalid SHA-256 "checksums" block in backup.');
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  const storesObj = rawStores as Record<string, unknown>;
  const countsObj = rawCounts as Record<string, unknown>;
  const checksumsObj = rawChecksums as {
    algorithm: 'SHA-256';
    overall: unknown;
    stores: Record<string, unknown>;
  };
  const manifestObj = rawManifest as BackupEnvelopeMeta['binaryManifest'];

  // Verify all 12 stores exist and counts match
  let totalRecords = 0;
  for (const storeName of ALL_STORE_NAMES) {
    const arr = storesObj[storeName];
    if (!Array.isArray(arr)) {
      errors.push(`Store "${storeName}" is missing or not an array.`);
      continue;
    }
    if (countsObj[storeName] !== arr.length) {
      errors.push(
        `Record count mismatch for "${storeName}": manifest claims ${String(countsObj[storeName])}, found ${arr.length}.`
      );
    }
    totalRecords += arr.length;
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  // Verify per-store & overall SHA-256 checksums before reconstructing binary blobs
  const computedStoreChecksums = {} as Record<BackupStoreName, string>;
  for (const storeName of ALL_STORE_NAMES) {
    const arr = storesObj[storeName] as unknown[];
    const actualStoreSha = computeStoreChecksum(arr);
    computedStoreChecksums[storeName] = actualStoreSha;
    if (checksumsObj.stores[storeName] !== actualStoreSha) {
      errors.push(`SHA-256 checksum mismatch in store "${storeName}" — backup may be corrupted or modified.`);
    }
  }

  const expectedOverall = computeOverallChecksum({
    format: String(parsed.format),
    backupVersion: Number(parsed.backupVersion),
    dbName: String(parsed.dbName),
    dbVersion: Number(parsed.dbVersion),
    counts: countsObj as Record<BackupStoreName, number>,
    binaryManifest: manifestObj,
    storeChecksums: computedStoreChecksums,
  });

  if (checksumsObj.overall !== expectedOverall) {
    errors.push('Overall backup SHA-256 checksum verification failed.');
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore: [],
    };
  }

  // Record-level validation, duplicate ID check, transcript.materialId check, and binary reconstruction
  const reconstructedStores = {} as StoreRecordMap;
  const decodedBinaries: DecodedBinaryRecord[] = [];
  const perStore: StoreInspectionStats[] = [];

  let recordsProcessed = 0;
  let binaryFilesProcessed = 0;
  const totalExpectedBinaries = manifestObj.totalFiles;

  for (const storeName of ALL_STORE_NAMES) {
    const incomingRaw = storesObj[storeName] as unknown[];
    const existingArr = (existingSnapshot[storeName] ?? []) as Array<{ id: string; materialId?: string }>;
    const existingIdSet = new Set(existingArr.map((r) => r.id));
    const existingTranscriptMaterialIds =
      storeName === 'transcripts'
        ? new Set(existingArr.map((r) => r.materialId).filter((v): v is string => typeof v === 'string'))
        : new Set<string>();

    const seenIncomingIds = new Set<string>();
    const seenIncomingTranscriptMaterialIds = new Set<string>();
    const reconstructedList: unknown[] = [];

    let duplicateIdCount = 0;
    let materialIdConflictCount = 0;

    for (let i = 0; i < incomingRaw.length; i++) {
      const rawRec = incomingRaw[i];
      if (!isPlainObject(rawRec)) {
        errors.push(`${storeName}[${i}]: record must be a plain object.`);
        continue;
      }

      const shapeError = validateStoreRecordShape(storeName, rawRec);
      if (shapeError) {
        errors.push(shapeError);
        continue;
      }

      const recId = rawRec.id as string;
      if (seenIncomingIds.has(recId)) {
        errors.push(`Duplicate primary key "${recId}" inside backup store "${storeName}".`);
        continue;
      }
      seenIncomingIds.add(recId);

      if (storeName === 'transcripts') {
        const matId = rawRec.materialId as string;
        if (seenIncomingTranscriptMaterialIds.has(matId)) {
          errors.push(
            `Duplicate transcript materialId "${matId}" inside backup (violates unique transcripts.materialId index).`
          );
          continue;
        }
        seenIncomingTranscriptMaterialIds.add(matId);
        if (existingTranscriptMaterialIds.has(matId)) {
          materialIdConflictCount += 1;
        }
      }

      if (existingIdSet.has(recId)) {
        duplicateIdCount += 1;
      }

      try {
        const prevBinCount = decodedBinaries.length;
        const reconstructedRec = reconstructFieldValue(
          rawRec,
          storeName,
          recId,
          '',
          decodedBinaries
        );
        if (decodedBinaries.length > prevBinCount) {
          binaryFilesProcessed += decodedBinaries.length - prevBinCount;
        }
        reconstructedList.push(reconstructedRec);
      } catch (binErr) {
        errors.push(binErr instanceof Error ? binErr.message : `Failed to reconstruct record ${storeName}[${recId}].`);
      }

      recordsProcessed += 1;
      if (recordsProcessed % 15 === 0 || i === incomingRaw.length - 1) {
        onProgress?.({
          phase: 'decoding_binary',
          percent: totalRecords === 0 ? 85 : Math.min(90, 25 + Math.round((recordsProcessed / totalRecords) * 65)),
          message: `Validated ${recordsProcessed} / ${totalRecords} records (${binaryFilesProcessed} / ${totalExpectedBinaries} binary files)...`,
          recordsProcessed,
          totalRecords,
          binaryFilesProcessed,
          totalBinaryFiles: totalExpectedBinaries,
        });
      }
    }

    (reconstructedStores as Record<BackupStoreName, unknown[]>)[storeName] = reconstructedList;

    const newCount =
      storeName === 'transcripts'
        ? incomingRaw.filter((r) => {
            const rec = r as { id: string; materialId: string };
            return !existingIdSet.has(rec.id) && !existingTranscriptMaterialIds.has(rec.materialId);
          }).length
        : incomingRaw.length - duplicateIdCount;

    perStore.push({
      store: storeName,
      incomingCount: incomingRaw.length,
      existingCount: existingArr.length,
      newCount: Math.max(0, newCount),
      duplicateIdCount,
      materialIdConflictCount,
    });
  }

  // Verify decoded binary payloads reconcile against binaryManifest
  const totalDecodedBytes = decodedBinaries.reduce((sum, b) => sum + b.sizeBytes, 0);
  if (decodedBinaries.length !== manifestObj.totalFiles) {
    errors.push(
      `Binary file count mismatch: manifest lists ${manifestObj.totalFiles}, reconstructed ${decodedBinaries.length}.`
    );
  }
  if (totalDecodedBytes !== manifestObj.totalBytes) {
    errors.push(
      `Binary byte total mismatch: manifest lists ${manifestObj.totalBytes} bytes, reconstructed ${totalDecodedBytes} bytes.`
    );
  }
  if (manifestObj.items.length !== decodedBinaries.length) {
    errors.push('Binary manifest item list length does not match reconstructed binaries.');
  } else {
    for (let i = 0; i < manifestObj.items.length; i++) {
      const expected = manifestObj.items[i];
      const actual = decodedBinaries[i];
      if (
        expected.store !== actual.store ||
        expected.recordId !== actual.recordId ||
        expected.sha256 !== actual.sha256 ||
        expected.sizeBytes !== actual.sizeBytes
      ) {
        errors.push(
          `Binary manifest mismatch at ${expected.store}[${expected.recordId}] (${expected.fieldPath}).`
        );
        break;
      }
    }
  }

  // Informational warnings (non-blocking)
  const totalConflicts = perStore.reduce(
    (sum, s) => sum + s.duplicateIdCount + s.materialIdConflictCount,
    0
  );
  if (totalConflicts > 0) {
    warnings.push(
      `${totalConflicts} record(s) match existing local IDs or transcript materialIds and will be preserved unchanged in Safe Merge mode.`
    );
  }
  if (Number(parsed.dbVersion) < BACKUP_DB_VERSION) {
    warnings.push(
      `Backup came from older schema v${String(parsed.dbVersion)}; missing newer fields will remain compatible with v${BACKUP_DB_VERSION}.`
    );
  }

  onProgress?.({
    phase: 'completed',
    percent: 100,
    message: errors.length === 0 ? 'Backup validated and ready to restore.' : 'Backup validation failed.',
    recordsProcessed,
    totalRecords,
    binaryFilesProcessed,
    totalBinaryFiles: totalExpectedBinaries,
  });

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      fileName: fileMeta.fileName,
      fileSizeBytes: fileMeta.fileSizeBytes,
      perStore,
    };
  }

  return {
    valid: true,
    errors: [],
    warnings,
    fileName: fileMeta.fileName,
    fileSizeBytes: fileMeta.fileSizeBytes,
    metadata: {
      format: String(parsed.format),
      backupVersion: Number(parsed.backupVersion),
      dbName: String(parsed.dbName),
      dbVersion: Number(parsed.dbVersion),
      appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : 'unknown',
      exportedAt: String(parsed.exportedAt),
      totalRecords,
      totalBinaryFiles: decodedBinaries.length,
      totalBinaryBytes: totalDecodedBytes,
      overallChecksum: String(checksumsObj.overall),
    },
    perStore,
    reconstructedStores,
  };
}

// ---------------------------------------------------------------------------
// Safe Merge Planning & Post-Restore Integrity Verification
// ---------------------------------------------------------------------------

export interface MergePlan {
  toInsert: StoreRecordMap;
  skippedByStore: Record<BackupStoreName, number>;
  insertedByStore: Record<BackupStoreName, number>;
  expectedFinalCounts: Record<BackupStoreName, number>;
}

export function computeSafeMergePlan(
  incoming: StoreRecordMap,
  existing: StoreRecordMap
): MergePlan {
  const toInsert = {} as StoreRecordMap;
  const skippedByStore = {} as Record<BackupStoreName, number>;
  const insertedByStore = {} as Record<BackupStoreName, number>;
  const expectedFinalCounts = {} as Record<BackupStoreName, number>;

  // First evaluate transcripts so transcriptSentences knows which transcript IDs were skipped
  const existingTranscriptIds = new Set(existing.transcripts.map((t) => t.id));
  const existingTranscriptMaterialIds = new Set(existing.transcripts.map((t) => t.materialId));
  const skippedTranscriptIds = new Set<string>();

  const transcriptsToInsert: Transcript[] = [];
  for (const tr of incoming.transcripts) {
    if (existingTranscriptIds.has(tr.id) || existingTranscriptMaterialIds.has(tr.materialId)) {
      skippedTranscriptIds.add(tr.id);
    } else {
      transcriptsToInsert.push(tr);
    }
  }

  for (const storeName of ALL_STORE_NAMES) {
    if (storeName === 'transcripts') {
      toInsert.transcripts = transcriptsToInsert;
      insertedByStore.transcripts = transcriptsToInsert.length;
      skippedByStore.transcripts = incoming.transcripts.length - transcriptsToInsert.length;
      expectedFinalCounts.transcripts = existing.transcripts.length + transcriptsToInsert.length;
      continue;
    }

    const existingList = existing[storeName] as Array<{ id: string }>;
    const existingIds = new Set(existingList.map((r) => r.id));
    const incomingList = incoming[storeName] as Array<{ id: string; transcriptId?: string }>;
    const accepted: unknown[] = [];
    let skipped = 0;

    for (const item of incomingList) {
      if (existingIds.has(item.id)) {
        skipped += 1;
        continue;
      }
      if (
        storeName === 'transcriptSentences' &&
        typeof item.transcriptId === 'string' &&
        skippedTranscriptIds.has(item.transcriptId)
      ) {
        skipped += 1;
        continue;
      }
      accepted.push(item);
    }

    (toInsert as Record<BackupStoreName, unknown[]>)[storeName] = accepted;
    insertedByStore[storeName] = accepted.length;
    skippedByStore[storeName] = skipped;
    expectedFinalCounts[storeName] = existingList.length + accepted.length;
  }

  return {
    toInsert,
    skippedByStore,
    insertedByStore,
    expectedFinalCounts,
  };
}

export function verifyRestoredSnapshotIntegrity(params: {
  actualSnapshot: StoreRecordMap;
  expectedCounts: Record<BackupStoreName, number>;
  insertedByStore: Record<BackupStoreName, number>;
  skippedByStore: Record<BackupStoreName, number>;
  mode: RestoreMode;
  safetyBackupFileName?: string;
}): RestoreVerificationReport {
  const { actualSnapshot, expectedCounts, insertedByStore, skippedByStore, mode, safetyBackupFileName } =
    params;

  const errors: string[] = [];
  const warnings: string[] = [];

  const perStoreCounts = {} as RestoreVerificationReport['perStoreCounts'];
  for (const storeName of ALL_STORE_NAMES) {
    const actual = actualSnapshot[storeName]?.length ?? 0;
    const expected = expectedCounts[storeName] ?? 0;
    const match = actual === expected;
    if (!match) {
      errors.push(`Store "${storeName}" count mismatch after restore: expected ${expected}, found ${actual}.`);
    }
    perStoreCounts[storeName] = {
      expected,
      actual,
      inserted: insertedByStore[storeName] ?? 0,
      skipped: skippedByStore[storeName] ?? 0,
      match,
    };
  }

  // Verify binary Blob integrity in audioFiles & speakingRecordings
  let audioFilesValid = 0;
  let totalVerifiedBytes = 0;
  for (const audio of actualSnapshot.audioFiles) {
    if (audio.blob instanceof Blob && audio.blob.size === audio.sizeBytes) {
      audioFilesValid += 1;
      totalVerifiedBytes += audio.blob.size;
    } else {
      errors.push(
        `Restored audioFile[${audio.id}] has invalid Blob or size mismatch (expected ${audio.sizeBytes} bytes).`
      );
    }
  }

  let speakingRecordingsValid = 0;
  for (const rec of actualSnapshot.speakingRecordings) {
    if (rec.blob instanceof Blob) {
      speakingRecordingsValid += 1;
      totalVerifiedBytes += rec.blob.size;
      if (rec.blob.size === 0) {
        warnings.push(`Restored speakingRecording[${rec.id}] has an empty 0-byte Blob.`);
      }
    } else {
      errors.push(`Restored speakingRecording[${rec.id}] has invalid or missing Blob.`);
    }
  }

  // Verify transcript & audio relationships
  const transcriptIds = new Set(actualSnapshot.transcripts.map((t) => t.id));
  const audioIds = new Set(actualSnapshot.audioFiles.map((a) => a.id));

  let orphanTranscriptSentences = 0;
  for (const sentence of actualSnapshot.transcriptSentences) {
    if (!transcriptIds.has(sentence.transcriptId)) {
      orphanTranscriptSentences += 1;
    }
  }
  if (orphanTranscriptSentences > 0) {
    warnings.push(
      `${orphanTranscriptSentences} transcriptSentence record(s) reference a transcriptId not present in transcripts.`
    );
  }

  let missingMaterialTranscripts = 0;
  let missingMaterialAudioFiles = 0;
  for (const mat of actualSnapshot.learningMaterials) {
    if (mat.transcriptId && !transcriptIds.has(mat.transcriptId)) {
      missingMaterialTranscripts += 1;
    }
    if (!mat.isSample && mat.audioFileId && !audioIds.has(mat.audioFileId)) {
      missingMaterialAudioFiles += 1;
    }
  }
  if (missingMaterialTranscripts > 0) {
    warnings.push(
      `${missingMaterialTranscripts} material(s) reference a transcriptId missing from transcripts.`
    );
  }
  if (missingMaterialAudioFiles > 0) {
    warnings.push(
      `${missingMaterialAudioFiles} material(s) reference an audioFileId missing from audioFiles.`
    );
  }

  return {
    verified: errors.length === 0,
    mode,
    errors,
    warnings,
    perStoreCounts,
    blobChecks: {
      audioFilesChecked: actualSnapshot.audioFiles.length,
      audioFilesValid,
      speakingRecordingsChecked: actualSnapshot.speakingRecordings.length,
      speakingRecordingsValid,
      totalVerifiedBytes,
    },
    relationshipChecks: {
      orphanTranscriptSentences,
      missingMaterialTranscripts,
      missingMaterialAudioFiles,
    },
    safetyBackupFileName,
  };
}
