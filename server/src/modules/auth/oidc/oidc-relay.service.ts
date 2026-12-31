import { BadRequestException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { decryptAesGcm, encryptAesGcm } from '../../../common/secrets/aes-gcm-secret';
import { appConfig, authConfig } from '../../../config/config';
import { OidcProviderService } from '../../app-settings/oidc-provider.service';
import {
  constantTimeEqual,
  derivePurposeKey,
  generateOpaqueSecret,
  hashPurposeBoundSecret,
  isValidPkceChallenge,
  verifyPkceS256,
} from '../ephemeral-credential.utils';
import { OidcDiscoveryService } from './oidc-discovery.service';
import { OIDC_RELAY_KEY_PREFIX, OidcRelayRepository } from './oidc-relay.repository';
import { OidcStateService } from './oidc-state.service';

const AUTH_TX_TTL_MS = 5 * 60 * 1000;
const CONFIRM_TX_TTL_MS = 2 * 60 * 1000;
const RELAY_CODE_TTL_MS = 60 * 1000;
const COOKIE_MAX_AGE_SECONDS = 300;
const MAX_PARAM_LENGTH = 2048;
const MAX_SHORT_PARAM_LENGTH = 512;

const PURPOSE_ENVELOPE_KEY = 'bookorbit:oidc-relay:envelope:v1';
const PURPOSE_UPSTREAM_STATE = 'oidc_relay:v1:upstream_state';
const PURPOSE_ORIGINAL_STATE = 'oidc_relay:v1:original_state';
const PURPOSE_BROWSER_BINDING = 'oidc_relay:v1:browser_binding';
const PURPOSE_CONFIRM_TOKEN = 'oidc_relay:v1:confirm_token';
const PURPOSE_RELAY_CODE = 'oidc_relay:v1:relay_code';

const SAFE_OAUTH_ERROR_PATTERN = /^[a-z0-9_]{1,64}$/;
// Exact base64url encoding of 32 CSPRNG bytes (256 bits of entropy).
const BROWSER_BINDING_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ALLOWED_UPSTREAM_ERROR_CODES = new Set([
  'access_denied',
  'interaction_required',
  'login_required',
  'consent_required',
  'temporarily_unavailable',
  'server_error',
]);

interface RelayAuthEnvelope {
  purpose: 'oidc_relay_auth';
  providerId: number;
  providerDisplayName: string;
  issuer: string;
  clientId: string;
  originalState: string;
  originalStateHash: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  nonce: string;
  mobileRedirectUri: string;
  upstreamRedirectUri: string;
  browserBindingHash: string;
  createdAt: number;
  flowExpiresAt: number;
}

interface RelayConfirmEnvelope {
  purpose: 'oidc_relay_confirm';
  providerId: number;
  providerDisplayName: string;
  issuer: string;
  clientId: string;
  originalState: string;
  originalStateHash: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  nonce: string;
  mobileRedirectUri: string;
  upstreamRedirectUri: string;
  browserBindingHash: string;
  upstreamCode: string;
  createdAt: number;
}

interface RelayCodeEnvelope {
  purpose: 'oidc_relay_code';
  providerId: number;
  issuer: string;
  clientId: string;
  originalStateHash: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  nonce: string;
  mobileRedirectUri: string;
  upstreamRedirectUri: string;
  upstreamCode: string;
  createdAt: number;
}

export interface RedeemedRelayAuthorization {
  upstreamCode: string;
  upstreamRedirectUri: string;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function parseSingleParamsFromRawUrl(rawUrl: string): Map<string, string> {
  const queryIndex = rawUrl.indexOf('?');
  const map = new Map<string, string>();
  if (queryIndex === -1) return map;

  const queryString = rawUrl.slice(queryIndex + 1).split('#')[0];
  const params = new URLSearchParams(queryString);
  for (const [key, value] of params.entries()) {
    if (map.has(key)) {
      throw new BadRequestException('Duplicate authentication parameter');
    }
    if (value.length > MAX_PARAM_LENGTH) {
      throw new BadRequestException('Authentication parameter exceeds maximum length');
    }
    map.set(key, value);
  }
  return map;
}

function readSingleRecordParams(record: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!record || typeof record !== 'object') return map;
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new BadRequestException('Duplicate or invalid authentication parameter');
    }
    if (value.length > MAX_PARAM_LENGTH) {
      throw new BadRequestException('Authentication parameter exceeds maximum length');
    }
    map.set(key, value);
  }
  return map;
}

function extractScheme(uri: string): string | null {
  const match = uri.match(/^([a-z][a-z0-9+.-]*):/i);
  return match ? match[1].toLowerCase() : null;
}

function normalizeScopeSet(scopes: string): Set<string> {
  return new Set(
    scopes
      .trim()
      .split(/\s+/)
      .filter((token) => token.length > 0),
  );
}

function isApprovedScopeSubset(requestedScope: string, configuredScope: string): boolean {
  const requested = normalizeScopeSet(requestedScope);
  const configured = normalizeScopeSet(configuredScope);
  if (requested.size === 0 || !requested.has('openid')) return false;
  for (const token of requested) {
    if (!configured.has(token)) return false;
  }
  return true;
}

@Injectable()
export class OidcRelayService {
  private readonly logger = new Logger(OidcRelayService.name);
  private readonly appUrl: string;
  private readonly appBasePath: string;
  private readonly appOriginHost: string;
  private readonly isHttpsAppUrl: boolean;
  private readonly webRedirectUri: string;
  private readonly nativeRedirectUri: string;
  private readonly nativeRedirectScheme: string;
  private readonly envelopeKey: Buffer;

  constructor(
    private readonly providerService: OidcProviderService,
    private readonly discovery: OidcDiscoveryService,
    private readonly stateService: OidcStateService,
    private readonly relayRepo: OidcRelayRepository,
    @Inject(appConfig.KEY) appConfiguration: ConfigType<typeof appConfig>,
    @Inject(authConfig.KEY) authConfiguration: ConfigType<typeof authConfig>,
  ) {
    const parsedAppUrl = new URL(appConfiguration.appUrl);
    if (parsedAppUrl.protocol !== 'https:' && parsedAppUrl.protocol !== 'http:') {
      throw new Error('APP_URL must use http or https protocol');
    }
    if (parsedAppUrl.search || parsedAppUrl.hash) {
      throw new Error('APP_URL must not contain query parameters or fragments');
    }

    this.appBasePath = parsedAppUrl.pathname.replace(/\/+$/, '');
    this.appUrl = `${parsedAppUrl.origin}${this.appBasePath}`;
    this.appOriginHost = parsedAppUrl.host;
    this.isHttpsAppUrl = parsedAppUrl.protocol === 'https:';
    this.webRedirectUri = `${this.appUrl}/oauth2-callback`;
    this.nativeRedirectUri = appConfiguration.nativeRedirectUri;
    const scheme = extractScheme(this.nativeRedirectUri);
    if (!scheme || scheme === 'http' || scheme === 'https' || scheme === 'javascript' || scheme === 'data') {
      throw new Error('NATIVE_REDIRECT_URI must use a valid custom application scheme');
    }
    this.nativeRedirectScheme = scheme;
    this.envelopeKey = derivePurposeKey(authConfiguration.jwtSecret, PURPOSE_ENVELOPE_KEY);
  }

  getAuthorizeUrl(): string {
    return `${this.appUrl}/api/v1/auth/oidc/relay/authorize`;
  }

  getCallbackUrl(): string {
    return `${this.appUrl}/api/v1/auth/oidc/relay/callback`;
  }

  private getCookieName(): string {
    return this.isHttpsAppUrl ? '__Host-bookorbit_oidc_relay' : 'bookorbit_oidc_relay';
  }

  async handleAuthorize(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.applySensitiveHeaders(reply);
    const params = this.extractQueryParams(req);

    const responseType = params.get('response_type') ?? '';
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const scope = params.get('scope') ?? '';
    const state = params.get('state') ?? '';
    const nonce = params.get('nonce') ?? '';
    const codeChallenge = params.get('code_challenge') ?? '';
    const codeChallengeMethod = params.get('code_challenge_method') ?? '';

    if (responseType !== 'code') {
      throw new BadRequestException('Unsupported OAuth response_type');
    }
    if (!state || state.length > MAX_SHORT_PARAM_LENGTH) {
      throw new BadRequestException('Invalid OAuth state');
    }
    if (!nonce || nonce.length > MAX_SHORT_PARAM_LENGTH) {
      throw new BadRequestException('Invalid OAuth nonce');
    }
    if (codeChallengeMethod !== 'S256' || !isValidPkceChallenge(codeChallenge)) {
      throw new BadRequestException('PKCE S256 code_challenge is required');
    }

    const isWebCallback = redirectUri === this.webRedirectUri;
    const isMobileCallback = redirectUri === this.nativeRedirectUri;
    if (!isWebCallback && !isMobileCallback) {
      this.logger.warn('[auth.oidc_relay] [fail] stage=authorize errorClass=BadRequestException error="disallowed redirect_uri" - relay rejected');
      throw new BadRequestException('Redirect URI is not allowed');
    }

    const activeState = await this.stateService.findActiveState(state);
    if (!activeState.valid || !activeState.providerId) {
      throw new UnauthorizedException('Your login session expired. Please try signing in again.');
    }

    // Never allow account-linking, claim-preview, or already-bound relay states into /relay/authorize.
    const stateMode = typeof activeState.meta?.mode === 'string' ? activeState.meta.mode : 'login';
    if (stateMode !== 'login' || activeState.meta?.relayBound === true) {
      throw new UnauthorizedException('Your login session expired or was already used. Please try signing in again.');
    }

    const provider = await this.providerService.findByIdOrFail(activeState.providerId);
    if (!provider.enabled || !provider.mobileCallbackRelay) {
      throw new UnauthorizedException('OIDC mobile callback relay is not enabled for this provider');
    }

    if (clientId !== provider.clientId) {
      throw new BadRequestException('Client ID mismatch');
    }

    if (!isApprovedScopeSubset(scope, provider.scopes)) {
      throw new BadRequestException('Requested OAuth scopes are not allowed');
    }

    const disc = await this.discovery.getDiscoveryDoc(provider.issuerUri);

    // Web login preserves standard direct browser authentication with zero extra prompts or cookies.
    if (isWebCallback) {
      const webUpstreamUrl = this.buildUpstreamAuthorizeUrl({
        authorizationEndpoint: disc.authorizationEndpoint,
        clientId: provider.clientId,
        redirectUri: this.webRedirectUri,
        scope: provider.scopes,
        state,
        nonce,
        codeChallenge,
      });
      reply.redirect(webUpstreamUrl, 302);
      return;
    }

    // Mobile login: atomically bind the original state so it can initiate at most one relay flow
    // and cannot be downgraded to a direct callback redemption.
    const bound = await this.stateService.markRelayBound(state);
    if (!bound.valid || bound.providerId !== provider.id) {
      throw new UnauthorizedException('Your login session expired or was already used. Please try signing in again.');
    }

    const upstreamState = generateOpaqueSecret(32);
    const existingBrowserCookie = this.readBrowserBindingCookie(req);
    const browserBindingSecret =
      existingBrowserCookie && BROWSER_BINDING_SECRET_PATTERN.test(existingBrowserCookie) ? existingBrowserCookie : generateOpaqueSecret(32);
    const now = Date.now();
    const stateExpiryMs = bound.expiresAt ? bound.expiresAt.getTime() : now + AUTH_TX_TTL_MS;
    const flowExpiresAt = Math.min(now + AUTH_TX_TTL_MS, stateExpiryMs);
    if (flowExpiresAt <= now) {
      throw new UnauthorizedException('Your login session expired. Please try signing in again.');
    }

    const envelope: RelayAuthEnvelope = {
      purpose: 'oidc_relay_auth',
      providerId: provider.id,
      providerDisplayName: provider.displayName,
      issuer: disc.issuer,
      clientId: provider.clientId,
      originalState: state,
      originalStateHash: hashPurposeBoundSecret(PURPOSE_ORIGINAL_STATE, state),
      codeChallenge,
      codeChallengeMethod: 'S256',
      nonce,
      mobileRedirectUri: this.nativeRedirectUri,
      upstreamRedirectUri: this.getCallbackUrl(),
      browserBindingHash: hashPurposeBoundSecret(PURPOSE_BROWSER_BINDING, browserBindingSecret),
      createdAt: now,
      flowExpiresAt,
    };

    const storageKey = this.buildAuthStorageKey(upstreamState);
    await this.relayRepo.createRecord({
      key: storageKey,
      providerId: provider.id,
      expiresAt: new Date(flowExpiresAt),
      encryptedPayload: this.sealEnvelope(envelope),
    });

    reply.setCookie(this.getCookieName(), browserBindingSecret, {
      httpOnly: true,
      secure: this.isHttpsAppUrl,
      sameSite: 'lax',
      path: '/',
      maxAge: COOKIE_MAX_AGE_SECONDS,
    });

    this.logger.log(`[auth.oidc_relay] [start] providerId=${provider.id} - mobile relay authorization started`);

    const upstreamUrl = this.buildUpstreamAuthorizeUrl({
      authorizationEndpoint: disc.authorizationEndpoint,
      clientId: provider.clientId,
      redirectUri: this.getCallbackUrl(),
      scope: provider.scopes,
      state: upstreamState,
      nonce,
      codeChallenge,
    });
    reply.redirect(upstreamUrl, 302);
  }

  async handleUpstreamCallback(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.applySensitiveHeaders(reply);

    let params: Map<string, string>;
    try {
      params = this.extractQueryParams(req);
    } catch {
      this.renderErrorPage(reply, 400, 'Invalid sign-in response. Please return to the app and try again.');
      return;
    }

    const upstreamState = params.get('state') ?? '';
    const upstreamCode = params.get('code') ?? '';
    const upstreamError = params.get('error') ?? '';

    if (!upstreamState || upstreamState.length > MAX_SHORT_PARAM_LENGTH) {
      this.renderErrorPage(reply, 400, 'Missing or invalid sign-in state. Please return to the app and try again.');
      return;
    }

    const row = await this.relayRepo.consumeRecord(this.buildAuthStorageKey(upstreamState));
    if (!row?.meta) {
      this.renderErrorPage(reply, 400, 'Your sign-in session expired or was already used. Please return to the app and try again.');
      return;
    }

    const envelope = this.openEnvelope<RelayAuthEnvelope>(row.meta, 'oidc_relay_auth');
    if (!envelope || envelope.providerId !== row.providerId) {
      this.renderErrorPage(reply, 400, 'Invalid sign-in session. Please return to the app and try again.');
      return;
    }

    if (!this.verifyBrowserBindingCookie(req, envelope.browserBindingHash)) {
      this.logger.warn(
        `[auth.oidc_relay] [fail] providerId=${envelope.providerId} stage=callback errorClass=ForbiddenException error="missing or invalid browser binding" - relay callback rejected`,
      );
      this.renderErrorPage(reply, 403, 'Browser session verification failed. Please start sign-in again from the mobile app.');
      return;
    }

    const provider = await this.findActiveRelayProvider(envelope.providerId);
    if (!provider || provider.clientId !== envelope.clientId) {
      this.renderErrorPage(reply, 403, 'This sign-in provider is no longer available for mobile relay.');
      return;
    }

    if (upstreamError) {
      const safeError =
        SAFE_OAUTH_ERROR_PATTERN.test(upstreamError) && ALLOWED_UPSTREAM_ERROR_CODES.has(upstreamError) ? upstreamError : 'access_denied';
      this.logger.log(
        `[auth.oidc_relay] [end] providerId=${provider.id} outcome=upstream_error error=${safeError} - upstream provider returned error`,
      );
      reply.redirect(this.buildMobileErrorRedirect(envelope.mobileRedirectUri, safeError, envelope.originalState), 302);
      return;
    }

    if (!upstreamCode) {
      this.renderErrorPage(reply, 400, 'Sign-in provider did not return an authorization code. Please try again.');
      return;
    }

    const now = Date.now();
    const confirmExpiresAt = Math.min(now + CONFIRM_TX_TTL_MS, envelope.flowExpiresAt);
    if (confirmExpiresAt <= now) {
      this.renderErrorPage(reply, 400, 'Your sign-in session expired. Please return to the app and try again.');
      return;
    }

    const confirmToken = generateOpaqueSecret(32);
    const confirmEnvelope: RelayConfirmEnvelope = {
      purpose: 'oidc_relay_confirm',
      providerId: envelope.providerId,
      providerDisplayName: provider.displayName,
      issuer: envelope.issuer,
      clientId: envelope.clientId,
      originalState: envelope.originalState,
      originalStateHash: envelope.originalStateHash,
      codeChallenge: envelope.codeChallenge,
      codeChallengeMethod: 'S256',
      nonce: envelope.nonce,
      mobileRedirectUri: envelope.mobileRedirectUri,
      upstreamRedirectUri: envelope.upstreamRedirectUri,
      browserBindingHash: envelope.browserBindingHash,
      upstreamCode,
      createdAt: now,
    };

    await this.relayRepo.createRecord({
      key: this.buildConfirmStorageKey(confirmToken),
      providerId: envelope.providerId,
      expiresAt: new Date(confirmExpiresAt),
      encryptedPayload: this.sealEnvelope(confirmEnvelope),
    });

    this.renderConfirmationPage(reply, {
      confirmToken,
      providerDisplayName: provider.displayName,
    });
  }

  async handleConfirmation(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    this.applySensitiveHeaders(reply);

    let params: Map<string, string>;
    try {
      params = readSingleRecordParams(req.body as Record<string, unknown> | undefined);
    } catch {
      this.renderErrorPage(reply, 400, 'Invalid confirmation request. Please return to the app and try again.');
      return;
    }

    const confirmToken = params.get('token') ?? '';
    const decision = params.get('decision') ?? '';

    if (!confirmToken || confirmToken.length > MAX_SHORT_PARAM_LENGTH || (decision !== 'approve' && decision !== 'deny')) {
      this.renderErrorPage(reply, 400, 'Invalid confirmation request. Please return to the app and try again.');
      return;
    }

    const row = await this.relayRepo.consumeRecord(this.buildConfirmStorageKey(confirmToken));
    if (!row?.meta) {
      this.renderErrorPage(reply, 400, 'Your authorization confirmation expired or was already used. Please try signing in again.');
      return;
    }

    const envelope = this.openEnvelope<RelayConfirmEnvelope>(row.meta, 'oidc_relay_confirm');
    if (!envelope || envelope.providerId !== row.providerId) {
      this.renderErrorPage(reply, 400, 'Invalid authorization confirmation. Please try signing in again.');
      return;
    }

    const browserMatches = this.verifyBrowserBindingCookie(req, envelope.browserBindingHash);
    if (!browserMatches) {
      this.logger.warn(
        `[auth.oidc_relay] [fail] providerId=${envelope.providerId} stage=confirm errorClass=ForbiddenException error="missing or invalid browser binding" - relay confirmation rejected`,
      );
      this.renderErrorPage(reply, 403, 'Browser session verification failed. Please start sign-in again from the mobile app.');
      return;
    }

    const provider = await this.findActiveRelayProvider(envelope.providerId);
    if (!provider || provider.clientId !== envelope.clientId) {
      this.renderErrorPage(reply, 403, 'This sign-in provider is no longer available for mobile relay.');
      return;
    }

    if (decision === 'deny') {
      this.logger.log(`[auth.oidc_relay] [end] providerId=${provider.id} outcome=user_denied - user declined mobile handoff`);
      reply.redirect(this.buildMobileErrorRedirect(envelope.mobileRedirectUri, 'access_denied', envelope.originalState), 303);
      return;
    }

    const relayCode = generateOpaqueSecret(32);
    const now = Date.now();
    const codeEnvelope: RelayCodeEnvelope = {
      purpose: 'oidc_relay_code',
      providerId: envelope.providerId,
      issuer: envelope.issuer,
      clientId: envelope.clientId,
      originalStateHash: envelope.originalStateHash,
      codeChallenge: envelope.codeChallenge,
      codeChallengeMethod: 'S256',
      nonce: envelope.nonce,
      mobileRedirectUri: envelope.mobileRedirectUri,
      upstreamRedirectUri: envelope.upstreamRedirectUri,
      upstreamCode: envelope.upstreamCode,
      createdAt: now,
    };

    await this.relayRepo.createRecord({
      key: this.buildCodeStorageKey(relayCode),
      providerId: envelope.providerId,
      expiresAt: new Date(now + RELAY_CODE_TTL_MS),
      encryptedPayload: this.sealEnvelope(codeEnvelope),
    });

    this.logger.log(`[auth.oidc_relay] [end] providerId=${provider.id} outcome=relay_code_issued - mobile relay code issued`);
    reply.redirect(this.buildMobileCodeRedirect(envelope.mobileRedirectUri, relayCode, envelope.originalState), 303);
  }

  /**
   * Atomically redeems an opaque single-use relay code and verifies every bound transaction field,
   * including PKCE S256 verifier, original state, nonce, provider, issuer, client ID, and redirect URI.
   */
  async redeemRelayCode(params: {
    relayCode: string;
    state: string;
    codeVerifier: string;
    nonce: string;
    redirectUri: string;
    providerId: number;
    issuer: string;
    clientId: string;
  }): Promise<RedeemedRelayAuthorization> {
    if (!params.relayCode || params.relayCode.length > MAX_SHORT_PARAM_LENGTH) {
      throw new UnauthorizedException('Could not complete sign-in with your provider. Please try again.');
    }

    const row = await this.relayRepo.consumeRecord(this.buildCodeStorageKey(params.relayCode));
    if (!row?.meta) {
      this.logger.warn(
        `[auth.oidc_relay] [fail] providerId=${params.providerId} stage=redeem errorClass=UnauthorizedException error="relay code invalid or expired" - relay redemption failed`,
      );
      throw new UnauthorizedException('Could not complete sign-in with your provider. Please try again.');
    }

    const envelope = this.openEnvelope<RelayCodeEnvelope>(row.meta, 'oidc_relay_code');
    const presentedStateHash = hashPurposeBoundSecret(PURPOSE_ORIGINAL_STATE, params.state);

    const valid =
      envelope !== null &&
      row.providerId === params.providerId &&
      envelope.providerId === params.providerId &&
      envelope.issuer === params.issuer &&
      envelope.clientId === params.clientId &&
      envelope.mobileRedirectUri === params.redirectUri &&
      envelope.codeChallengeMethod === 'S256' &&
      constantTimeEqual(envelope.originalStateHash, presentedStateHash) &&
      constantTimeEqual(envelope.nonce, params.nonce) &&
      verifyPkceS256(params.codeVerifier, envelope.codeChallenge);

    if (!valid || !envelope) {
      this.logger.warn(
        `[auth.oidc_relay] [fail] providerId=${params.providerId} stage=redeem errorClass=UnauthorizedException error="relay binding or PKCE mismatch" - relay redemption failed`,
      );
      throw new UnauthorizedException('Could not complete sign-in with your provider. Please try again.');
    }

    return {
      upstreamCode: envelope.upstreamCode,
      upstreamRedirectUri: envelope.upstreamRedirectUri,
    };
  }

  private async findActiveRelayProvider(providerId: number) {
    try {
      const provider = await this.providerService.findByIdOrFail(providerId);
      return provider.enabled && provider.mobileCallbackRelay ? provider : null;
    } catch {
      return null;
    }
  }

  private extractQueryParams(req: FastifyRequest): Map<string, string> {
    if (typeof req.raw?.url === 'string' && req.raw.url.includes('?')) {
      return parseSingleParamsFromRawUrl(req.raw.url);
    }
    if (typeof req.url === 'string' && req.url.includes('?')) {
      return parseSingleParamsFromRawUrl(req.url);
    }
    return readSingleRecordParams(req.query as Record<string, unknown> | undefined);
  }

  private buildAuthStorageKey(upstreamState: string): string {
    return `${OIDC_RELAY_KEY_PREFIX}auth:${hashPurposeBoundSecret(PURPOSE_UPSTREAM_STATE, upstreamState)}`;
  }

  private buildConfirmStorageKey(confirmToken: string): string {
    return `${OIDC_RELAY_KEY_PREFIX}confirm:${hashPurposeBoundSecret(PURPOSE_CONFIRM_TOKEN, confirmToken)}`;
  }

  private buildCodeStorageKey(relayCode: string): string {
    return `${OIDC_RELAY_KEY_PREFIX}code:${hashPurposeBoundSecret(PURPOSE_RELAY_CODE, relayCode)}`;
  }

  private sealEnvelope(envelope: RelayAuthEnvelope | RelayConfirmEnvelope | RelayCodeEnvelope): string {
    return encryptAesGcm(this.envelopeKey, JSON.stringify(envelope));
  }

  private openEnvelope<T extends { purpose: string }>(sealed: string, expectedPurpose: T['purpose']): T | null {
    try {
      const parsed: unknown = JSON.parse(decryptAesGcm(this.envelopeKey, sealed));
      if (!parsed || typeof parsed !== 'object' || (parsed as { purpose?: unknown }).purpose !== expectedPurpose) {
        return null;
      }
      return parsed as T;
    } catch {
      return null;
    }
  }

  private readBrowserBindingCookie(req: FastifyRequest): string | null {
    const cookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
    const rawCookie = cookies?.[this.getCookieName()];
    if (typeof rawCookie !== 'string' || rawCookie.length === 0 || rawCookie.length > MAX_SHORT_PARAM_LENGTH) {
      return null;
    }
    return rawCookie;
  }

  private verifyBrowserBindingCookie(req: FastifyRequest, expectedHash: string): boolean {
    const rawCookie = this.readBrowserBindingCookie(req);
    if (!rawCookie) {
      return false;
    }
    const presentedHash = hashPurposeBoundSecret(PURPOSE_BROWSER_BINDING, rawCookie);
    return constantTimeEqual(presentedHash, expectedHash);
  }

  private buildUpstreamAuthorizeUrl(params: {
    authorizationEndpoint: string;
    clientId: string;
    redirectUri: string;
    scope: string;
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string {
    const url = new URL(params.authorizationEndpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new BadRequestException('Invalid upstream authorization endpoint');
    }
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', params.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('scope', params.scope);
    url.searchParams.set('state', params.state);
    url.searchParams.set('nonce', params.nonce);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  private buildMobileCodeRedirect(mobileRedirectUri: string, relayCode: string, originalState: string): string {
    const query = new URLSearchParams({ code: relayCode, state: originalState }).toString();
    return `${mobileRedirectUri}?${query}`;
  }

  private buildMobileErrorRedirect(mobileRedirectUri: string, errorCode: string, originalState: string): string {
    const query = new URLSearchParams({ error: errorCode, state: originalState }).toString();
    return `${mobileRedirectUri}?${query}`;
  }

  private applySensitiveHeaders(reply: FastifyReply): void {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
  }

  private renderConfirmationPage(reply: FastifyReply, params: { confirmToken: string; providerDisplayName: string }): void {
    const host = escapeHtml(this.appOriginHost);
    const providerName = escapeHtml(params.providerDisplayName);
    const token = escapeHtml(params.confirmToken);
    const confirmAction = escapeHtml(`${this.appBasePath}/api/v1/auth/oidc/relay/confirm`);
    const csp = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      `form-action 'self' ${this.nativeRedirectScheme}:`,
    ].join('; ');

    const body = `
    <div class="badge badge-success">
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/>
        <path d="M5 8.2 7 10.2 11.2 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span>Signed in with ${providerName}</span>
    </div>
    <h1>Finish Signing In</h1>
    <p class="subtitle">
      Tap below to return to your mobile app and connect to <strong>${host}</strong>.
    </p>
    <form method="POST" action="${confirmAction}" class="actions">
      <input type="hidden" name="token" value="${token}">
      <button type="submit" name="decision" value="approve" class="btn-primary">
        <span>Continue to App</span>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
          <path d="M3.5 8h9m0 0-3.5-3.5M12.5 8 9 11.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
      <button type="submit" name="decision" value="deny" class="btn-secondary">Cancel</button>
    </form>
    <p class="footnote">
      Only continue if you just started signing in from an app on this device.
    </p>`;

    reply
      .status(200)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Security-Policy', csp)
      .send(this.renderRelayPageShell('Authorize Mobile Sign-In - BookOrbit', body));
  }

  private renderErrorPage(reply: FastifyReply, statusCode: number, message: string): void {
    const safeMessage = escapeHtml(message);
    const body = `
    <div class="badge badge-error">
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="7" stroke="currentColor" stroke-width="1.5"/>
        <path d="M8 4.8v3.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
        <circle cx="8" cy="11.3" r="0.9" fill="currentColor"/>
      </svg>
      <span>Sign-in interrupted</span>
    </div>
    <h1>Unable to Sign In</h1>
    <p class="subtitle">${safeMessage}</p>
    <p class="footnote">Close this window and try signing in again from your mobile app.</p>`;

    reply
      .status(statusCode)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
      .send(this.renderRelayPageShell('Sign-In Failed - BookOrbit', body));
  }

  private renderRelayPageShell(title: string, cardBody: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f6f5;
      --bg-glow: rgba(16, 185, 129, 0.11);
      --card: #ffffff;
      --card-border: rgba(15, 23, 42, 0.09);
      --card-shadow: 0 12px 32px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.04);
      --text: #111815;
      --muted: #52605b;
      --accent: #059669;
      --accent-hover: #047857;
      --accent-fg: #ffffff;
      --accent-soft: rgba(5, 150, 105, 0.1);
      --accent-soft-text: #047857;
      --error-soft: rgba(220, 38, 38, 0.1);
      --error-text: #b91c1c;
      --btn-sec-bg: transparent;
      --btn-sec-hover: rgba(15, 23, 42, 0.04);
      --btn-sec-border: rgba(15, 23, 42, 0.16);
      --btn-sec-text: #27322e;
      --focus: rgba(16, 185, 129, 0.45);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0c100f;
        --bg-glow: rgba(16, 185, 129, 0.16);
        --card: #141a18;
        --card-border: rgba(255, 255, 255, 0.09);
        --card-shadow: 0 20px 48px rgba(0, 0, 0, 0.48), 0 1px 0 rgba(255, 255, 255, 0.04) inset;
        --text: #f1f5f3;
        --muted: #9aa9a3;
        --accent: #10b981;
        --accent-hover: #34d399;
        --accent-fg: #052016;
        --accent-soft: rgba(16, 185, 129, 0.14);
        --accent-soft-text: #6ee7b7;
        --error-soft: rgba(248, 113, 113, 0.14);
        --error-text: #fca5a5;
        --btn-sec-bg: rgba(255, 255, 255, 0.02);
        --btn-sec-hover: rgba(255, 255, 255, 0.07);
        --btn-sec-border: rgba(255, 255, 255, 0.14);
        --btn-sec-text: #dbe4e0;
        --focus: rgba(52, 211, 153, 0.5);
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: max(1rem, env(safe-area-inset-top)) 1rem max(1rem, env(safe-area-inset-bottom));
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      background-color: var(--bg);
      background-image: radial-gradient(ellipse 80% 45% at 50% -8%, var(--bg-glow), transparent 75%);
      color: var(--text);
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 24rem;
      background: var(--card);
      border: 1px solid var(--card-border);
      border-radius: 1.125rem;
      padding: 1.75rem 1.5rem 1.5rem;
      box-shadow: var(--card-shadow);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 1.375rem;
    }
    .brand-icon {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .brand-name {
      font-size: 1.05rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
    }
    .brand-name span { color: var(--accent); }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.375rem;
      padding: 0.3125rem 0.625rem;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      margin-bottom: 0.875rem;
    }
    .badge-success { background: var(--accent-soft); color: var(--accent-soft-text); }
    .badge-error { background: var(--error-soft); color: var(--error-text); }
    h1 {
      margin: 0 0 0.5rem;
      font-size: 1.35rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.25;
    }
    .subtitle {
      margin: 0 0 1.5rem;
      font-size: 0.94rem;
      line-height: 1.55;
      color: var(--muted);
    }
    .subtitle strong {
      color: var(--text);
      font-weight: 600;
    }
    .actions { display: flex; flex-direction: column; gap: 0.625rem; }
    button {
      width: 100%;
      min-height: 48px;
      padding: 0.75rem 1rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      font-family: inherit;
      font-size: 0.95rem;
      font-weight: 600;
      border-radius: 0.75rem;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background-color 140ms ease, transform 80ms ease, border-color 140ms ease;
    }
    button:active { transform: scale(0.99); }
    button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
    .btn-primary {
      background: var(--accent);
      color: var(--accent-fg);
      box-shadow: 0 4px 14px rgba(5, 150, 105, 0.24);
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      min-height: 44px;
      background: var(--btn-sec-bg);
      color: var(--btn-sec-text);
      border-color: var(--btn-sec-border);
    }
    .btn-secondary:hover { background: var(--btn-sec-hover); }
    .footnote {
      margin: 1rem 0 0;
      font-size: 0.78rem;
      line-height: 1.45;
      color: var(--muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <span class="brand-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none">
          <circle cx="12" cy="12" r="3.2" fill="currentColor"/>
          <ellipse cx="12" cy="12" rx="9.5" ry="4.2" transform="rotate(-28 12 12)" stroke="currentColor" stroke-width="1.8"/>
        </svg>
      </span>
      <span class="brand-name">Book<span>Orbit</span></span>
    </div>${cardBody}
  </main>
</body>
</html>`;
  }
}
