const DIAGNOSTIC_PREFIX = "[auth-registration]";
const REDACTED = "[REDACTED]";

const SENSITIVE_FIELD_PATTERN =
  /\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|session(?:[_-]?id)?|email|e-mail|display[_-]?name|user(?:[_-]?id)?|connection[\s_-]*string|database[\s_-]*url|host|server|user|uid|database|dbname|port|bind|private[_-]?key|certificate|cert|sql|statement|params?|parameters?|key)\b\s*[:=][^\n]*/gi;
const UNSAFE_DIAGNOSTIC_PATTERNS: RegExp[] = [
  /postgres(?:ql)?:\/\//i,
  /-----BEGIN/i,
  /\bBearer\s+(?!\[REDACTED\])/i,
  /\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|cookie)\b/i,
  /\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|session(?:[_-]?id)?|email|e-mail|display[_-]?name|user(?:[_-]?id)?|connection[\s_-]*string|database[\s_-]*url|host|server|user|uid|database|dbname|port|bind|private[_-]?key|certificate|cert|sql|statement|params?|parameters?|key)\b\s*[:=]/i,
  /\$\d+\s*=/,
  /\bvalues\s*\(/i,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+/i,
  /[A-Za-z]:[\\/]/,
  /\/(?:home|Users|root|tmp|var|app|usr|etc|opt|private)(?:\/|\b)/i,
];

function sanitizeDiagnosticText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length === 0) return null;

  // Remove certificate material before handling individual lines. SQL detail and
  // parameter lines are omitted because PostgreSQL may include bound values there.
  const withoutCertificates = value.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    "[REDACTED_CERTIFICATE]",
  );
  const safeLines = withoutCertificates.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (/^(?:detail|hint|where|context|parameters|query)\s*:/i.test(trimmed)) {
      return [];
    }
    if (
      /\$\d+\s*=/.test(line) ||
      /\bvalues\s*\(/i.test(line) ||
      /\bkey\s*\([^)]*\)\s*=/i.test(line) ||
      /\b[a-z][a-z0-9+.-]*:\/\//i.test(line) ||
      /^\s*(?:select|insert|update|delete|with)\b/i.test(line) ||
      /\b(?:insert|update|delete)\b[^\n]*\b(?:into|set|from)\b/i.test(line)
    ) {
      return ["[REDACTED_SQL]"];
    }
    return [line];
  });

  const sanitized = safeLines
    .join("\n")
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "[REDACTED_URL]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+/gi, "[REDACTED_EMAIL]")
    .replace(SENSITIVE_FIELD_PATTERN, "[REDACTED_SENSITIVE_FIELD]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:usr|sess|job|media)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_ID]")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
      "[REDACTED_ID]",
    )
    .replace(/[A-Za-z]:[\\/][^\s'"]+/g, "[REDACTED_PATH]")
    .replace(/\/(?:home|Users|root|tmp|var|app|usr|etc|opt|private)(?:\/[^\s'"]*)?/g, "[REDACTED_PATH]")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");

  // If an unfamiliar sensitive representation survives the targeted redactions,
  // fail closed for this diagnostic field rather than risking a disclosure.
  if (UNSAFE_DIAGNOSTIC_PATTERNS.some((pattern) => pattern.test(sanitized))) {
    return REDACTED;
  }
  return sanitized.trim().slice(0, maxLength) || null;
}

function sanitizeDiagnosticStack(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const safeLines = value.split(/\r?\n/).slice(0, 60).map((line) => {
    const pathRedacted = line
      .replace(/[A-Za-z]:[\\/][^\s'")]+/g, "[REDACTED_PATH]")
      .replace(/\/(?:home|Users|root|tmp|var|app|usr|etc|opt|private)(?:\/[^\s'")]*)*/g, "[REDACTED_PATH]");
    return sanitizeDiagnosticText(pathRedacted, 1_000) ?? "";
  });
  return safeLines.join("\n").slice(0, 4_000) || null;
}

function readErrorField(error: unknown, field: string): unknown {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) {
    return undefined;
  }
  try {
    return (error as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

function safeErrorName(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value)
    ? value
    : "Error";
}

function safeErrorCode(value: unknown): string | null {
  return typeof value === "string" && /^[0-9A-Z]{5}$/i.test(value)
    ? value.toUpperCase()
    : null;
}

function safeRequestId(request: unknown): string | null {
  const value = readErrorField(request, "requestId");
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ? value
    : null;
}

export function createRegistrationDiagnosticEntry(
  request: unknown,
  error: unknown,
): {
  requestId: string | null;
  errorName: string;
  code: string | null;
  message: string;
  stack: string | null;
} {
  const rawMessage = typeof error === "string" ? error : readErrorField(error, "message");
  return {
    requestId: safeRequestId(request),
    errorName: safeErrorName(readErrorField(error, "name")),
    code: safeErrorCode(readErrorField(error, "code")),
    message: sanitizeDiagnosticText(rawMessage, 1_000) ?? "[UNAVAILABLE]",
    stack: sanitizeDiagnosticStack(readErrorField(error, "stack")),
  };
}

export type AuthDiagnosticOperation = "register" | "login";

export function logAuthDiagnostic(
  request: unknown,
  error: unknown,
  isProduction: boolean,
  operation: AuthDiagnosticOperation,
): void {
  const developmentDiagnostic =
    !isProduction && process.env.DEPLOYMENT_ENV === "development";
  const productionOptIn =
    isProduction &&
    process.env.DEPLOYMENT_ENV === "production" &&
    process.env.AUTH_DIAGNOSTIC_LOGGING === "1";
  if (!developmentDiagnostic && !productionOptIn) return;
  try {
    const entry = createRegistrationDiagnosticEntry(request, error);
    const route = `/api/auth/${operation}`;
    const prefix = operation === "register" ? DIAGNOSTIC_PREFIX : "[auth-login]";
    console.error(
      `${prefix} ${JSON.stringify({ ...entry, route, operation })}`,
    );
  } catch {
    // Diagnostics must never change the authentication response or throw from the catch.
  }
}

export function logRegistrationDiagnostic(
  request: unknown,
  error: unknown,
  isProduction: boolean,
): void {
  logAuthDiagnostic(request, error, isProduction, "register");
}
