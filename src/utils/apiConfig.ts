/**
 * Frontend API & WebSocket Endpoint Resolver
 *
 * Uses relative same-origin paths by default when served alongside Express.
 * When frontend and backend are hosted separately in production, set
 * VITE_API_BASE_URL (e.g., https://api.nihongo-studio.example.com) at build time.
 */

export function normalizeApiBaseUrl(rawBaseUrl: string | undefined | null): string {
  if (!rawBaseUrl || typeof rawBaseUrl !== 'string') return '';
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function getConfiguredApiBaseUrl(): string {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  return normalizeApiBaseUrl(metaEnv?.VITE_API_BASE_URL);
}

export function getApiUrl(endpointPath: string, baseUrlOverride?: string): string {
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const base =
    baseUrlOverride !== undefined
      ? normalizeApiBaseUrl(baseUrlOverride)
      : getConfiguredApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function getWebSocketUrl(
  wsPath: string,
  options?: {
    apiBaseUrl?: string;
    locationProtocol?: string;
    locationHost?: string;
  }
): string {
  const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const base =
    options?.apiBaseUrl !== undefined
      ? normalizeApiBaseUrl(options.apiBaseUrl)
      : getConfiguredApiBaseUrl();

  if (base) {
    const parsed = new URL(base);
    const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return `${wsProtocol}//${parsed.host}${basePath}${normalizedPath}`;
  }

  const protocol =
    options?.locationProtocol ??
    (typeof window !== 'undefined' ? window.location.protocol : 'http:');
  const host =
    options?.locationHost ??
    (typeof window !== 'undefined' ? window.location.host : '');

  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  return host ? `${wsProtocol}//${host}${normalizedPath}` : normalizedPath;
}
