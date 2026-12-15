import crypto from 'crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty123',
  'admin123',
  'letmein1',
  'welcome1',
  'nihongo123',
]);

// Precomputed dummy hash used during unknown-email login attempts to reduce timing discrepancy
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$4f8b92e9f87c25a2ec6c54251f9c2c66d5e64f5fa82a5ed8c7fa15b09238e0dc6b1c3b735eb2312a460b0f1b50c3f6cc8d1f185966a35f9c600b0f642c7e3b92';

function scryptAsync(password: string, saltHex: string, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      Buffer.from(saltHex, 'hex'),
      SCRYPT_KEYLEN,
      { N: n, r, p, maxmem: 64 * 1024 * 1024 },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const saltHex = crypto.randomBytes(SALT_BYTES).toString('hex');
  const derived = await scryptAsync(password, saltHex, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltHex}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string | null | undefined): Promise<boolean> {
  if (!storedHash || typeof storedHash !== 'string') {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    !/^[a-f0-9]+$/i.test(saltHex) ||
    !/^[a-f0-9]+$/i.test(expectedHex)
  ) {
    return false;
  }

  const derived = await scryptAsync(password, saltHex, n, r, p);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

export function generateSessionToken(): string {
  return `ns_sess_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized)) return null;
  return normalized;
}

export function validatePasswordStrength(raw: unknown): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password is required.' };
  }
  if (raw.length < 8) {
    return { ok: false, error: 'Password must be at least 8 characters long.' };
  }
  if (raw.length > 128) {
    return { ok: false, error: 'Password cannot exceed 128 characters.' };
  }
  if (!raw.trim()) {
    return { ok: false, error: 'Password cannot be blank spaces.' };
  }
  if (COMMON_WEAK_PASSWORDS.has(raw.trim().toLowerCase())) {
    return { ok: false, error: 'Please choose a stronger, less common password.' };
  }
  const hasLetter = /[a-zA-Z]/.test(raw);
  const hasDigitOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(raw);
  if (!hasLetter || !hasDigitOrSymbol) {
    return {
      ok: false,
      error: 'Password must include at least one letter and one number or symbol.',
    };
  }
  return { ok: true, password: raw };
}

export function normalizeDisplayName(raw: unknown, fallbackEmail?: string): { ok: true; displayName: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    if (fallbackEmail) {
      const localPart = fallbackEmail.split('@')[0] || 'Learner';
      return { ok: true, displayName: localPart.slice(0, 40) };
    }
    return { ok: false, error: 'Display name is required.' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Display name must be plain text.' };
  }
  const trimmed = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (trimmed.length < 1 || trimmed.length > 60) {
    return { ok: false, error: 'Display name must be between 1 and 60 characters.' };
  }
  return { ok: true, displayName: trimmed };
}

export function normalizeDeviceName(raw: unknown, userAgent?: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (cleaned.length >= 2 && cleaned.length <= 80) {
      return cleaned;
    }
  }
  const ua = (userAgent || '').toLowerCase();
  if (ua.includes('android')) return 'Android Browser';
  if (ua.includes('iphone') || ua.includes('ipad')) return 'iOS Browser';
  if (ua.includes('macintosh') || ua.includes('mac os')) return 'Mac Browser';
  if (ua.includes('windows')) return 'Windows Browser';
  if (ua.includes('linux')) return 'Linux Browser';
  return 'Web Browser';
}

export function detectDevicePlatform(
  rawPlatform: unknown,
  userAgent?: string
): 'web-desktop' | 'web-android' | 'web-ios' | 'web-other' | 'unknown' {
  if (
    rawPlatform === 'web-desktop' ||
    rawPlatform === 'web-android' ||
    rawPlatform === 'web-ios' ||
    rawPlatform === 'web-other'
  ) {
    return rawPlatform;
  }
  const ua = (userAgent || '').toLowerCase();
  if (ua.includes('android')) return 'web-android';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ipod')) return 'web-ios';
  if (ua.includes('windows') || ua.includes('macintosh') || ua.includes('linux') || ua.includes('x11')) {
    return 'web-desktop';
  }
  return ua ? 'web-other' : 'unknown';
}
