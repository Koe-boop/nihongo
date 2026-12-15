import crypto from 'crypto';
import type { PostgresDatabase } from '../db/postgres.ts';

export type AuthStorageBackend = 'postgresql' | 'memory-preview';

export interface AuthUserRecord {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string | null;
  status: 'active' | 'disabled' | 'pending_deletion';
  createdAt: string;
  updatedAt: string;
}

export interface PublicAuthUser {
  id: string;
  email: string;
  displayName: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionSummary {
  id: string;
  userId: string;
  deviceId: string | null;
  deviceName: string;
  platform: string;
  expiresAt: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface LookedUpSession {
  status: 'valid' | 'expired' | 'revoked' | 'not_found';
  session?: AuthSessionSummary;
  user?: PublicAuthUser;
}

export interface UserCloudOverview {
  userId: string;
  storageBackend: AuthStorageBackend;
  counts: {
    learningMaterials: number;
    vocabulary: number;
    audioFiles: number;
    speakingRecordings: number;
    activeSessions: number;
  };
}

export interface AuthRepository {
  readonly backendName: AuthStorageBackend;
  createUser(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<AuthUserRecord>;
  findUserByEmail(email: string): Promise<AuthUserRecord | null>;
  findUserById(userId: string): Promise<AuthUserRecord | null>;
  updateDisplayName(userId: string, displayName: string): Promise<PublicAuthUser | null>;
  updatePasswordHash(
    userId: string,
    passwordHash: string,
    keepSessionId?: string
  ): Promise<void>;
  createSessionAndDevice(input: {
    userId: string;
    deviceName: string;
    platform: 'web-desktop' | 'web-android' | 'web-ios' | 'web-other' | 'unknown';
    userAgent: string | null;
    ipAddress: string | null;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionSummary>;
  findSessionByTokenHash(tokenHash: string): Promise<LookedUpSession>;
  touchSession(sessionId: string, deviceId: string | null): Promise<void>;
  revokeSessionById(
    sessionId: string,
    actorUserId: string
  ): Promise<'revoked' | 'not_found' | 'forbidden'>;
  revokeSessionByTokenHash(tokenHash: string): Promise<void>;
  listUserSessions(userId: string): Promise<AuthSessionSummary[]>;
  getUserCloudOverview(userId: string): Promise<UserCloudOverview>;
}

export function toPublicAuthUser(user: AuthUserRecord): PublicAuthUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return new Date(val).toISOString();
  return new Date().toISOString();
}

export class PostgresAuthRepository implements AuthRepository {
  readonly backendName: AuthStorageBackend = 'postgresql';
  private readonly db: PostgresDatabase;

  constructor(db: PostgresDatabase) {
    this.db = db;
  }

  async createUser(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<AuthUserRecord> {
    const userId = `usr_${crypto.randomUUID()}`;
    const res = await this.db.query<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string | null;
      status: AuthUserRecord['status'];
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO user_profiles (
         id, email, display_name, auth_provider, password_hash, password_updated_at, status
       ) VALUES ($1, $2, $3, 'local-password', $4, NOW(), 'active')
       RETURNING id, email, display_name, password_hash, status, created_at, updated_at`,
      [userId, input.email, input.displayName, input.passwordHash]
    );
    const row = res.rows[0];
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      status: row.status,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const res = await this.db.query<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string | null;
      status: AuthUserRecord['status'];
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, email, display_name, password_hash, status, created_at, updated_at
       FROM user_profiles
       WHERE LOWER(email) = LOWER($1)
       LIMIT 1`,
      [email]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      status: row.status,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async findUserById(userId: string): Promise<AuthUserRecord | null> {
    const res = await this.db.query<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string | null;
      status: AuthUserRecord['status'];
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, email, display_name, password_hash, status, created_at, updated_at
       FROM user_profiles
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      status: row.status,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async updateDisplayName(userId: string, displayName: string): Promise<PublicAuthUser | null> {
    const res = await this.db.query<{
      id: string;
      email: string;
      display_name: string;
      status: AuthUserRecord['status'];
      created_at: Date;
      updated_at: Date;
    }>(
      `UPDATE user_profiles
       SET display_name = $2, updated_at = NOW()
       WHERE id = $1 AND status = 'active'
       RETURNING id, email, display_name, status, created_at, updated_at`,
      [userId, displayName]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      status: row.status,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async updatePasswordHash(
    userId: string,
    passwordHash: string,
    keepSessionId?: string
  ): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE user_profiles
         SET password_hash = $2, password_updated_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [userId, passwordHash]
      );
      if (keepSessionId) {
        await tx.query(
          `UPDATE auth_sessions
           SET revoked_at = NOW()
           WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
          [userId, keepSessionId]
        );
      }
    });
  }

  async createSessionAndDevice(input: {
    userId: string;
    deviceName: string;
    platform: 'web-desktop' | 'web-android' | 'web-ios' | 'web-other' | 'unknown';
    userAgent: string | null;
    ipAddress: string | null;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionSummary> {
    const deviceId = `dev_${crypto.randomUUID()}`;
    const sessionId = `sess_${crypto.randomUUID()}`;

    return this.db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO devices (id, user_id, device_name, platform, user_agent, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [deviceId, input.userId, input.deviceName, input.platform, input.userAgent]
      );

      const res = await tx.query<{
        id: string;
        user_id: string;
        device_id: string | null;
        expires_at: Date;
        last_active_at: Date;
        created_at: Date;
      }>(
        `INSERT INTO auth_sessions (
           id, user_id, device_id, token_hash, expires_at, last_active_at, user_agent, ip_address
         ) VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)
         RETURNING id, user_id, device_id, expires_at, last_active_at, created_at`,
        [
          sessionId,
          input.userId,
          deviceId,
          input.tokenHash,
          input.expiresAt.toISOString(),
          input.userAgent,
          input.ipAddress,
        ]
      );
      const row = res.rows[0];
      return {
        id: row.id,
        userId: row.user_id,
        deviceId: row.device_id,
        deviceName: input.deviceName,
        platform: input.platform,
        expiresAt: toIso(row.expires_at),
        lastActiveAt: toIso(row.last_active_at),
        createdAt: toIso(row.created_at),
      };
    });
  }

  async findSessionByTokenHash(tokenHash: string): Promise<LookedUpSession> {
    const res = await this.db.query<{
      session_id: string;
      user_id: string;
      device_id: string | null;
      expires_at: Date;
      last_active_at: Date;
      revoked_at: Date | null;
      session_created_at: Date;
      email: string;
      display_name: string;
      status: AuthUserRecord['status'];
      user_created_at: Date;
      user_updated_at: Date;
      device_name: string | null;
      platform: string | null;
    }>(
      `SELECT
         s.id AS session_id,
         s.user_id,
         s.device_id,
         s.expires_at,
         s.last_active_at,
         s.revoked_at,
         s.created_at AS session_created_at,
         u.email,
         u.display_name,
         u.status,
         u.created_at AS user_created_at,
         u.updated_at AS user_updated_at,
         d.device_name,
         d.platform
       FROM auth_sessions s
       INNER JOIN user_profiles u ON u.id = s.user_id
       LEFT JOIN devices d ON d.id = s.device_id
       WHERE s.token_hash = $1
       LIMIT 1`,
      [tokenHash]
    );

    const row = res.rows[0];
    if (!row) {
      return { status: 'not_found' };
    }
    if (row.revoked_at || row.status !== 'active') {
      return { status: 'revoked' };
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return { status: 'expired' };
    }

    return {
      status: 'valid',
      session: {
        id: row.session_id,
        userId: row.user_id,
        deviceId: row.device_id,
        deviceName: row.device_name || 'Web Browser',
        platform: row.platform || 'unknown',
        expiresAt: toIso(row.expires_at),
        lastActiveAt: toIso(row.last_active_at),
        createdAt: toIso(row.session_created_at),
      },
      user: {
        id: row.user_id,
        email: row.email,
        displayName: row.display_name,
        status: row.status,
        createdAt: toIso(row.user_created_at),
        updatedAt: toIso(row.user_updated_at),
      },
    };
  }

  async touchSession(sessionId: string, deviceId: string | null): Promise<void> {
    await this.db.query(
      `UPDATE auth_sessions SET last_active_at = NOW() WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId]
    );
    if (deviceId) {
      await this.db.query(`UPDATE devices SET last_seen_at = NOW() WHERE id = $1`, [deviceId]);
    }
  }

  async revokeSessionById(
    sessionId: string,
    actorUserId: string
  ): Promise<'revoked' | 'not_found' | 'forbidden'> {
    const existing = await this.db.query<{ user_id: string; revoked_at: Date | null }>(
      `SELECT user_id, revoked_at FROM auth_sessions WHERE id = $1 LIMIT 1`,
      [sessionId]
    );
    const row = existing.rows[0];
    if (!row) return 'not_found';
    if (row.user_id !== actorUserId) return 'forbidden';
    if (!row.revoked_at) {
      await this.db.query(
        `UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2`,
        [sessionId, actorUserId]
      );
    }
    return 'revoked';
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<void> {
    await this.db.query(
      `UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash]
    );
  }

  async listUserSessions(userId: string): Promise<AuthSessionSummary[]> {
    const res = await this.db.query<{
      id: string;
      user_id: string;
      device_id: string | null;
      expires_at: Date;
      last_active_at: Date;
      created_at: Date;
      device_name: string | null;
      platform: string | null;
    }>(
      `SELECT
         s.id,
         s.user_id,
         s.device_id,
         s.expires_at,
         s.last_active_at,
         s.created_at,
         d.device_name,
         d.platform
       FROM auth_sessions s
       LEFT JOIN devices d ON d.id = s.device_id
       WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()
       ORDER BY s.last_active_at DESC`,
      [userId]
    );
    return res.rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      deviceId: row.device_id,
      deviceName: row.device_name || 'Web Browser',
      platform: row.platform || 'unknown',
      expiresAt: toIso(row.expires_at),
      lastActiveAt: toIso(row.last_active_at),
      createdAt: toIso(row.created_at),
    }));
  }

  async getUserCloudOverview(userId: string): Promise<UserCloudOverview> {
    const res = await this.db.query<{
      materials_count: string;
      vocab_count: string;
      audio_count: string;
      recordings_count: string;
      sessions_count: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM learning_materials WHERE user_id = $1 AND deleted_at IS NULL) AS materials_count,
         (SELECT COUNT(*) FROM vocabulary WHERE user_id = $1 AND deleted_at IS NULL) AS vocab_count,
         (SELECT COUNT(*) FROM audio_files WHERE user_id = $1 AND deleted_at IS NULL) AS audio_count,
         (SELECT COUNT(*) FROM speaking_recordings WHERE user_id = $1 AND deleted_at IS NULL) AS recordings_count,
         (SELECT COUNT(*) FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()) AS sessions_count`,
      [userId]
    );
    const row = res.rows[0];
    return {
      userId,
      storageBackend: this.backendName,
      counts: {
        learningMaterials: Number(row?.materials_count ?? 0),
        vocabulary: Number(row?.vocab_count ?? 0),
        audioFiles: Number(row?.audio_count ?? 0),
        speakingRecordings: Number(row?.recordings_count ?? 0),
        activeSessions: Number(row?.sessions_count ?? 0),
      },
    };
  }
}

interface StoredMemorySession {
  id: string;
  userId: string;
  deviceId: string | null;
  deviceName: string;
  platform: string;
  tokenHash: string;
  expiresAtMs: number;
  lastActiveAt: string;
  revokedAt: string | null;
  createdAt: string;
}

/**
 * Ephemeral server-memory repository used ONLY in non-production local preview
 * or unit tests when DATABASE_URL is not yet configured.
 */
export class InMemoryAuthRepository implements AuthRepository {
  readonly backendName: AuthStorageBackend = 'memory-preview';
  private readonly usersById = new Map<string, AuthUserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsById = new Map<string, StoredMemorySession>();
  private readonly sessionIdByTokenHash = new Map<string, string>();

  async createUser(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<AuthUserRecord> {
    const normalized = input.email.toLowerCase();
    if (this.userIdByEmail.has(normalized)) {
      const err = new Error('Duplicate email') as Error & { code?: string };
      err.code = '23505';
      throw err;
    }
    const now = new Date().toISOString();
    const record: AuthUserRecord = {
      id: `usr_${crypto.randomUUID()}`,
      email: normalized,
      displayName: input.displayName,
      passwordHash: input.passwordHash,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.usersById.set(record.id, record);
    this.userIdByEmail.set(normalized, record.id);
    return { ...record };
  }

  async findUserByEmail(email: string): Promise<AuthUserRecord | null> {
    const id = this.userIdByEmail.get(email.toLowerCase());
    if (!id) return null;
    const found = this.usersById.get(id);
    return found ? { ...found } : null;
  }

  async findUserById(userId: string): Promise<AuthUserRecord | null> {
    const found = this.usersById.get(userId);
    return found ? { ...found } : null;
  }

  async updateDisplayName(userId: string, displayName: string): Promise<PublicAuthUser | null> {
    const user = this.usersById.get(userId);
    if (!user || user.status !== 'active') return null;
    user.displayName = displayName;
    user.updatedAt = new Date().toISOString();
    return toPublicAuthUser(user);
  }

  async updatePasswordHash(
    userId: string,
    passwordHash: string,
    keepSessionId?: string
  ): Promise<void> {
    const user = this.usersById.get(userId);
    if (!user) return;
    user.passwordHash = passwordHash;
    user.updatedAt = new Date().toISOString();
    if (keepSessionId) {
      const now = new Date().toISOString();
      for (const sess of this.sessionsById.values()) {
        if (sess.userId === userId && sess.id !== keepSessionId && !sess.revokedAt) {
          sess.revokedAt = now;
        }
      }
    }
  }

  async createSessionAndDevice(input: {
    userId: string;
    deviceName: string;
    platform: 'web-desktop' | 'web-android' | 'web-ios' | 'web-other' | 'unknown';
    userAgent: string | null;
    ipAddress: string | null;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionSummary> {
    const now = new Date().toISOString();
    const session: StoredMemorySession = {
      id: `sess_${crypto.randomUUID()}`,
      userId: input.userId,
      deviceId: `dev_${crypto.randomUUID()}`,
      deviceName: input.deviceName,
      platform: input.platform,
      tokenHash: input.tokenHash,
      expiresAtMs: input.expiresAt.getTime(),
      lastActiveAt: now,
      revokedAt: null,
      createdAt: now,
    };
    this.sessionsById.set(session.id, session);
    this.sessionIdByTokenHash.set(input.tokenHash, session.id);
    return {
      id: session.id,
      userId: session.userId,
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      platform: session.platform,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      lastActiveAt: session.lastActiveAt,
      createdAt: session.createdAt,
    };
  }

  async findSessionByTokenHash(tokenHash: string): Promise<LookedUpSession> {
    const sessionId = this.sessionIdByTokenHash.get(tokenHash);
    if (!sessionId) return { status: 'not_found' };
    const sess = this.sessionsById.get(sessionId);
    if (!sess) return { status: 'not_found' };
    const user = this.usersById.get(sess.userId);
    if (!user || sess.revokedAt || user.status !== 'active') {
      return { status: 'revoked' };
    }
    if (sess.expiresAtMs <= Date.now()) {
      return { status: 'expired' };
    }
    return {
      status: 'valid',
      session: {
        id: sess.id,
        userId: sess.userId,
        deviceId: sess.deviceId,
        deviceName: sess.deviceName,
        platform: sess.platform,
        expiresAt: new Date(sess.expiresAtMs).toISOString(),
        lastActiveAt: sess.lastActiveAt,
        createdAt: sess.createdAt,
      },
      user: toPublicAuthUser(user),
    };
  }

  async touchSession(sessionId: string): Promise<void> {
    const sess = this.sessionsById.get(sessionId);
    if (sess && !sess.revokedAt) {
      sess.lastActiveAt = new Date().toISOString();
    }
  }

  async revokeSessionById(
    sessionId: string,
    actorUserId: string
  ): Promise<'revoked' | 'not_found' | 'forbidden'> {
    const sess = this.sessionsById.get(sessionId);
    if (!sess) return 'not_found';
    if (sess.userId !== actorUserId) return 'forbidden';
    if (!sess.revokedAt) {
      sess.revokedAt = new Date().toISOString();
    }
    return 'revoked';
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<void> {
    const sessionId = this.sessionIdByTokenHash.get(tokenHash);
    if (!sessionId) return;
    const sess = this.sessionsById.get(sessionId);
    if (sess && !sess.revokedAt) {
      sess.revokedAt = new Date().toISOString();
    }
  }

  async listUserSessions(userId: string): Promise<AuthSessionSummary[]> {
    const nowMs = Date.now();
    const list: AuthSessionSummary[] = [];
    for (const sess of this.sessionsById.values()) {
      if (sess.userId === userId && !sess.revokedAt && sess.expiresAtMs > nowMs) {
        list.push({
          id: sess.id,
          userId: sess.userId,
          deviceId: sess.deviceId,
          deviceName: sess.deviceName,
          platform: sess.platform,
          expiresAt: new Date(sess.expiresAtMs).toISOString(),
          lastActiveAt: sess.lastActiveAt,
          createdAt: sess.createdAt,
        });
      }
    }
    list.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    return list;
  }

  async getUserCloudOverview(userId: string): Promise<UserCloudOverview> {
    const activeSessions = (await this.listUserSessions(userId)).length;
    return {
      userId,
      storageBackend: this.backendName,
      counts: {
        learningMaterials: 0,
        vocabulary: 0,
        audioFiles: 0,
        speakingRecordings: 0,
        activeSessions,
      },
    };
  }
}
