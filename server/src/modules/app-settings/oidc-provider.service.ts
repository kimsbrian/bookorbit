import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OidcErrorCode } from '@bookorbit/types';
import type { OidcAutoProvision, OidcClaimMapping } from '@bookorbit/types';

import { APP_SETTING_KEYS } from '../../common/constants/app-settings.constants';
import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { ensureSafeUrl, PrivateAddressException } from '../../common/utils/ssrf.utils';
import type { OidcProvider } from '../../db/schema';
import { AppSettingsRepository } from './app-settings.repository';
import { OidcProviderRepository } from './oidc-provider.repository';

export type OidcProviderWithRelay = OidcProvider & { mobileCallbackRelay: boolean };

const OIDC_TEST_TIMEOUT_MS = 10_000;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
const TLS_TRUST_ERROR_CODES = new Set([
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

@Injectable()
export class OidcProviderService {
  private readonly logger = new Logger(OidcProviderService.name);

  constructor(
    private readonly repo: OidcProviderRepository,
    private readonly config: ConfigService,
    @Optional() private readonly appSettingsRepo?: AppSettingsRepository,
  ) {}

  async findAll(): Promise<OidcProviderWithRelay[]> {
    const [providers, relayProviderIds] = await Promise.all([this.repo.findAll(), this.readRelayEnabledProviderIds()]);
    return providers.map((provider) => this.withRelayFlag(provider, relayProviderIds));
  }

  async findEnabled(): Promise<OidcProviderWithRelay[]> {
    const [providers, relayProviderIds] = await Promise.all([this.repo.findEnabled(), this.readRelayEnabledProviderIds()]);
    return providers.map((provider) => this.withRelayFlag(provider, relayProviderIds));
  }

  async findBySlugOrFail(slug: string): Promise<OidcProviderWithRelay> {
    const [provider, relayProviderIds] = await Promise.all([this.repo.findBySlug(slug), this.readRelayEnabledProviderIds()]);
    if (!provider) throw new NotFoundException(`OIDC provider '${slug}' not found`);
    return this.withRelayFlag(provider, relayProviderIds);
  }

  async findByIdOrFail(id: number): Promise<OidcProviderWithRelay> {
    const [provider, relayProviderIds] = await Promise.all([this.repo.findById(id), this.readRelayEnabledProviderIds()]);
    if (!provider) throw new NotFoundException(`OIDC provider #${id} not found`);
    return this.withRelayFlag(provider, relayProviderIds);
  }

  async findByIssuerUri(issuerUri: string): Promise<OidcProviderWithRelay | undefined> {
    const [provider, relayProviderIds] = await Promise.all([this.repo.findByIssuerUri(issuerUri), this.readRelayEnabledProviderIds()]);
    return provider ? this.withRelayFlag(provider, relayProviderIds) : undefined;
  }

  async create(data: {
    slug: string;
    displayName: string;
    enabled?: boolean;
    issuerUri: string;
    clientId: string;
    clientSecret?: string;
    scopes?: string;
    iconUrl?: string;
    claimMapping?: OidcClaimMapping;
    autoProvision?: OidcAutoProvision;
    mobileCallbackRelay?: boolean;
  }): Promise<OidcProviderWithRelay> {
    this.validateSlug(data.slug);

    const existing = await this.repo.findBySlug(data.slug);
    if (existing) throw new ConflictException(`Provider slug '${data.slug}' already exists`);

    const { mobileCallbackRelay, ...providerData } = data;
    const created = await this.repo.create(providerData);
    const enabled = mobileCallbackRelay === true;
    if (enabled) {
      await this.setRelayEnabledForProviderId(created.id, true);
    }
    return { ...created, mobileCallbackRelay: enabled };
  }

  async update(
    slug: string,
    data: {
      displayName?: string;
      enabled?: boolean;
      issuerUri?: string;
      clientId?: string;
      clientSecret?: string | null;
      scopes?: string;
      iconUrl?: string | null;
      claimMapping?: OidcClaimMapping;
      autoProvision?: OidcAutoProvision;
      mobileCallbackRelay?: boolean;
    },
  ): Promise<OidcProviderWithRelay> {
    const provider = await this.findBySlugOrFail(slug);
    const { mobileCallbackRelay, ...providerData } = data;
    const updated = Object.keys(providerData).length > 0 ? await this.repo.update(provider.id, providerData) : provider;
    if (!updated) throw new NotFoundException(`OIDC provider '${slug}' not found`);

    let effectiveRelay = provider.mobileCallbackRelay;
    if (mobileCallbackRelay !== undefined) {
      await this.setRelayEnabledForProviderId(provider.id, mobileCallbackRelay);
      effectiveRelay = mobileCallbackRelay;
    }
    return { ...updated, mobileCallbackRelay: effectiveRelay };
  }

  async remove(slug: string) {
    const provider = await this.findBySlugOrFail(slug);
    const identityCount = await this.repo.countLinkedIdentities(provider.id);
    if (identityCount > 0) {
      throw new BadRequestException(`Cannot delete provider '${slug}': ${identityCount} user(s) have linked identities. Unlink all users first.`);
    }
    const removed = await this.repo.remove(provider.id);
    if (!removed) throw new NotFoundException(`OIDC provider '${slug}' not found`);
    await this.setRelayEnabledForProviderId(provider.id, false);
  }

  async reorder(orderedSlugs: string[]) {
    const providers = await this.repo.findAll();
    const slugToId = new Map(providers.map((p) => [p.slug, p.id]));
    const orderedIds: number[] = [];
    for (const slug of orderedSlugs) {
      const id = slugToId.get(slug);
      if (id === undefined) throw new BadRequestException(`Unknown provider slug: '${slug}'`);
      orderedIds.push(id);
    }
    await this.repo.reorder(orderedIds);
  }

  async testConnection(issuerUri: string) {
    if (!issuerUri) throw new BadRequestException('Issuer URI is required');

    const isProduction = this.config.get<string>('app.nodeEnv') === 'production';
    const allowPrivateOidcIssuers = !isProduction || this.config.get<boolean>('app.oidcAllowLocalIssuers') === true;

    let parsed: URL;
    try {
      parsed = await ensureSafeUrl(issuerUri, { allowLocal: allowPrivateOidcIssuers, allowPrivate: allowPrivateOidcIssuers });
    } catch (err) {
      if (err instanceof PrivateAddressException) {
        throw new BadRequestException({
          message: 'Issuer URL resolves to a private or local address. To allow private network OIDC providers, set OIDC_ALLOW_LOCAL_ISSUERS=true.',
          errorCode: OidcErrorCode.PRIVATE_ISSUER_ADDRESS,
        });
      }
      throw err;
    }

    const normalized = parsed.href.replace(/\/$/, '');
    const discoveryUrl = `${normalized}/.well-known/openid-configuration`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OIDC_TEST_TIMEOUT_MS);
    const start = Date.now();

    try {
      // codeql[js/request-forgery] - issuerUri is validated by ensureSafeUrl before this point
      const res = await fetch(discoveryUrl, { signal: controller.signal, redirect: 'manual' });
      if (!res.ok) throw new BadRequestException(`Provider returned HTTP ${res.status}`);

      const json: unknown = await res.json();
      if (!isOidcDiscoveryDoc(json)) throw new BadRequestException('Provider returned an invalid discovery document');

      this.logger.log(
        `[oidc_provider.test_connection] [end] issuerUri="${sanitizeLogValue(issuerUri)}" durationMs=${Date.now() - start} - connection test succeeded`,
      );
      return {
        success: true,
        issuer: json.issuer,
        authorizationEndpoint: json.authorization_endpoint,
        tokenEndpoint: (json as Record<string, unknown>).token_endpoint as string | undefined,
        userinfoEndpoint: (json as Record<string, unknown>).userinfo_endpoint as string | undefined,
        jwksUri: (json as Record<string, unknown>).jwks_uri as string | undefined,
        supportedScopes: (json as Record<string, unknown>).scopes_supported as string[] | undefined,
        supportedGrantTypes: (json as Record<string, unknown>).grant_types_supported as string[] | undefined,
        codeChallengeMethodsSupported: (json as Record<string, unknown>).code_challenge_methods_supported as string[] | undefined,
        backchannelLogoutSupported: (json as Record<string, unknown>).backchannel_logout_supported as boolean | undefined,
      };
    } catch (err) {
      const durationMs = Date.now() - start;
      const errorClass = err instanceof Error ? err.constructor.name : 'UnknownError';
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof BadRequestException) {
        this.logger.warn(
          `[oidc_provider.test_connection] [fail] issuerUri="${sanitizeLogValue(issuerUri)}" durationMs=${durationMs} errorClass=${errorClass} error="${sanitizeLogValue(message)}" - test rejected`,
        );
        throw err;
      }
      this.logger.warn(
        `[oidc_provider.test_connection] [fail] issuerUri="${sanitizeLogValue(issuerUri)}" durationMs=${durationMs} errorClass=${errorClass} error="${sanitizeLogValue(message)}" - test failed`,
      );
      if (hasTlsTrustError(err)) {
        throw new BadRequestException({
          message: 'The OIDC provider TLS certificate is not trusted by BookOrbit.',
          errorCode: OidcErrorCode.TLS_CERTIFICATE_UNTRUSTED,
        });
      }
      throw new BadRequestException(`OIDC connection test failed: ${message}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  // Group mapping operations scoped to a provider
  async listGroupMappings(slug: string) {
    const provider = await this.findBySlugOrFail(slug);
    return this.repo.findGroupMappingsByProvider(provider.id);
  }

  async createGroupMapping(slug: string, oidcGroupClaim: string, permissionName: string) {
    const provider = await this.findBySlugOrFail(slug);
    return this.repo.createGroupMapping(provider.id, oidcGroupClaim, permissionName);
  }

  async updateGroupMapping(slug: string, mappingId: number, permissionName: string) {
    const provider = await this.findBySlugOrFail(slug);
    const updated = await this.repo.updateGroupMapping(mappingId, provider.id, permissionName);
    if (!updated) throw new NotFoundException(`Group mapping #${mappingId} not found for provider '${slug}'`);
    return updated;
  }

  async deleteGroupMapping(slug: string, mappingId: number) {
    const provider = await this.findBySlugOrFail(slug);
    const deleted = await this.repo.deleteGroupMapping(mappingId, provider.id);
    if (!deleted) throw new NotFoundException(`Group mapping #${mappingId} not found for provider '${slug}'`);
  }

  private validateSlug(slug: string) {
    if (slug.length < 2 || slug.length > 100) {
      throw new BadRequestException('Slug must be between 2 and 100 characters');
    }
    if (!SLUG_PATTERN.test(slug)) {
      throw new BadRequestException('Slug must be lowercase alphanumeric with hyphens, and must start/end with a letter or number');
    }
  }

  private withRelayFlag(provider: OidcProvider, relayProviderIds: Set<number>): OidcProviderWithRelay {
    return { ...provider, mobileCallbackRelay: relayProviderIds.has(provider.id) };
  }

  private async readRelayEnabledProviderIds(): Promise<Set<number>> {
    if (!this.appSettingsRepo) return new Set();
    const row = await this.appSettingsRepo.findByKey(APP_SETTING_KEYS.OIDC_MOBILE_CALLBACK_RELAY_PROVIDERS);
    if (!row?.value) return new Set();
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((item): item is number => typeof item === 'number' && Number.isInteger(item) && item > 0));
      }
    } catch {
      this.logger.warn('[oidc_provider.relay_config] [fail] error="invalid JSON stored" - falling back to disabled relay');
    }
    return new Set();
  }

  private async setRelayEnabledForProviderId(providerId: number, enabled: boolean): Promise<void> {
    if (!this.appSettingsRepo) return;
    const providerIds = await this.readRelayEnabledProviderIds();
    if (enabled) {
      providerIds.add(providerId);
    } else {
      providerIds.delete(providerId);
    }
    await this.appSettingsRepo.upsert(APP_SETTING_KEYS.OIDC_MOBILE_CALLBACK_RELAY_PROVIDERS, JSON.stringify([...providerIds].sort((a, b) => a - b)));
  }
}

function isOidcDiscoveryDoc(val: unknown): val is { issuer: string; authorization_endpoint: string } {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as Record<string, unknown>)['issuer'] === 'string' &&
    typeof (val as Record<string, unknown>)['authorization_endpoint'] === 'string'
  );
}

function hasTlsTrustError(error: unknown): boolean {
  const pending = [error];
  const visited = new Set<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== 'object' || current === null || visited.has(current)) continue;
    visited.add(current);

    const errorLike = current as { cause?: unknown; code?: unknown; errors?: unknown };
    if (typeof errorLike.code === 'string' && TLS_TRUST_ERROR_CODES.has(errorLike.code)) return true;
    if (errorLike.cause !== undefined) pending.push(errorLike.cause);
    if (Array.isArray(errorLike.errors)) pending.push(...errorLike.errors);
  }

  return false;
}
