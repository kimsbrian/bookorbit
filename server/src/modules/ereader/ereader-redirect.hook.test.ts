import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { EREADER_FULL_SITE_COOKIE_NAME, isEreaderBrowserUserAgent } from './ereader.constants';
import { registerEreaderAutoRedirectHook } from './ereader-redirect.hook';

describe('isEreaderBrowserUserAgent', () => {
  it('matches Kobo, Kindle e-ink, PocketBook, and tolino browsers', () => {
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (Linux; U; Android 2.0; en-us;) AppleWebKit/538.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/538.1 (Kobo Touch 0393/4.45.23697)',
      ),
    ).toBe(true);
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (X11; U; Linux armv7l like Android; en-us) AppleWebKit/531.2+ (KHTML, like Gecko) Version/5.0 Safari/533.2+ Kindle/3.0+',
      ),
    ).toBe(true);
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (X11; U; Linux armv7l like Android; en-us) AppleWebKit/534.26 (KHTML, like Gecko) Version/5.0 Safari/534.26',
      ),
    ).toBe(true);
    expect(isEreaderBrowserUserAgent('Mozilla/5.0 (Linux; PocketBook) AppleWebKit/537.36')).toBe(true);
    expect(isEreaderBrowserUserAgent('Mozilla/5.0 (Linux; tolino vision 6) AppleWebKit/537.36')).toBe(true);
  });

  it('does not match desktop browsers, phones, or Amazon Fire Silk tablets', () => {
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe(false);
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe(false);
    expect(
      isEreaderBrowserUserAgent(
        'Mozilla/5.0 (Linux; Android 9; KFMAWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/110.6 like Chrome/110.0.0.0 Safari/537.36',
      ),
    ).toBe(false);
    expect(isEreaderBrowserUserAgent(undefined)).toBe(false);
  });
});

describe('registerEreaderAutoRedirectHook', () => {
  async function createTestServer(state: { enabled: boolean; autoRedirect: boolean }) {
    const fastify = Fastify();
    registerEreaderAutoRedirectHook(fastify, {
      getSettings: () =>
        Promise.resolve({
          enabled: state.enabled,
          autoRedirect: state.autoRedirect,
          sessionDays: 90,
          portalUrl: 'https://books.example.com/ereader',
          pairUrl: 'https://books.example.com/pair',
        }),
    });
    fastify.get('/', () => ({ spa: true }));
    fastify.get('/login', () => ({ login: true }));
    fastify.get('/api/kobo/token/v1/library/sync', () => ({ koboSync: true }));
    await fastify.ready();
    return fastify;
  }

  it('redirects Kobo and Kindle HTML requests on / and /login to /ereader with Vary and Cache-Control', async () => {
    const fastify = await createTestServer({ enabled: true, autoRedirect: true });
    try {
      const koboUa =
        'Mozilla/5.0 (Linux; U; Android 2.0; en-us;) AppleWebKit/538.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/538.1 (Kobo Touch 0393/4.45.23697)';

      const homeRes = await fastify.inject({
        method: 'GET',
        url: '/',
        headers: { 'user-agent': koboUa, accept: 'text/html,application/xhtml+xml' },
      });
      expect(homeRes.statusCode).toBe(302);
      expect(homeRes.headers.location).toBe('/ereader');
      expect(homeRes.headers.vary).toBe('User-Agent');
      expect(homeRes.headers['cache-control']).toContain('no-store');

      const loginRes = await fastify.inject({
        method: 'GET',
        url: '/login',
        headers: { 'user-agent': koboUa, accept: 'text/html' },
      });
      expect(loginRes.statusCode).toBe(302);
      expect(loginRes.headers.location).toBe('/ereader');

      // Kobo Sync and non-HTML JSON requests are never redirected.
      const syncRes = await fastify.inject({
        method: 'GET',
        url: '/api/kobo/token/v1/library/sync',
        headers: { 'user-agent': koboUa, accept: 'application/json' },
      });
      expect(syncRes.statusCode).toBe(200);

      const jsonHome = await fastify.inject({
        method: 'GET',
        url: '/',
        headers: { 'user-agent': koboUa, accept: 'application/json' },
      });
      expect(jsonHome.statusCode).toBe(200);
    } finally {
      await fastify.close();
    }
  });

  it('respects /?full=1 opt-out, full-site cookie, and disabled settings', async () => {
    const state = { enabled: true, autoRedirect: true };
    const fastify = await createTestServer(state);
    try {
      const kindleUa = 'Mozilla/5.0 (X11; U; Linux armv7l like Android; en-us) AppleWebKit/531.2+ Safari/533.2+ Kindle/3.0+';

      const optOutRes = await fastify.inject({
        method: 'GET',
        url: '/?full=1',
        headers: { 'user-agent': kindleUa, accept: 'text/html' },
      });
      expect(optOutRes.statusCode).toBe(200);
      expect(String(optOutRes.headers['set-cookie'])).toContain(`${EREADER_FULL_SITE_COOKIE_NAME}=1`);

      const withCookieRes = await fastify.inject({
        method: 'GET',
        url: '/',
        headers: { 'user-agent': kindleUa, accept: 'text/html', cookie: `${EREADER_FULL_SITE_COOKIE_NAME}=1` },
      });
      expect(withCookieRes.statusCode).toBe(200);

      state.autoRedirect = false;
      const disabledAutoRes = await fastify.inject({
        method: 'GET',
        url: '/',
        headers: { 'user-agent': kindleUa, accept: 'text/html' },
      });
      expect(disabledAutoRes.statusCode).toBe(200);

      state.autoRedirect = true;
      state.enabled = false;
      const disabledPortalRes = await fastify.inject({
        method: 'GET',
        url: '/',
        headers: { 'user-agent': kindleUa, accept: 'text/html' },
      });
      expect(disabledPortalRes.statusCode).toBe(200);
    } finally {
      await fastify.close();
    }
  });
});
