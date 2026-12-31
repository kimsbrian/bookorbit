import type { FastifyInstance } from 'fastify';

import { EREADER_FULL_SITE_COOKIE_NAME, detectEreaderRedirectTarget } from './ereader.constants';
import type { EreaderSettingsService } from './ereader-settings.service';

const AUTO_REDIRECT_PATHS = new Set(['/', '/login']);
const FULL_SITE_OPT_OUT_MAX_AGE_SECONDS = 24 * 60 * 60;

function hasFullSiteOptOutCookie(cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(';').some((part) => part.trim() === `${EREADER_FULL_SITE_COOKIE_NAME}=1`);
}

function acceptsHtml(acceptHeader: string | string[] | undefined): boolean {
  const value = Array.isArray(acceptHeader) ? acceptHeader.join(',') : acceptHeader;
  return typeof value === 'string' && value.toLowerCase().includes('text/html');
}

/**
 * Convenience redirect sending dedicated Kindle browsers to `/kindle` and Kobo/other e-ink
 * browsers to `/kobo` from `/` or `/login` before the Vue SPA shell loads. Never affects API,
 * sync, or non-HTML traffic, and respects `/?full=1` so users can still reach the full web app.
 */
export function registerEreaderAutoRedirectHook(fastify: FastifyInstance, settingsService: Pick<EreaderSettingsService, 'getSettings'>): void {
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'GET') return;

    const rawUrl = request.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    if (!AUTO_REDIRECT_PATHS.has(pathname)) return;

    const userAgent = typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined;
    const targetPath = detectEreaderRedirectTarget(userAgent);
    if (!targetPath) return;
    if (!acceptsHtml(request.headers.accept)) return;

    const queryString = queryIndex === -1 ? '' : rawUrl.slice(queryIndex + 1);
    const params = new URLSearchParams(queryString);
    if (params.get('full') === '1') {
      const secureFlag = request.protocol === 'https' ? '; Secure' : '';
      reply.header(
        'Set-Cookie',
        `${EREADER_FULL_SITE_COOKIE_NAME}=1; Path=/; Max-Age=${FULL_SITE_OPT_OUT_MAX_AGE_SECONDS}; SameSite=Lax${secureFlag}`,
      );
      return;
    }

    const cookieHeader = typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined;
    if (hasFullSiteOptOutCookie(cookieHeader)) return;

    const settings = await settingsService.getSettings();
    if (!settings.enabled || !settings.autoRedirect) return;

    reply.header('Vary', 'User-Agent');
    reply.header('Cache-Control', 'no-store, max-age=0');
    return reply.status(302).redirect(targetPath);
  });
}
