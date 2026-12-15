import crypto from 'crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'stream';
import { buildSafePublicError } from '../productionConfig.ts';

export type R2StorageCategory =
  | 'audio-files'
  | 'speaking-recordings'
  | 'uploaded-media'
  | 'resources';

export interface R2StorageConfig {
  configured: boolean;
  partialConfig: boolean;
  accountId: string | null;
  bucketName: string | null;
  endpoint: string | null;
  region: string;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  configError: string | null;
}

export interface R2HealthStatus {
  configured: boolean;
  reachable: boolean;
  bucketAccessible: boolean;
  region: string;
  privateBucketOnly: boolean | null;
  error: string | null;
}

export interface R2UploadInput {
  objectKey: string;
  category: R2StorageCategory;
  body: Buffer | Uint8Array;
  mimeType: string;
  metadata?: Record<string, string>;
  allowOverwrite?: boolean;
}

export interface R2UploadResult {
  bucket: string;
  objectKey: string;
  sizeBytes: number;
  mimeType: string;
  sha256Checksum: string;
  etag: string | null;
}

export interface R2HeadResult {
  exists: boolean;
  sizeBytes: number | null;
  mimeType: string | null;
  etag: string | null;
  sha256Checksum: string | null;
  lastModified: Date | null;
}

export interface R2DownloadStreamResult {
  stream: Readable;
  sizeBytes: number | null;
  mimeType: string | null;
  etag: string | null;
  sha256Checksum: string | null;
}

export interface R2ClientLike {
  send: S3Client['send'];
  destroy?: () => void;
}

const R2_PLACEHOLDERS = new Set([
  'CHANGE_ME',
  'MY_R2_ACCOUNT_ID',
  'MY_R2_ACCESS_KEY_ID',
  'MY_R2_SECRET_ACCESS_KEY',
  'MY_R2_BUCKET_NAME',
  'https://your-account-id.r2.cloudflarestorage.com',
]);

const CATEGORY_MAX_BYTES: Record<R2StorageCategory, number> = {
  'speaking-recordings': 25 * 1024 * 1024, // 25 MB
  'audio-files': 250 * 1024 * 1024, // 250 MB
  'uploaded-media': 500 * 1024 * 1024, // 500 MB
  resources: 50 * 1024 * 1024, // 50 MB
};

const CATEGORY_ALLOWED_MIME_PREFIXES: Record<R2StorageCategory, readonly string[]> = {
  'speaking-recordings': ['audio/', 'video/webm'],
  'audio-files': ['audio/', 'video/mp4', 'video/webm', 'video/quicktime'],
  'uploaded-media': ['audio/', 'video/mp4', 'video/webm', 'video/quicktime'],
  resources: ['application/json', 'text/plain', 'text/vtt', 'application/x-subrip'],
};

const BLOCKED_MIME_EXACT = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-msdownload',
  'application/x-sh',
]);

function cleanEnvValue(raw: string | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || R2_PLACEHOLDERS.has(trimmed)) {
    return null;
  }
  return trimmed;
}

export function scrubR2Secrets(rawMessage: string, config?: Partial<R2StorageConfig>): string {
  let cleaned = rawMessage
    .replace(/(AccessKeyId|SecretAccessKey|Signature|X-Amz-Credential|X-Amz-Signature)=([^\s&'"]+)/gi, '$1=[REDACTED]')
    .replace(/https:\/\/[a-f0-9]{16,}\.r2\.cloudflarestorage\.com/gi, 'https://[REDACTED].r2.cloudflarestorage.com');

  if (config?.accessKeyId) {
    cleaned = cleaned.split(config.accessKeyId).join('[REDACTED_KEY]');
  }
  if (config?.secretAccessKey) {
    cleaned = cleaned.split(config.secretAccessKey).join('[REDACTED_SECRET]');
  }
  if (config?.accountId) {
    cleaned = cleaned.split(config.accountId).join('[REDACTED_ACCOUNT]');
  }
  return cleaned;
}

export function loadR2Config(
  env: Record<string, string | undefined> = process.env
): R2StorageConfig {
  const accountId = cleanEnvValue(env.R2_ACCOUNT_ID);
  const accessKeyId = cleanEnvValue(env.R2_ACCESS_KEY_ID);
  const secretAccessKey = cleanEnvValue(env.R2_SECRET_ACCESS_KEY);
  const bucketName = cleanEnvValue(env.R2_BUCKET_NAME);
  const rawEndpoint = cleanEnvValue(env.R2_ENDPOINT);
  const region = cleanEnvValue(env.R2_REGION) || 'auto';

  const hasAnySignal = Boolean(accountId || accessKeyId || secretAccessKey || bucketName || rawEndpoint);
  if (!hasAnySignal) {
    return {
      configured: false,
      partialConfig: false,
      accountId: null,
      bucketName: null,
      endpoint: null,
      region,
      accessKeyId: null,
      secretAccessKey: null,
      configError: null,
    };
  }

  let endpoint = rawEndpoint;
  if (!endpoint && accountId) {
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(accountId)) {
      return {
        configured: false,
        partialConfig: true,
        accountId,
        bucketName,
        endpoint: null,
        region,
        accessKeyId,
        secretAccessKey,
        configError: 'R2_ACCOUNT_ID contains invalid characters.',
      };
    }
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  }

  const missing: string[] = [];
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!bucketName) missing.push('R2_BUCKET_NAME');
  if (!endpoint) missing.push('R2_ENDPOINT or R2_ACCOUNT_ID');

  if (missing.length > 0) {
    return {
      configured: false,
      partialConfig: true,
      accountId,
      bucketName,
      endpoint,
      region,
      accessKeyId,
      secretAccessKey,
      configError: `Incomplete Cloudflare R2 configuration. Missing: ${missing.join(', ')}.`,
    };
  }

  try {
    const parsed = new URL(endpoint!);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return {
        configured: false,
        partialConfig: true,
        accountId,
        bucketName,
        endpoint: null,
        region,
        accessKeyId,
        secretAccessKey,
        configError: 'R2_ENDPOINT must be a valid HTTPS URL without embedded credentials.',
      };
    }
    endpoint = parsed.origin;
  } catch {
    return {
      configured: false,
      partialConfig: true,
      accountId,
      bucketName,
      endpoint: null,
      region,
      accessKeyId,
      secretAccessKey,
      configError: 'R2_ENDPOINT is not a valid URL.',
    };
  }

  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucketName!)) {
    return {
      configured: false,
      partialConfig: true,
      accountId,
      bucketName,
      endpoint,
      region,
      accessKeyId,
      secretAccessKey,
      configError: 'R2_BUCKET_NAME must be a valid lowercase bucket identifier (3-63 chars).',
    };
  }

  return {
    configured: true,
    partialConfig: false,
    accountId,
    bucketName,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    configError: null,
  };
}

function sanitizeKeySegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return cleaned || fallback;
}

function normalizeExtension(fileName?: string, mimeType?: string): string {
  if (fileName) {
    const dotIdx = fileName.lastIndexOf('.');
    if (dotIdx > 0) {
      const ext = fileName.slice(dotIdx).toLowerCase();
      if (/^\.[a-z0-9]{1,8}$/.test(ext)) {
        return ext;
      }
    }
  }
  const normalizedMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  const mimeMap: Record<string, string> = {
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/mp4': '.m4a',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/flac': '.flac',
    'audio/webm': '.webm',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'application/json': '.json',
    'text/vtt': '.vtt',
    'text/plain': '.txt',
  };
  return mimeMap[normalizedMime] || '.bin';
}

export function buildUniqueR2ObjectKey(params: {
  userId: string;
  category: R2StorageCategory;
  recordId: string;
  fileName?: string;
  mimeType?: string;
}): string {
  const safeUser = sanitizeKeySegment(params.userId, 'user');
  const safeRecord = sanitizeKeySegment(params.recordId, 'rec');
  const ext = normalizeExtension(params.fileName, params.mimeType);
  const nonce = crypto.randomUUID();
  const key = `users/${safeUser}/${params.category}/${safeRecord}/${nonce}${ext}`;
  assertSafeObjectKey(key);
  return key;
}

export function assertSafeObjectKey(objectKey: string): void {
  if (typeof objectKey !== 'string' || !objectKey.trim()) {
    throw new Error('R2 object key must be a non-empty string.');
  }
  if (
    objectKey.startsWith('/') ||
    objectKey.endsWith('/') ||
    objectKey.includes('\\') ||
    objectKey.includes('..') ||
    objectKey.includes('//') ||
    /[\x00-\x1f\x7f]/.test(objectKey) ||
    objectKey.length > 512
  ) {
    throw new Error('Invalid R2 object key format.');
  }
  if (!/^[a-zA-Z0-9/._-]+$/.test(objectKey)) {
    throw new Error('R2 object key contains disallowed characters.');
  }
}

export function validateR2UploadInput(input: {
  category: R2StorageCategory;
  mimeType: string;
  sizeBytes: number;
}): string {
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    throw new Error('Cannot upload an empty file to R2 storage.');
  }
  const maxBytes = CATEGORY_MAX_BYTES[input.category];
  if (input.sizeBytes > maxBytes) {
    throw new Error(
      `File size (${input.sizeBytes} bytes) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit for ${input.category}.`
    );
  }

  const baseMime = (input.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!baseMime || BLOCKED_MIME_EXACT.has(baseMime)) {
    throw new Error(`Disallowed MIME type "${baseMime || 'unknown'}" for R2 storage.`);
  }

  const allowedPrefixes = CATEGORY_ALLOWED_MIME_PREFIXES[input.category];
  const isAllowed = allowedPrefixes.some((prefix) =>
    prefix.endsWith('/') ? baseMime.startsWith(prefix) : baseMime === prefix
  );
  if (!isAllowed) {
    throw new Error(`MIME type "${baseMime}" is not permitted for category "${input.category}".`);
  }

  return baseMime;
}

function isNotFoundS3Error(err: unknown): boolean {
  const errObj = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const status = errObj?.$metadata?.httpStatusCode;
  return (
    status === 404 ||
    errObj?.name === 'NotFound' ||
    errObj?.name === 'NoSuchKey' ||
    errObj?.Code === 'NotFound' ||
    errObj?.Code === 'NoSuchKey'
  );
}

export class R2StorageService {
  private readonly config: R2StorageConfig;
  private client: R2ClientLike | null;

  constructor(config: R2StorageConfig = loadR2Config(), injectedClient?: R2ClientLike) {
    this.config = config;
    this.client = injectedClient ?? null;
  }

  isConfigured(): boolean {
    return this.config.configured && !this.config.configError;
  }

  getConfigSummary(): Omit<R2StorageConfig, 'accessKeyId' | 'secretAccessKey' | 'accountId' | 'endpoint'> & {
    endpointConfigured: boolean;
  } {
    return {
      configured: this.config.configured,
      partialConfig: this.config.partialConfig,
      bucketName: this.config.bucketName,
      endpointConfigured: Boolean(this.config.endpoint),
      region: this.config.region,
      configError: this.config.configError,
    };
  }

  private getClient(): { client: R2ClientLike; bucket: string } {
    if (!this.isConfigured() || !this.config.bucketName || !this.config.endpoint) {
      throw new Error(this.config.configError || 'Cloudflare R2 storage is not configured.');
    }
    let activeClient = this.client;
    if (!activeClient) {
      activeClient = new S3Client({
        region: this.config.region || 'auto',
        endpoint: this.config.endpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId: this.config.accessKeyId!,
          secretAccessKey: this.config.secretAccessKey!,
        },
      });
      this.client = activeClient;
    }
    return { client: activeClient, bucket: this.config.bucketName };
  }

  async uploadObject(input: R2UploadInput): Promise<R2UploadResult> {
    assertSafeObjectKey(input.objectKey);
    const buffer = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body);
    const normalizedMime = validateR2UploadInput({
      category: input.category,
      mimeType: input.mimeType,
      sizeBytes: buffer.byteLength,
    });

    const sha256Checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    const { client, bucket } = this.getClient();

    try {
      const putResult = (await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.objectKey,
          Body: buffer,
          ContentType: normalizedMime,
          ContentLength: buffer.byteLength,
          ...(input.allowOverwrite ? {} : { IfNoneMatch: '*' }),
          Metadata: {
            ...(input.metadata || {}),
            sha256: sha256Checksum,
            category: input.category,
          },
        })
      )) as { ETag?: string };

      const etag = typeof putResult?.ETag === 'string' ? putResult.ETag.replace(/^"|"$/g, '') : null;

      return {
        bucket,
        objectKey: input.objectKey,
        sizeBytes: buffer.byteLength,
        mimeType: normalizedMime,
        sha256Checksum,
        etag,
      };
    } catch (err) {
      // Best-effort cleanup if a partial/corrupted state occurred on non-conflict errors
      const errObj = err as { $metadata?: { httpStatusCode?: number }; name?: string };
      const isConflict =
        errObj?.$metadata?.httpStatusCode === 412 || errObj?.name === 'PreconditionFailed';
      if (!isConflict) {
        await this.deleteObject(input.objectKey).catch(() => {});
      }
      if (isConflict) {
        throw new Error('R2 object key already exists; refusing to overwrite existing media object.');
      }
      throw new Error(scrubR2Secrets(err instanceof Error ? err.message : String(err), this.config));
    }
  }

  async headObject(objectKey: string): Promise<R2HeadResult> {
    assertSafeObjectKey(objectKey);
    const { client, bucket } = this.getClient();
    try {
      const res = (await client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: objectKey,
        })
      )) as {
        ContentLength?: number;
        ContentType?: string;
        ETag?: string;
        LastModified?: Date;
        Metadata?: Record<string, string>;
      };

      return {
        exists: true,
        sizeBytes: typeof res.ContentLength === 'number' ? res.ContentLength : null,
        mimeType: res.ContentType ?? null,
        etag: typeof res.ETag === 'string' ? res.ETag.replace(/^"|"$/g, '') : null,
        sha256Checksum: res.Metadata?.sha256 ?? null,
        lastModified: res.LastModified ?? null,
      };
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return {
          exists: false,
          sizeBytes: null,
          mimeType: null,
          etag: null,
          sha256Checksum: null,
          lastModified: null,
        };
      }
      throw new Error(scrubR2Secrets(err instanceof Error ? err.message : String(err), this.config));
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    const head = await this.headObject(objectKey);
    return head.exists;
  }

  async getObjectStream(objectKey: string): Promise<R2DownloadStreamResult> {
    assertSafeObjectKey(objectKey);
    const { client, bucket } = this.getClient();
    try {
      const res = (await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: objectKey,
        })
      )) as {
        Body?: Readable;
        ContentLength?: number;
        ContentType?: string;
        ETag?: string;
        Metadata?: Record<string, string>;
      };

      if (!res.Body) {
        throw new Error('R2 object response contained no body stream.');
      }

      return {
        stream: res.Body,
        sizeBytes: typeof res.ContentLength === 'number' ? res.ContentLength : null,
        mimeType: res.ContentType ?? null,
        etag: typeof res.ETag === 'string' ? res.ETag.replace(/^"|"$/g, '') : null,
        sha256Checksum: res.Metadata?.sha256 ?? null,
      };
    } catch (err) {
      throw new Error(scrubR2Secrets(err instanceof Error ? err.message : String(err), this.config));
    }
  }

  async downloadObjectBuffer(objectKey: string): Promise<{
    buffer: Buffer;
    mimeType: string | null;
    etag: string | null;
    sha256Checksum: string | null;
  }> {
    const { stream, mimeType, etag, sha256Checksum } = await this.getObjectStream(objectKey);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    if (sha256Checksum) {
      const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actualHash !== sha256Checksum) {
        throw new Error('Downloaded R2 object failed SHA-256 integrity verification.');
      }
    }
    return { buffer, mimeType, etag, sha256Checksum };
  }

  async deleteObject(objectKey: string): Promise<void> {
    assertSafeObjectKey(objectKey);
    const { client, bucket } = this.getClient();
    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: objectKey,
        })
      );
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return;
      }
      throw new Error(scrubR2Secrets(err instanceof Error ? err.message : String(err), this.config));
    }
  }

  async checkHealth(isProduction = false): Promise<R2HealthStatus> {
    if (this.config.configError) {
      return {
        configured: false,
        reachable: false,
        bucketAccessible: false,
        region: this.config.region,
        privateBucketOnly: null,
        error: this.config.configError,
      };
    }

    if (!this.config.configured) {
      return {
        configured: false,
        reachable: false,
        bucketAccessible: false,
        region: this.config.region,
        privateBucketOnly: null,
        error: null,
      };
    }

    try {
      const { client, bucket } = this.getClient();
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
      return {
        configured: true,
        reachable: true,
        bucketAccessible: true,
        region: this.config.region,
        // HeadBucket verifies credentials and reachability, not public-access policy.
        privateBucketOnly: null,
        error: null,
      };
    } catch (err) {
      const scrubbed = scrubR2Secrets(
        err instanceof Error ? err.message : String(err),
        this.config
      );
      return {
        configured: true,
        reachable: false,
        bucketAccessible: false,
        region: this.config.region,
        privateBucketOnly: null,
        error: buildSafePublicError(scrubbed, 'Cloudflare R2 bucket check failed.', isProduction),
      };
    }
  }

  destroy(): void {
    if (this.client?.destroy) {
      try {
        this.client.destroy();
      } catch {
        // Ignore client destroy errors
      }
    }
    this.client = null;
  }
}

let sharedR2Service: R2StorageService | null = null;

export function getSharedR2Storage(): R2StorageService {
  if (!sharedR2Service) {
    sharedR2Service = new R2StorageService(loadR2Config());
  }
  return sharedR2Service;
}

export function closeSharedR2Storage(): void {
  if (sharedR2Service) {
    sharedR2Service.destroy();
    sharedR2Service = null;
  }
}
