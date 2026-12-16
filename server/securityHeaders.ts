/**
 * Initial production CSP in Report-Only mode. Hosts below come from confirmed
 * app dependencies: Google Fonts in index.html and YouTube/TikTok embeds.
 * Keep this report-only until real deployment reports confirm all origins.
 */
export function buildContentSecurityPolicyReportOnly(): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "script-src 'self' https://www.youtube.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://i.ytimg.com https://img.youtube.com",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "frame-src 'self' https://www.youtube.com https://www.tiktok.com",
    "frame-ancestors 'self'",
  ].join('; ');
}
