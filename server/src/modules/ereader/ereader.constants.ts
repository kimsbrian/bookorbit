import { randomBytes } from 'crypto';

export const EREADER_PAIR_SECRET_PURPOSE = 'ereader:v1:pair_secret';
export const EREADER_SESSION_TOKEN_PURPOSE = 'ereader:v1:session_token';
export const EREADER_SESSION_CSRF_PURPOSE = 'ereader:v1:session_csrf';
export const EREADER_PAIR_CSRF_PURPOSE = 'ereader:v1:pair_csrf';

export const EREADER_PAIR_TTL_MS = 10 * 60 * 1000;
export const EREADER_MAX_PENDING_PAIRINGS = 100;
export const EREADER_PAIR_ADVISORY_LOCK_KEY = 748_291_044;
export const EREADER_LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
export const EREADER_PAGE_SIZE = 20;
export const EREADER_MAX_SEARCH_LENGTH = 200;
export const EREADER_POST_BODY_LIMIT_BYTES = 16 * 1024;
export const EREADER_REVOKED_RETENTION_DAYS = 30;

export const EREADER_HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/**
 * Unambiguous 32-character alphabet (omits 0/O and 1/I/L) so users can easily read
 * an 8-character code off an e-ink screen and type it on a phone.
 */
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USER_CODE_LENGTH = 8;
const NORMALIZED_USER_CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

export function generatePairingUserCode(): string {
  const bytes = randomBytes(USER_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < USER_CODE_LENGTH; i++) {
    code += USER_CODE_ALPHABET[bytes[i] & 31];
  }
  return code;
}

export function formatPairingUserCode(normalizedCode: string): string {
  const clean = normalizedCode.trim().toUpperCase();
  if (clean.length === USER_CODE_LENGTH) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

export function normalizePairingUserCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (!NORMALIZED_USER_CODE_PATTERN.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export interface EreaderCookieConfig {
  pairCookieName: string;
  sessionCookieName: string;
  secure: boolean;
}

export function resolveEreaderCookieConfig(appUrl: string): EreaderCookieConfig {
  let secure: boolean;
  try {
    secure = new URL(appUrl).protocol === 'https:';
  } catch {
    secure = false;
  }

  return {
    pairCookieName: secure ? '__Host-bookorbit_ereader_pair' : 'bookorbit_ereader_pair',
    sessionCookieName: secure ? '__Host-bookorbit_ereader_session' : 'bookorbit_ereader_session',
    secure,
  };
}

/**
 * Extracts a short, non-identifying device hint from the User-Agent header to help
 * users recognize their Kindle or Kobo when approving a pairing request.
 */
export function buildUserAgentHint(userAgent: string | undefined): string {
  if (!userAgent) return 'E-Reader';
  const ua = userAgent.toLowerCase();
  if (ua.includes('kobo')) return 'Kobo E-Reader';
  if (ua.includes('kindle') || ua.includes('silk')) return 'Kindle E-Reader';
  if (ua.includes('boox') || ua.includes('onyx')) return 'BOOX E-Reader';
  if (ua.includes('pocketbook')) return 'PocketBook E-Reader';
  if (ua.includes('nook')) return 'NOOK E-Reader';
  if (ua.includes('tolino')) return 'tolino E-Reader';
  if (ua.includes('remarkable')) return 'reMarkable';
  if (ua.includes('ipad')) return 'iPad Browser';
  if (ua.includes('iphone')) return 'iPhone Browser';
  if (ua.includes('android')) return 'Android Browser';
  return 'E-Reader Browser';
}

export function resolveDefaultDeviceName(userAgentHint: string | null | undefined): string {
  const hint = userAgentHint?.trim();
  return hint && hint.length > 0 ? hint.slice(0, 100) : 'My E-Reader';
}

export type EreaderPortalMode = 'kindle' | 'kobo';

export const EREADER_FULL_SITE_COOKIE_NAME = 'bookorbit_ereader_full';

const KINDLE_EINK_UA_PATTERNS: readonly RegExp[] = [/\bkindle\b/i, /\blinux\s+armv7l\s+like\s+android\b/i];

const OTHER_EREADER_UA_PATTERNS: readonly RegExp[] = [/\bkobo\b/i, /\bpocketbook\b/i, /\btolino\b/i, /\be-?ink\b/i];

/**
 * Convenience-only matcher for dedicated e-ink browsers (never used for security decisions).
 * Routes Kindle e-ink browsers to `/kindle` (Send to Kindle) and Kobo/other e-ink browsers to `/kobo` (direct EPUB download).
 * Excludes Amazon Fire tablets (Silk/) unless an explicit Kindle e-ink token is also present.
 */
export function detectEreaderRedirectTarget(userAgent: string | undefined): '/kindle' | '/kobo' | null {
  if (!userAgent) return null;
  if (/\bsilk\//i.test(userAgent) && !/\bkindle\/\d/i.test(userAgent)) {
    return null;
  }
  if (OTHER_EREADER_UA_PATTERNS.some((pattern) => pattern.test(userAgent))) {
    return '/kobo';
  }
  if (KINDLE_EINK_UA_PATTERNS.some((pattern) => pattern.test(userAgent))) {
    return '/kindle';
  }
  return null;
}

export function isEreaderBrowserUserAgent(userAgent: string | undefined): boolean {
  return detectEreaderRedirectTarget(userAgent) !== null;
}
