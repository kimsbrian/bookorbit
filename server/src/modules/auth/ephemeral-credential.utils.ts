import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'crypto';

const DEFAULT_SECRET_BYTES = 32;
const DERIVED_KEY_BYTES = 32;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

/**
 * Generates an opaque, URL-safe, cryptographically random credential (>= 256 bits by default).
 * Shared primitive for OIDC relay secrets and future ephemeral authentication flows.
 */
export function generateOpaqueSecret(byteLength = DEFAULT_SECRET_BYTES): string {
  if (!Number.isInteger(byteLength) || byteLength < DEFAULT_SECRET_BYTES) {
    throw new RangeError(`Secret length must be an integer >= ${DEFAULT_SECRET_BYTES} bytes`);
  }
  return randomBytes(byteLength).toString('base64url');
}

/**
 * Produces a domain-separated SHA-256 hex digest binding a credential to a specific purpose,
 * ensuring credentials from one authentication flow cannot collide with or redeem another.
 */
export function hashPurposeBoundSecret(purpose: string, secret: string): string {
  return createHash('sha256').update(purpose, 'utf8').update('\0', 'utf8').update(secret, 'utf8').digest('hex');
}

/**
 * Constant-time string comparison that handles mismatched lengths safely.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Derives a 32-byte AES-256 key from a server secret using HKDF-SHA256 with explicit domain separation.
 */
export function derivePurposeKey(rootSecret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(rootSecret, 'utf8'), Buffer.alloc(0), Buffer.from(purpose, 'utf8'), DERIVED_KEY_BYTES));
}

export function isValidPkceChallenge(challenge: string): boolean {
  return PKCE_CHALLENGE_PATTERN.test(challenge);
}

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VERIFIER_PATTERN.test(verifier);
}

/**
 * Computes the RFC 7636 S256 code challenge for a valid code verifier and compares it in constant time.
 */
export function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!isValidPkceVerifier(verifier) || !isValidPkceChallenge(expectedChallenge)) {
    return false;
  }
  const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return constantTimeEqual(computed, expectedChallenge);
}
