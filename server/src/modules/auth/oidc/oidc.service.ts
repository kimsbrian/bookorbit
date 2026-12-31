import { OidcCallbackDto } from '../dto/oidc-callback.dto';
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { compare } from 'bcryptjs';
import type { FastifyReply } from 'fastify';
import { AuditAction, AuditResource, AuthenticationMethod, OidcCallbackResponse, OidcErrorCode, Permission } from '@bookorbit/types';
import type { OidcAutoProvision, OidcClaimMapping } from '@bookorbit/types';

import { AUDIT_EVENT, AuditEventsService } from '../../audit/audit-events.service';
import { OidcProviderService } from '../../app-settings/oidc-provider.service';
import { OidcIdentityRepository } from '../../user/oidc-identity.repository';
import { UserService } from '../../user/user.service';
import { AuthService } from '../auth.service';
import { BackchannelLogoutService } from './backchannel-logout.service';
import { OidcClaimExtractorService } from './oidc-claim-extractor.service';
import { isAllowedRedirectUri } from './redirect-uri';
import { OidcDiscoveryService } from './oidc-discovery.service';
import { OidcGroupMappingService } from './oidc-group-mapping.service';
import { OidcRelayService } from './oidc-relay.service';
import { OidcStateService } from './oidc-state.service';
import { OidcTokenClientService } from './oidc-token-client.service';
import { OidcTokenValidatorService } from './oidc-token-validator.service';
import { AuthenticationPolicyService } from '../../../common/services/authentication-policy.service';
import { appConfig } from '../../../config/config';

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const directCode = (error as { code?: unknown }).code;
  if (directCode === '23505') return true;
  if (!(error instanceof Error)) return false;
  const causeCode = (error.cause as { code?: unknown } | undefined)?.code;
  return causeCode === '23505';
}

function toThrowable(error: unknown, fallbackMessage: string): Error {
  return error instanceof Error ? error : new UnauthorizedException(fallbackMessage);
}

function isGoogleIssuer(issuer: string): boolean {
  const normalized = issuer.trim().replace(/\/+$/, '').toLowerCase();
  return normalized === 'https://accounts.google.com' || normalized === 'accounts.google.com';
}

function extractEligibleGoogleLinkingEmail(idTokenClaims: Record<string, unknown>): string | null {
  if (idTokenClaims.email_verified !== true) return null;
  const rawEmail = typeof idTokenClaims.email === 'string' ? idTokenClaims.email.trim().toLowerCase() : '';
  if (!rawEmail) return null;

  const isGmail = rawEmail.endsWith('@gmail.com') || rawEmail.endsWith('@googlemail.com');
  const hasHostedDomain = typeof idTokenClaims.hd === 'string' && idTokenClaims.hd.trim().length > 0;
  if (!isGmail && !hasHostedDomain) return null;

  return rawEmail;
}

@Injectable()
export class OidcService {
  private readonly logger = new Logger(OidcService.name);
  private readonly appUrl: string;
  private readonly nativeRedirectUri: string;

  constructor(
    private readonly providerService: OidcProviderService,
    private readonly discovery: OidcDiscoveryService,
    private readonly tokenClient: OidcTokenClientService,
    private readonly tokenValidator: OidcTokenValidatorService,
    private readonly claimExtractor: OidcClaimExtractorService,
    private readonly stateService: OidcStateService,
    private readonly groupMapping: OidcGroupMappingService,
    private readonly backchannelLogout: BackchannelLogoutService,
    private readonly identityRepo: OidcIdentityRepository,
    private readonly userService: UserService,
    private readonly authService: AuthService,
    private readonly auditEvents: AuditEventsService,
    @Inject(appConfig.KEY) appConfiguration: ConfigType<typeof appConfig>,
    private readonly authenticationPolicy: AuthenticationPolicyService,
    @Optional() private readonly relayService?: OidcRelayService,
  ) {
    this.appUrl = appConfiguration.appUrl.replace(/\/$/, '');
    this.nativeRedirectUri = appConfiguration.nativeRedirectUri;
  }

  async generateState(providerSlug: string): Promise<{ state: string; authorizationEndpoint: string }> {
    const provider = await this.providerService.findBySlugOrFail(providerSlug);
    if (!provider.enabled) throw new UnauthorizedException('OIDC provider is not enabled');
    const [state, disc] = await Promise.all([this.stateService.generate(provider.id), this.discovery.getDiscoveryDoc(provider.issuerUri)]);
    const authorizationEndpoint =
      provider.mobileCallbackRelay && this.relayService ? this.relayService.getAuthorizeUrl() : disc.authorizationEndpoint;
    return { state, authorizationEndpoint };
  }

  async generateLinkState(
    userId: number,
    providerSlug: string,
  ): Promise<{ state: string; authorizationEndpoint: string; clientId: string; scopes: string }> {
    const provider = await this.providerService.findBySlugOrFail(providerSlug);
    if (!provider.enabled) throw new UnauthorizedException('OIDC provider is not enabled');

    const user = await this.userService.findById(userId);
    if (user?.provisioningMethod === 'shared') {
      throw new BadRequestException('Shared accounts cannot link OIDC identities');
    }

    const existing = await this.identityRepo.findByUserAndProvider(userId, provider.id);
    if (existing) throw new BadRequestException('You already have an identity linked to this provider');

    const [state, disc] = await Promise.all([
      this.stateService.generate(provider.id, { mode: 'link', userId }),
      this.discovery.getDiscoveryDoc(provider.issuerUri),
    ]);
    return { state, authorizationEndpoint: disc.authorizationEndpoint, clientId: provider.clientId, scopes: provider.scopes };
  }

  async generatePreviewState(providerSlug: string): Promise<{ state: string; authorizationEndpoint: string }> {
    const provider = await this.providerService.findBySlugOrFail(providerSlug);
    if (!provider.enabled) throw new UnauthorizedException('OIDC provider is not enabled');
    const [state, disc] = await Promise.all([
      this.stateService.generate(provider.id, { mode: 'preview' }),
      this.discovery.getDiscoveryDoc(provider.issuerUri),
    ]);
    return { state, authorizationEndpoint: disc.authorizationEndpoint };
  }

  handleBackchannelLogout(logoutToken: string): Promise<void> {
    return this.backchannelLogout.handleLogout(logoutToken);
  }

  async getLinkedIdentities(userId: number) {
    return this.identityRepo.findByUser(userId);
  }

  async unlinkIdentity(
    userId: number,
    providerId: number,
    password: string | undefined,
    authenticationMethod: AuthenticationMethod = AuthenticationMethod.Legacy,
  ): Promise<void> {
    if (this.authenticationPolicy.isPasswordLoginEnabled() && authenticationMethod !== AuthenticationMethod.Oidc) {
      if (!password) throw new BadRequestException('Password confirmation is required');
      const hash = await this.userService.findPasswordHashById(userId);
      if (!hash) throw new BadRequestException('User not found');

      const valid = await compare(password, hash);
      if (!valid) throw new BadRequestException('Incorrect password');
    }

    const identity = await this.identityRepo.findByUserAndProvider(userId, providerId);
    if (!identity) throw new NotFoundException('No identity linked to this provider');

    await this.identityRepo.remove(userId, providerId);

    // Clean up provider-scoped permission grants
    await this.groupMapping.removeProviderGrants(userId, providerId);

    this.auditEvents.emit(AUDIT_EVENT, {
      userId,
      actorUsername: 'self',
      action: AuditAction.OidcIdentityUnlinked,
      resource: AuditResource.OidcIdentity,
      resourceId: userId,
      description: `User unlinked OIDC identity (issuer: ${identity.oidcIssuer ?? 'unknown'})`,
    });
  }

  async handleCallback(params: OidcCallbackDto, reply: FastifyReply): Promise<OidcCallbackResponse> {
    const stateResult = await this.stateService.validateAndConsume(params.state);
    if (!stateResult.valid || !stateResult.providerId) {
      throw new UnauthorizedException({
        message: 'Your login session expired. Please try signing in again.',
        errorCode: OidcErrorCode.STATE_EXPIRED,
      });
    }

    const provider = await this.providerService.findByIdOrFail(stateResult.providerId);
    if (!provider.enabled) throw new UnauthorizedException('OIDC provider is not enabled');

    const claimMapping = provider.claimMapping as OidcClaimMapping;
    const autoProvision = provider.autoProvision as OidcAutoProvision;

    if (!isAllowedRedirectUri(params.redirectUri, { appUrl: this.appUrl, nativeRedirectUri: this.nativeRedirectUri })) {
      throw new BadRequestException(`Redirect URI is not allowed: ${params.redirectUri}`);
    }

    const disc = await this.discovery.getDiscoveryDoc(provider.issuerUri);

    let exchangeCode = params.code;
    let exchangeRedirectUri = params.redirectUri;
    const isRelayBound = stateResult.meta?.relayBound === true;

    if (isRelayBound) {
      if (!provider.mobileCallbackRelay || !this.relayService || params.redirectUri !== this.nativeRedirectUri) {
        throw new UnauthorizedException({
          message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
          errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
        });
      }
      try {
        const redeemed = await this.relayService.redeemRelayCode({
          relayCode: params.code,
          state: params.state,
          codeVerifier: params.codeVerifier,
          nonce: params.nonce,
          redirectUri: params.redirectUri,
          providerId: provider.id,
          issuer: disc.issuer,
          clientId: provider.clientId,
        });
        exchangeCode = redeemed.upstreamCode;
        exchangeRedirectUri = redeemed.upstreamRedirectUri;
      } catch {
        throw new UnauthorizedException({
          message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
          errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
        });
      }
    } else if (provider.mobileCallbackRelay && params.redirectUri === this.nativeRedirectUri) {
      throw new UnauthorizedException({
        message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
        errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
      });
    }

    let tokens: Awaited<ReturnType<typeof this.tokenClient.exchangeCode>>;
    try {
      tokens = await this.tokenClient.exchangeCode({
        code: exchangeCode,
        codeVerifier: params.codeVerifier,
        redirectUri: exchangeRedirectUri,
        tokenEndpoint: disc.tokenEndpoint,
        clientId: provider.clientId,
        clientSecret: provider.clientSecret ?? '',
      });
    } catch {
      throw new UnauthorizedException({
        message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
        errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
      });
    }

    const idTokenClaims = await this.tokenValidator.validateIdToken(tokens.idToken, {
      issuer: disc.issuer,
      clientId: provider.clientId,
      nonce: params.nonce,
      jwksUri: disc.jwksUri,
    });

    const idTokenSubject = typeof idTokenClaims.sub === 'string' ? idTokenClaims.sub : '';
    let userInfoClaims: Record<string, unknown> = {};
    if (disc.userinfoEndpoint) {
      const fetchedUserInfo = await this.tokenClient.fetchUserInfo(disc.userinfoEndpoint, tokens.accessToken);
      const userInfoSubject = typeof fetchedUserInfo.sub === 'string' ? fetchedUserInfo.sub : '';
      if (!userInfoSubject || userInfoSubject !== idTokenSubject) {
        this.logger.warn(
          '[auth.oidc_callback] [fail] errorClass=UnauthorizedException error="userinfo sub mismatch or missing" - OIDC callback failed',
        );
        throw new UnauthorizedException({
          message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
          errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
        });
      }
      userInfoClaims = fetchedUserInfo;
    }

    const claims = this.claimExtractor.extract(idTokenClaims as Record<string, unknown>, userInfoClaims, claimMapping);
    if (!claims.subject) {
      this.logger.warn('[auth.oidc_callback] [fail] errorClass=UnauthorizedException error="missing sub claim" - OIDC callback failed');
      throw new UnauthorizedException({
        message: 'Could not complete sign-in with your provider. Please try again or contact your administrator.',
        errorCode: OidcErrorCode.TOKEN_EXCHANGE_FAILED,
      });
    }

    const mode = (stateResult.meta?.mode as string) ?? 'login';

    if (mode === 'preview') {
      return {
        mode: 'preview',
        claims: {
          raw: { ...(idTokenClaims as Record<string, unknown>), ...userInfoClaims },
          mapped: { username: claims.username, name: claims.name, email: claims.email, groups: claims.groups },
        },
      };
    }

    if (mode === 'link') {
      const targetUserId = stateResult.meta?.userId as number;
      await this.identityRepo.create({
        userId: targetUserId,
        providerId: provider.id,
        oidcSubject: claims.subject,
        oidcIssuer: disc.issuer,
      });

      // Also update avatar if available
      if (claims.avatarUrl) {
        await this.userService.linkOidcIdentity(targetUserId, claims.subject, disc.issuer, claims.avatarUrl);
      }

      this.auditEvents.emit(AUDIT_EVENT, {
        userId: targetUserId,
        actorUsername: 'self',
        action: AuditAction.OidcIdentityLinked,
        resource: AuditResource.OidcIdentity,
        resourceId: targetUserId,
        description: `User linked OIDC identity (issuer: ${disc.issuer}, subject: ${claims.subject})`,
      });

      return { mode: 'link', linked: true };
    }

    // Default: login flow
    const user = await this.findOrProvisionUser(claims, idTokenClaims as Record<string, unknown>, provider, disc.issuer, autoProvision);

    const sid = (idTokenClaims as Record<string, unknown>).sid ? String((idTokenClaims as Record<string, unknown>).sid) : undefined;
    const authResult = await this.authService.issueTokensForUser(user.id, reply, AuthenticationMethod.Oidc, params, {
      providerId: provider.id,
      oidcSubject: claims.subject,
      oidcIssuer: disc.issuer,
      oidcSessionId: sid,
      idTokenHint: tokens.idToken,
      idpRefreshToken: tokens.refreshToken ?? null,
    });

    this.auditEvents.emit(AUDIT_EVENT, {
      userId: user.id,
      actorUsername: user.username,
      action: AuditAction.OidcLogin,
      resource: AuditResource.OidcIdentity,
      resourceId: user.id,
      description: `User logged in via OIDC (issuer: ${disc.issuer})`,
    });

    return { mode: 'login' as const, ...authResult } as OidcCallbackResponse;
  }

  private async findLocalLinkingCandidate(claims: { username: string }, idTokenClaims: Record<string, unknown>, providerId: number, issuer: string) {
    if (isGoogleIssuer(issuer)) {
      const verifiedEmail = extractEligibleGoogleLinkingEmail(idTokenClaims);
      if (!verifiedEmail) return null;
      const byEmail = await this.userService.findByEmailIgnoreCase(verifiedEmail);
      if (!byEmail || !byEmail.active || byEmail.provisioningMethod === 'shared' || byEmail.isSuperuser) {
        return null;
      }
      const existingProviderIdentity = await this.identityRepo.findByUserAndProvider(byEmail.id, providerId);
      if (existingProviderIdentity) return null;
      return byEmail;
    }

    const byUsername = await this.userService.findByUsernameExact(claims.username);
    if (!byUsername || byUsername.provisioningMethod === 'shared') {
      return null;
    }
    return byUsername;
  }

  private async findOrProvisionUser(
    claims: { subject: string; username: string; name: string; email?: string; avatarUrl?: string; groups: string[] },
    idTokenClaims: Record<string, unknown>,
    provider: Awaited<ReturnType<OidcProviderService['findByIdOrFail']>>,
    issuer: string,
    autoProvision: OidcAutoProvision,
  ) {
    // Look up by identity table first
    const identity = await this.identityRepo.findByProviderAndSubject(provider.id, claims.subject);
    let user = identity ? await this.userService.findById(identity.userId) : null;

    if (!user && autoProvision.allowLocalLinking) {
      const candidate = await this.findLocalLinkingCandidate(claims, idTokenClaims, provider.id, issuer);
      if (candidate) {
        let linkConflict: unknown;
        try {
          await this.identityRepo.create({
            userId: candidate.id,
            providerId: provider.id,
            oidcSubject: claims.subject,
            oidcIssuer: issuer,
          });
          // Also maintain legacy columns for backward compatibility
          await this.userService.linkOidcIdentity(candidate.id, claims.subject, issuer, claims.avatarUrl);

          this.auditEvents.emit(AUDIT_EVENT, {
            userId: candidate.id,
            actorUsername: candidate.username,
            action: AuditAction.OidcIdentityLinked,
            resource: AuditResource.OidcIdentity,
            resourceId: candidate.id,
            description: isGoogleIssuer(issuer)
              ? `OIDC identity auto-linked to existing local account by verified email (issuer: ${issuer})`
              : `OIDC identity auto-linked to existing local account (issuer: ${issuer})`,
          });
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          linkConflict = error;
        }
        const recheckIdentity = await this.identityRepo.findByProviderAndSubject(provider.id, claims.subject);
        user = recheckIdentity ? await this.userService.findById(recheckIdentity.userId) : null;
        if (!user && linkConflict) {
          throw toThrowable(linkConflict, 'OIDC identity conflict');
        }
      }
    }

    let createdUser = false;
    if (!user && autoProvision.enabled) {
      try {
        const rawUser = await this.userService.createOidcUser({
          username: claims.username,
          name: claims.name,
          email: claims.email,
          oidcSubject: claims.subject,
          oidcIssuer: issuer,
          avatarUrl: claims.avatarUrl,
        });
        createdUser = true;

        // Create identity link in new table
        await this.identityRepo.create({
          userId: rawUser.id,
          providerId: provider.id,
          oidcSubject: claims.subject,
          oidcIssuer: issuer,
        });

        user = await this.userService.findById(rawUser.id);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const recheckIdentity = await this.identityRepo.findByProviderAndSubject(provider.id, claims.subject);
        user = recheckIdentity ? await this.userService.findById(recheckIdentity.userId) : null;
        if (!user) {
          throw new UnauthorizedException({
            message: 'Your account has not been set up. Contact your administrator for access.',
            errorCode: OidcErrorCode.USER_NOT_PROVISIONED,
          });
        }
      }

      if (createdUser && autoProvision.defaultPermissionNames?.length) {
        await this.userService.setPermissionsDirectly(user!.id, autoProvision.defaultPermissionNames as Permission[]);
      }

      if (createdUser && user) {
        this.auditEvents.emit(AUDIT_EVENT, {
          userId: user.id,
          actorUsername: user.username,
          action: AuditAction.OidcUserProvisioned,
          resource: AuditResource.OidcIdentity,
          resourceId: user.id,
          description: `User auto-provisioned via OIDC (issuer: ${issuer}, subject: ${claims.subject})`,
        });
      }
    }

    if (!user) {
      throw new UnauthorizedException({
        message: 'Your account has not been set up. Contact your administrator for access.',
        errorCode: OidcErrorCode.USER_NOT_PROVISIONED,
      });
    }

    if (user.provisioningMethod === 'shared') {
      throw new UnauthorizedException('Shared accounts cannot sign in with OIDC.');
    }

    if (!user.active) {
      throw new UnauthorizedException({
        message: 'Your account has been deactivated. Contact your administrator.',
        errorCode: OidcErrorCode.USER_INACTIVE,
      });
    }

    await this.groupMapping.syncUserGroups(user.id, provider.id, claims.groups);

    return user;
  }
}
