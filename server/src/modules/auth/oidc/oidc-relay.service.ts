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
    const browserBindingSecret = generateOpaqueSecret(32);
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
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Invalid sign-in response. Please return to the app and try again.');
      return;
    }

    const upstreamState = params.get('state') ?? '';
    const upstreamCode = params.get('code') ?? '';
    const upstreamError = params.get('error') ?? '';

    if (!upstreamState || upstreamState.length > MAX_SHORT_PARAM_LENGTH) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Missing or invalid sign-in state. Please return to the app and try again.');
      return;
    }

    const row = await this.relayRepo.consumeRecord(this.buildAuthStorageKey(upstreamState));
    if (!row?.meta) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Your sign-in session expired or was already used. Please return to the app and try again.');
      return;
    }

    const envelope = this.openEnvelope<RelayAuthEnvelope>(row.meta, 'oidc_relay_auth');
    if (!envelope || envelope.providerId !== row.providerId) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Invalid sign-in session. Please return to the app and try again.');
      return;
    }

    if (!this.verifyBrowserBindingCookie(req, envelope.browserBindingHash)) {
      this.clearBrowserBindingCookie(reply);
      this.logger.warn(
        `[auth.oidc_relay] [fail] providerId=${envelope.providerId} stage=callback errorClass=ForbiddenException error="missing or invalid browser binding" - relay callback rejected`,
      );
      this.renderErrorPage(reply, 403, 'Browser session verification failed. Please start sign-in again from the mobile app.');
      return;
    }

    const provider = await this.findActiveRelayProvider(envelope.providerId);
    if (!provider || provider.clientId !== envelope.clientId) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 403, 'This sign-in provider is no longer available for mobile relay.');
      return;
    }

    if (upstreamError) {
      this.clearBrowserBindingCookie(reply);
      const safeError =
        SAFE_OAUTH_ERROR_PATTERN.test(upstreamError) && ALLOWED_UPSTREAM_ERROR_CODES.has(upstreamError) ? upstreamError : 'access_denied';
      this.logger.log(
        `[auth.oidc_relay] [end] providerId=${provider.id} outcome=upstream_error error=${safeError} - upstream provider returned error`,
      );
      reply.redirect(this.buildMobileErrorRedirect(envelope.mobileRedirectUri, safeError, envelope.originalState), 302);
      return;
    }

    if (!upstreamCode) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Sign-in provider did not return an authorization code. Please try again.');
      return;
    }

    const now = Date.now();
    const confirmExpiresAt = Math.min(now + CONFIRM_TX_TTL_MS, envelope.flowExpiresAt);
    if (confirmExpiresAt <= now) {
      this.clearBrowserBindingCookie(reply);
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
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Invalid confirmation request. Please return to the app and try again.');
      return;
    }

    const confirmToken = params.get('token') ?? '';
    const decision = params.get('decision') ?? '';

    if (!confirmToken || confirmToken.length > MAX_SHORT_PARAM_LENGTH || (decision !== 'approve' && decision !== 'deny')) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Invalid confirmation request. Please return to the app and try again.');
      return;
    }

    const row = await this.relayRepo.consumeRecord(this.buildConfirmStorageKey(confirmToken));
    if (!row?.meta) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Your authorization confirmation expired or was already used. Please try signing in again.');
      return;
    }

    const envelope = this.openEnvelope<RelayConfirmEnvelope>(row.meta, 'oidc_relay_confirm');
    if (!envelope || envelope.providerId !== row.providerId) {
      this.clearBrowserBindingCookie(reply);
      this.renderErrorPage(reply, 400, 'Invalid authorization confirmation. Please try signing in again.');
      return;
    }

    const browserMatches = this.verifyBrowserBindingCookie(req, envelope.browserBindingHash);
    this.clearBrowserBindingCookie(reply);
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

  private verifyBrowserBindingCookie(req: FastifyRequest, expectedHash: string): boolean {
    const cookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
    const rawCookie = cookies?.[this.getCookieName()];
    if (typeof rawCookie !== 'string' || rawCookie.length === 0 || rawCookie.length > MAX_SHORT_PARAM_LENGTH) {
      return false;
    }
    const presentedHash = hashPurposeBoundSecret(PURPOSE_BROWSER_BINDING, rawCookie);
    return constantTimeEqual(presentedHash, expectedHash);
  }

  private clearBrowserBindingCookie(reply: FastifyReply): void {
    reply.setCookie(this.getCookieName(), '', {
      httpOnly: true,
      secure: this.isHttpsAppUrl,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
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
    const scheme = escapeHtml(`${this.nativeRedirectScheme}://`);
    const token = escapeHtml(params.confirmToken);
    const confirmAction = escapeHtml(`${this.appBasePath}/api/v1/auth/oidc/relay/confirm`);
    const csp = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      `form-action 'self' ${this.nativeRedirectScheme}:`,
    ].join('; ');

    reply.status(200).header('Content-Type', 'text/html; charset=utf-8').header('Content-Security-Policy', csp).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Authorize Mobile Sign-In - BookOrbit</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f6f6f7;
      color: #18181b;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #121214; color: #f4f4f5; }
      .card { background: #1c1c20; border-color: #2e2e36; }
      .muted { color: #a1a1aa; }
      .notice { background: #27272e; border-color: #3a3a45; }
      .btn-secondary { background: transparent; color: #e4e4e7; border-color: #3f3f46; }
    }
    .card {
      width: 100%;
      max-width: 26rem;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 0.75rem;
      padding: 1.5rem;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.06);
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.25rem; line-height: 1.3; }
    p { margin: 0 0 1rem; font-size: 0.95rem; line-height: 1.5; }
    .muted { color: #52525b; }
    .notice {
      background: #f4f4f5;
      border: 1px solid #e4e4e7;
      border-radius: 0.5rem;
      padding: 0.75rem;
      font-size: 0.85rem;
      margin-bottom: 1.25rem;
    }
    .actions { display: flex; flex-direction: column; gap: 0.625rem; }
    button {
      width: 100%;
      padding: 0.75rem 1rem;
      font-size: 0.95rem;
      font-weight: 600;
      border-radius: 0.5rem;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .btn-primary { background: #2563eb; color: #ffffff; }
    .btn-primary:hover { background: #1d4ed8; }
    .btn-secondary { background: #ffffff; color: #27272a; border-color: #d4d4d8; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85em; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize Mobile Sign-In</h1>
    <p class="muted">
      You signed in with <strong>${providerName}</strong> for BookOrbit at <code>${host}</code>.
    </p>
    <div class="notice">
      A mobile app on this device requested access using the custom callback <code>${scheme}</code>.
      BookOrbit cannot verify which installed app registered this callback. Only continue if you just started signing in from an app you trust.
    </div>
    <form method="POST" action="${confirmAction}" class="actions">
      <input type="hidden" name="token" value="${token}">
      <button type="submit" name="decision" value="approve" class="btn-primary">Continue to Mobile App</button>
      <button type="submit" name="decision" value="deny" class="btn-secondary">Cancel</button>
    </form>
  </main>
</body>
</html>`);
  }

  private renderErrorPage(reply: FastifyReply, statusCode: number, message: string): void {
    const safeMessage = escapeHtml(message);
    reply
      .status(statusCode)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
      .send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Sign-In Failed - BookOrbit</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f6f6f7;
      color: #18181b;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #121214; color: #f4f4f5; }
      .card { background: #1c1c20; border-color: #2e2e36; }
    }
    .card {
      width: 100%;
      max-width: 26rem;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 0.75rem;
      padding: 1.5rem;
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.2rem; }
    p { margin: 0; font-size: 0.95rem; line-height: 1.5; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Unable to Complete Sign-In</h1>
    <p>${safeMessage}</p>
  </main>
</body>
</html>`);
  }
}
