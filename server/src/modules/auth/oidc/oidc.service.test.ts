import { BadRequestException, UnauthorizedException } from '@nestjs/common';

import { OidcService } from './oidc.service';

const APP_URL = 'http://localhost:6263';
const VALID_REDIRECT_URI = `${APP_URL}/oauth2-callback`;
const NATIVE_REDIRECT_URI = 'bookorbit://oauth2-callback';

const PROVIDER = {
  id: 1,
  slug: 'keycloak',
  displayName: 'Keycloak',
  enabled: true,
  issuerUri: 'https://issuer.example',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  scopes: 'openid profile email',
  iconUrl: null,
  claimMapping: { username: 'preferred_username', name: 'name', email: 'email', groups: 'groups' },
  autoProvision: { enabled: false, allowLocalLinking: false, defaultPermissionNames: [] },
  displayOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function makeService() {
  const providerService = {
    findBySlugOrFail: vi.fn().mockResolvedValue(PROVIDER),
    findByIdOrFail: vi.fn().mockResolvedValue(PROVIDER),
    findByIssuerUri: vi.fn().mockResolvedValue(PROVIDER),
  };
  const discovery = {
    getDiscoveryDoc: vi.fn().mockResolvedValue({
      issuer: 'https://issuer.example',
      authorizationEndpoint: 'https://issuer.example/auth',
      tokenEndpoint: 'https://issuer.example/token',
      jwksUri: 'https://issuer.example/jwks',
    }),
  };
  const tokenClient = {
    exchangeCode: vi.fn().mockResolvedValue({ idToken: 'id-token', accessToken: 'access-token' }),
    fetchUserInfo: vi.fn().mockResolvedValue({}),
  };
  const tokenValidator = {
    validateIdToken: vi.fn().mockResolvedValue({ sub: 'sub-1' }),
  };
  const claimExtractor = {
    extract: vi.fn().mockReturnValue({ subject: 'sub-1', username: 'u1', name: 'User One', email: 'u1@example.com', groups: [] }),
  };
  const stateService = {
    generate: vi.fn().mockResolvedValue('state-token'),
    validateAndConsume: vi.fn().mockResolvedValue({ valid: true, providerId: 1 }),
  };

  const groupMapping = {
    syncUserGroups: vi.fn().mockResolvedValue(undefined),
    removeProviderGrants: vi.fn().mockResolvedValue(undefined),
  };
  const backchannelLogout = {
    handleLogout: vi.fn().mockResolvedValue(undefined),
  };
  const identityRepo = {
    findByProviderAndSubject: vi.fn().mockResolvedValue(null),
    findByIssuerAndSubject: vi.fn().mockResolvedValue(null),
    findByUser: vi.fn().mockResolvedValue([]),
    findByUserAndProvider: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({ id: 1 }),
    remove: vi.fn().mockResolvedValue({ id: 1 }),
    countByUser: vi.fn().mockResolvedValue(1),
  };
  const userService = {
    findById: vi.fn(),
    findByUsernameExact: vi.fn(),
    findByEmailIgnoreCase: vi.fn(),
    linkOidcIdentity: vi.fn(),
    findPasswordHashById: vi.fn(),
    createOidcUser: vi.fn(),
    setPermissionsDirectly: vi.fn(),
  };
  const authService = {
    issueTokensForUser: vi.fn().mockResolvedValue({ accessToken: 'token', user: {} }),
  };
  const auditEvents = {
    emit: vi.fn(),
  };
  const appConfiguration = { appUrl: APP_URL, nativeRedirectUri: NATIVE_REDIRECT_URI };
  const authenticationPolicy = {
    isPasswordLoginEnabled: vi.fn().mockReturnValue(true),
  };

  const service = new OidcService(
    providerService as never,
    discovery as never,
    tokenClient as never,
    tokenValidator as never,
    claimExtractor as never,
    stateService as never,
    groupMapping as never,
    backchannelLogout as never,
    identityRepo as never,
    userService as never,
    authService as never,
    auditEvents as never,
    appConfiguration as never,
    authenticationPolicy as never,
  );

  return {
    service,
    providerService,
    claimExtractor,
    userService,
    authService,
    stateService,
    auditEvents,
    discovery,
    tokenClient,
    tokenValidator,
    identityRepo,
    groupMapping,
    authenticationPolicy,
  };
}

const BASE_CALLBACK = {
  code: 'code',
  codeVerifier: 'verifier',
  redirectUri: VALID_REDIRECT_URI,
  nonce: 'nonce',
  state: 'state',
};

describe('OidcService', () => {
  describe('generateState', () => {
    it('throws when provider is disabled', async () => {
      const { service, providerService } = makeService();
      providerService.findBySlugOrFail.mockResolvedValue({ ...PROVIDER, enabled: false });
      await expect(service.generateState('keycloak')).rejects.toThrow(UnauthorizedException);
    });

    it('returns state and authorizationEndpoint', async () => {
      const { service } = makeService();
      const result = await service.generateState('keycloak');
      expect(result).toMatchObject({ state: 'state-token', authorizationEndpoint: 'https://issuer.example/auth' });
    });
  });

  describe('generateLinkState', () => {
    it('generates state with link mode meta', async () => {
      const { service, stateService } = makeService();
      stateService.generate.mockResolvedValue('link-state');
      const result = await service.generateLinkState(42, 'keycloak');
      expect(stateService.generate).toHaveBeenCalledWith(1, { mode: 'link', userId: 42 });
      expect(result.state).toBe('link-state');
    });

    it('throws when already linked to provider', async () => {
      const { service, identityRepo } = makeService();
      identityRepo.findByUserAndProvider.mockResolvedValue({ id: 1 });
      await expect(service.generateLinkState(42, 'keycloak')).rejects.toThrow(BadRequestException);
    });
  });

  describe('generatePreviewState', () => {
    it('generates state with preview mode meta', async () => {
      const { service, stateService } = makeService();
      stateService.generate.mockResolvedValue('preview-state');
      const result = await service.generatePreviewState('keycloak');
      expect(stateService.generate).toHaveBeenCalledWith(1, { mode: 'preview' });
      expect(result.state).toBe('preview-state');
    });
  });

  describe('handleCallback', () => {
    it('rejects callback when state is invalid', async () => {
      const { service, stateService } = makeService();
      stateService.validateAndConsume.mockResolvedValue({ valid: false });
      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
    });

    it('rejects callback when redirectUri does not match allowed app URL', async () => {
      const { service } = makeService();
      await expect(service.handleCallback({ ...BASE_CALLBACK, redirectUri: 'https://evil.example/callback' }, {} as never)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('accepts the native redirect URI so iOS can complete the flow', async () => {
      const { service, identityRepo, userService, authService } = makeService();
      const user = { id: 5, username: 'u1', active: true, permissions: [] };
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 5 });
      userService.findById.mockResolvedValue(user);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at', user });

      const callback = { ...BASE_CALLBACK, redirectUri: NATIVE_REDIRECT_URI, clientKind: 'native' as const, deviceLabel: 'iOS' };
      const reply = {} as never;
      const result = await service.handleCallback(callback, reply);
      expect(authService.issueTokensForUser).toHaveBeenCalledWith(
        5,
        reply,
        'oidc',
        callback,
        expect.objectContaining({ providerId: expect.any(Number), oidcIssuer: expect.any(String), oidcSubject: expect.any(String) }),
      );

      expect(result).toMatchObject({ mode: 'login', accessToken: 'at' });
    });

    it('rejects a private-use scheme that is not the configured native redirect URI', async () => {
      const { service } = makeService();
      await expect(service.handleCallback({ ...BASE_CALLBACK, redirectUri: 'evil://oauth2-callback' }, {} as never)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects callback when extracted subject is missing', async () => {
      const { service, claimExtractor } = makeService();
      claimExtractor.extract.mockReturnValue({ subject: '', username: 'u1', name: 'User One', email: 'u1@example.com', groups: [] });
      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
    });

    it('consumes UserInfo claims when UserInfo sub matches the validated ID token sub', async () => {
      const { service, discovery, tokenValidator, tokenClient, claimExtractor, identityRepo, userService, authService } = makeService();
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://issuer.example',
        authorizationEndpoint: 'https://issuer.example/auth',
        tokenEndpoint: 'https://issuer.example/token',
        jwksUri: 'https://issuer.example/jwks',
        userinfoEndpoint: 'https://issuer.example/userinfo',
      });
      tokenValidator.validateIdToken.mockResolvedValue({ sub: 'sub-1' });
      tokenClient.fetchUserInfo.mockResolvedValue({ sub: 'sub-1', name: 'UserInfo Name' });
      const user = { id: 5, username: 'u1', active: true, permissions: [] };
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 5 });
      userService.findById.mockResolvedValue(user);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at', user });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);

      expect(claimExtractor.extract).toHaveBeenCalledWith({ sub: 'sub-1' }, { sub: 'sub-1', name: 'UserInfo Name' }, PROVIDER.claimMapping);
      expect(result).toMatchObject({ mode: 'login', accessToken: 'at' });
    });

    it.each([
      ['mismatched UserInfo subject', { sub: 'sub-other', email: 'attacker@example.com' }],
      ['missing UserInfo subject', { email: 'u1@example.com' }],
      ['empty UserInfo subject', { sub: '', email: 'u1@example.com' }],
    ])('rejects callback before consuming UserInfo claims when %s', async (_label, userInfoPayload) => {
      const { service, discovery, tokenValidator, tokenClient, claimExtractor, authService } = makeService();
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://issuer.example',
        authorizationEndpoint: 'https://issuer.example/auth',
        tokenEndpoint: 'https://issuer.example/token',
        jwksUri: 'https://issuer.example/jwks',
        userinfoEndpoint: 'https://issuer.example/userinfo',
      });
      tokenValidator.validateIdToken.mockResolvedValue({ sub: 'sub-1' });
      tokenClient.fetchUserInfo.mockResolvedValue(userInfoPayload);

      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
      expect(claimExtractor.extract).not.toHaveBeenCalled();
      expect(authService.issueTokensForUser).not.toHaveBeenCalled();
    });

    it('returns login mode response for existing identity', async () => {
      const { service, identityRepo, userService, authService } = makeService();
      const user = { id: 5, username: 'u1', active: true, permissions: [] };
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 5 });
      userService.findById.mockResolvedValue(user);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at', user: { id: 5 } });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);
      expect(result).toMatchObject({ mode: 'login', accessToken: 'at' });
    });

    it('returns preview mode response with raw+mapped claims', async () => {
      const { service, stateService, claimExtractor, tokenValidator } = makeService();
      stateService.validateAndConsume.mockResolvedValue({ valid: true, providerId: 1, meta: { mode: 'preview' } });
      tokenValidator.validateIdToken.mockResolvedValue({ sub: 'sub-1', email: 'u1@example.com' });
      claimExtractor.extract.mockReturnValue({ subject: 'sub-1', username: 'u1', name: 'User One', email: 'u1@example.com', groups: ['g1'] });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);
      expect(result).toMatchObject({ mode: 'preview', claims: { mapped: { username: 'u1', email: 'u1@example.com' } } });
    });

    it('returns link mode response and creates identity', async () => {
      const { service, stateService, identityRepo, auditEvents } = makeService();
      stateService.validateAndConsume.mockResolvedValue({ valid: true, providerId: 1, meta: { mode: 'link', userId: 42 } });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);
      expect(result).toMatchObject({ mode: 'link', linked: true });
      expect(identityRepo.create).toHaveBeenCalled();
      expect(auditEvents.emit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action: 'auth.oidc.identity_linked' }));
    });

    it('rejects inactive user', async () => {
      const { service, identityRepo, userService } = makeService();
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 5 });
      userService.findById.mockResolvedValue({ id: 5, username: 'u1', active: false, permissions: [] });
      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
    });

    it('rejects an existing linked shared account before issuing tokens', async () => {
      const { service, identityRepo, userService, authService } = makeService();
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 9 });
      userService.findById.mockResolvedValue({ id: 9, username: 'shared_reader', active: true, provisioningMethod: 'shared', permissions: [] });

      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
      expect(authService.issueTokensForUser).not.toHaveBeenCalled();
    });

    it('preserves existing provider + subject identity link for Google without email or username lookup', async () => {
      const { service, providerService, discovery, tokenValidator, claimExtractor, identityRepo, userService, authService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        id: 2,
        slug: 'google',
        issuerUri: 'https://accounts.google.com',
        autoProvision: { enabled: false, allowLocalLinking: false, defaultPermissionNames: [] },
      });
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
      });
      tokenValidator.validateIdToken.mockResolvedValue({ sub: 'google-sub-1', email: 'changed@gmail.com', email_verified: true });
      claimExtractor.extract.mockReturnValue({
        subject: 'google-sub-1',
        username: 'changed@gmail.com',
        name: 'Alice',
        email: 'changed@gmail.com',
        groups: [],
      });
      const existingUser = { id: 12, username: 'alice', email: 'original@gmail.com', active: true, provisioningMethod: 'local', permissions: [] };
      identityRepo.findByProviderAndSubject.mockResolvedValue({ userId: 12 });
      userService.findById.mockResolvedValue(existingUser);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at', user: existingUser });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);

      expect(result).toMatchObject({ mode: 'login', accessToken: 'at' });
      expect(userService.findByUsernameExact).not.toHaveBeenCalled();
      expect(userService.findByEmailIgnoreCase).not.toHaveBeenCalled();
    });

    it('for Google, links ONLY by verified email case-insensitively and skips username matching even when email matches another account username', async () => {
      const { service, providerService, discovery, tokenValidator, claimExtractor, identityRepo, userService, authService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        id: 2,
        slug: 'google',
        issuerUri: 'https://accounts.google.com',
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
      });
      tokenValidator.validateIdToken.mockResolvedValue({
        sub: 'google-sub-2',
        email: 'Alice@Gmail.com',
        email_verified: true,
      });
      claimExtractor.extract.mockReturnValue({
        subject: 'google-sub-2',
        username: 'Alice@Gmail.com',
        name: 'Alice',
        email: 'Alice@Gmail.com',
        groups: [],
      });

      const usernameCollisionUser = {
        id: 20,
        username: 'Alice@Gmail.com',
        email: 'someone-else@gmail.com',
        active: true,
        isSuperuser: false,
        provisioningMethod: 'local',
        permissions: [],
      };
      const emailMatchingUser = {
        id: 21,
        username: 'alice_local',
        email: 'alice@gmail.com',
        active: true,
        isSuperuser: false,
        provisioningMethod: 'local',
        permissions: [],
      };

      userService.findByUsernameExact.mockResolvedValue(usernameCollisionUser);
      userService.findByEmailIgnoreCase.mockResolvedValue(emailMatchingUser);
      identityRepo.findByProviderAndSubject.mockResolvedValueOnce(null).mockResolvedValueOnce({ userId: 21 });
      userService.findById.mockResolvedValue(emailMatchingUser);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at-email', user: emailMatchingUser });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);

      expect(userService.findByUsernameExact).not.toHaveBeenCalled();
      expect(userService.findByEmailIgnoreCase).toHaveBeenCalledWith('alice@gmail.com');
      expect(identityRepo.create).toHaveBeenCalledWith({
        userId: 21,
        providerId: 2,
        oidcSubject: 'google-sub-2',
        oidcIssuer: 'https://accounts.google.com',
      });
      expect(userService.createOidcUser).not.toHaveBeenCalled();
      expect(result).toMatchObject({ mode: 'login', accessToken: 'at-email' });
    });

    it('links Google Workspace account when validated ID token has verified email and hosted domain (hd) claim', async () => {
      const { service, providerService, discovery, tokenValidator, claimExtractor, identityRepo, userService, authService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        id: 2,
        slug: 'google',
        issuerUri: 'https://accounts.google.com',
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
      });
      tokenValidator.validateIdToken.mockResolvedValue({
        sub: 'google-sub-ws',
        email: 'reader@company.org',
        email_verified: true,
        hd: 'company.org',
      });
      claimExtractor.extract.mockReturnValue({
        subject: 'google-sub-ws',
        username: 'reader@company.org',
        name: 'Workspace Reader',
        email: 'reader@company.org',
        groups: [],
      });
      const workspaceUser = {
        id: 22,
        username: 'ws_reader',
        email: 'reader@company.org',
        active: true,
        isSuperuser: false,
        provisioningMethod: 'local',
        permissions: [],
      };
      userService.findByEmailIgnoreCase.mockResolvedValue(workspaceUser);
      identityRepo.findByProviderAndSubject.mockResolvedValueOnce(null).mockResolvedValueOnce({ userId: 22 });
      userService.findById.mockResolvedValue(workspaceUser);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at-ws', user: workspaceUser });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);

      expect(result).toMatchObject({ mode: 'login', accessToken: 'at-ws' });
      expect(identityRepo.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 22, oidcSubject: 'google-sub-ws' }));
    });

    it.each([
      ['missing email claim', { sub: 'g-1', email_verified: true }],
      ['email_verified false', { sub: 'g-2', email: 'alice@gmail.com', email_verified: false }],
      ['email_verified missing', { sub: 'g-3', email: 'alice@gmail.com' }],
      ['email_verified string instead of boolean', { sub: 'g-4', email: 'alice@gmail.com', email_verified: 'true' }],
      ['non-Gmail email without hd claim', { sub: 'g-5', email: 'alice@external.org', email_verified: true }],
    ])('rejects Google auto-linking when ID token has %s', async (_label, idTokenPayload) => {
      const { service, providerService, discovery, tokenValidator, claimExtractor, identityRepo, userService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        id: 2,
        slug: 'google',
        issuerUri: 'https://accounts.google.com',
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
      });
      tokenValidator.validateIdToken.mockResolvedValue(idTokenPayload);
      claimExtractor.extract.mockReturnValue({
        subject: idTokenPayload.sub,
        username: 'alice@gmail.com',
        name: 'Alice',
        email: 'alice@gmail.com',
        groups: [],
      });

      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
      expect(userService.findByUsernameExact).not.toHaveBeenCalled();
      expect(userService.findByEmailIgnoreCase).not.toHaveBeenCalled();
      expect(identityRepo.create).not.toHaveBeenCalled();
      expect(userService.createOidcUser).not.toHaveBeenCalled();
    });

    it.each([
      ['inactive account', { id: 30, username: 'inactive', email: 'a@gmail.com', active: false, isSuperuser: false, provisioningMethod: 'local' }],
      ['shared account', { id: 31, username: 'shared', email: 'a@gmail.com', active: true, isSuperuser: false, provisioningMethod: 'shared' }],
      ['superuser account', { id: 32, username: 'admin', email: 'a@gmail.com', active: true, isSuperuser: true, provisioningMethod: 'local' }],
    ])('refuses to auto-link Google identity to %s', async (_label, candidate) => {
      const { service, providerService, discovery, tokenValidator, claimExtractor, identityRepo, userService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        id: 2,
        slug: 'google',
        issuerUri: 'https://accounts.google.com',
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      discovery.getDiscoveryDoc.mockResolvedValue({
        issuer: 'https://accounts.google.com',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
      });
      tokenValidator.validateIdToken.mockResolvedValue({ sub: 'g-ineligible', email: 'a@gmail.com', email_verified: true });
      claimExtractor.extract.mockReturnValue({
        subject: 'g-ineligible',
        username: 'a@gmail.com',
        name: 'A',
        email: 'a@gmail.com',
        groups: [],
      });
      userService.findByEmailIgnoreCase.mockResolvedValue(candidate);

      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
      expect(identityRepo.create).not.toHaveBeenCalled();
    });

    it('preserves username-based auto-linking for non-Google providers while skipping shared accounts', async () => {
      const { service, providerService, identityRepo, userService, authService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      const localUser = {
        id: 40,
        username: 'u1',
        email: 'u1@example.com',
        active: true,
        isSuperuser: false,
        provisioningMethod: 'local',
        permissions: [],
      };
      userService.findByUsernameExact.mockResolvedValue(localUser);
      identityRepo.findByProviderAndSubject.mockResolvedValueOnce(null).mockResolvedValueOnce({ userId: 40 });
      userService.findById.mockResolvedValue(localUser);
      authService.issueTokensForUser.mockResolvedValue({ accessToken: 'at-kc', user: localUser });

      const result = await service.handleCallback(BASE_CALLBACK, {} as never);

      expect(userService.findByUsernameExact).toHaveBeenCalledWith('u1');
      expect(userService.findByEmailIgnoreCase).not.toHaveBeenCalled();
      expect(result).toMatchObject({ mode: 'login', accessToken: 'at-kc' });
    });

    it('does not auto-link a shared account on non-Google providers', async () => {
      const { service, providerService, identityRepo, userService } = makeService();
      providerService.findByIdOrFail.mockResolvedValue({
        ...PROVIDER,
        autoProvision: { enabled: false, allowLocalLinking: true, defaultPermissionNames: [] },
      });
      userService.findByUsernameExact.mockResolvedValue({
        id: 41,
        username: 'u1',
        active: true,
        isSuperuser: false,
        provisioningMethod: 'shared',
      });

      await expect(service.handleCallback(BASE_CALLBACK, {} as never)).rejects.toThrow(UnauthorizedException);
      expect(identityRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('getLinkedIdentities', () => {
    it('delegates to identityRepo.findByUser', async () => {
      const { service, identityRepo } = makeService();
      const identities = [{ id: 1, providerId: 1, oidcSubject: 'sub-1' }];
      identityRepo.findByUser.mockResolvedValue(identities);
      const result = await service.getLinkedIdentities(5);
      expect(identityRepo.findByUser).toHaveBeenCalledWith(5);
      expect(result).toEqual(identities);
    });
  });

  describe('unlinkIdentity', () => {
    it('lets an OIDC-authenticated session unlink without sending a password', async () => {
      const { service, userService, identityRepo } = makeService();
      userService.findById.mockResolvedValue({ id: 5, provisioningMethod: 'local' });
      identityRepo.findByUserAndProvider.mockResolvedValue({ id: 1, oidcSubject: 'sub-1', oidcIssuer: 'https://issuer.example' });

      await service.unlinkIdentity(5, 1, undefined, 'oidc');

      expect(userService.findPasswordHashById).not.toHaveBeenCalled();
      expect(identityRepo.remove).toHaveBeenCalledWith(5, 1);
    });

    it('lets an SSO-only session unlink without a password but leaves final-method checks to the repository', async () => {
      const { service, userService, identityRepo, authenticationPolicy } = makeService();
      authenticationPolicy.isPasswordLoginEnabled.mockReturnValue(false);
      userService.findById.mockResolvedValue({ id: 5, provisioningMethod: 'local' });
      identityRepo.findByUserAndProvider.mockResolvedValue({ id: 1, oidcSubject: 'sub-1', oidcIssuer: 'https://issuer.example' });

      await service.unlinkIdentity(5, 1, undefined, 'magic_link');

      expect(userService.findPasswordHashById).not.toHaveBeenCalled();
      expect(identityRepo.remove).toHaveBeenCalledWith(5, 1);
    });

    it('throws BadRequestException when password is incorrect', async () => {
      const { service, userService } = makeService();
      const bcrypt = await import('bcryptjs');
      const hash = await bcrypt.hash('correct-password', 4);
      userService.findPasswordHashById.mockResolvedValue(hash);

      await expect(service.unlinkIdentity(5, 1, 'wrong-password')).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when user not found', async () => {
      const { service, userService } = makeService();
      userService.findPasswordHashById.mockResolvedValue(null);

      await expect(service.unlinkIdentity(99, 1, 'any-password')).rejects.toThrow(BadRequestException);
    });

    it('unlinks identity on correct password and emits OidcIdentityUnlinked', async () => {
      const { service, userService, identityRepo, auditEvents } = makeService();
      const bcrypt = await import('bcryptjs');
      const hash = await bcrypt.hash('correct-password', 4);
      userService.findPasswordHashById.mockResolvedValue(hash);
      userService.findById.mockResolvedValue({ id: 5, provisioningMethod: 'local' });
      identityRepo.findByUserAndProvider.mockResolvedValue({ id: 1, oidcSubject: 'sub-1', oidcIssuer: 'https://issuer.example' });

      await service.unlinkIdentity(5, 1, 'correct-password');
      expect(identityRepo.remove).toHaveBeenCalledWith(5, 1);
      expect(auditEvents.emit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action: 'auth.oidc.identity_unlinked' }));
    });
  });
});
