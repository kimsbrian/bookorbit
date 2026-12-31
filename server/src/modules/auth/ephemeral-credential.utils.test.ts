import { createHash } from 'crypto';

import {
  constantTimeEqual,
  derivePurposeKey,
  generateOpaqueSecret,
  hashPurposeBoundSecret,
  isValidPkceChallenge,
  isValidPkceVerifier,
  verifyPkceS256,
} from './ephemeral-credential.utils';

describe('ephemeral-credential.utils', () => {
  it('generates unique opaque secrets with at least 256 bits of entropy', () => {
    const first = generateOpaqueSecret();
    const second = generateOpaqueSecret();
    expect(first).not.toBe(second);
    // 32 bytes base64url encoded without padding = 43 characters
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(() => generateOpaqueSecret(16)).toThrow(RangeError);
  });

  it('domain-separates secret hashes by purpose so credentials cannot cross flows', () => {
    const secret = generateOpaqueSecret();
    const relayHash = hashPurposeBoundSecret('oidc_relay:v1:relay_code', secret);
    const pairingHash = hashPurposeBoundSecret('ereader_pairing:v1:device_secret', secret);
    expect(relayHash).not.toBe(pairingHash);
    expect(relayHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('compares strings in constant time including mismatched lengths', () => {
    expect(constantTimeEqual('abc123', 'abc123')).toBe(true);
    expect(constantTimeEqual('abc123', 'abc124')).toBe(false);
    expect(constantTimeEqual('short', 'much-longer')).toBe(false);
  });

  it('derives distinct 32-byte HKDF keys per purpose', () => {
    const k1 = derivePurposeKey('server-secret', 'purpose-a');
    const k2 = derivePurposeKey('server-secret', 'purpose-b');
    expect(k1.length).toBe(32);
    expect(k2.length).toBe(32);
    expect(k1.equals(k2)).toBe(false);
  });

  it('validates RFC 7636 PKCE S256 verifiers and challenges strictly', () => {
    // RFC 7636 Appendix B test vector
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expectedChallenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    expect(expectedChallenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');

    expect(isValidPkceVerifier(verifier)).toBe(true);
    expect(isValidPkceChallenge(expectedChallenge)).toBe(true);
    expect(verifyPkceS256(verifier, expectedChallenge)).toBe(true);

    // Wrong verifier
    expect(verifyPkceS256('x'.repeat(43), expectedChallenge)).toBe(false);
    // Plain downgrade attempt (challenge equals verifier)
    expect(verifyPkceS256(verifier, verifier)).toBe(false);
    // Too short / malformed
    expect(isValidPkceVerifier('too-short')).toBe(false);
    expect(isValidPkceChallenge('not valid!'.repeat(5))).toBe(false);
  });
});
