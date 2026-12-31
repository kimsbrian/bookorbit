import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Logger,
  NotFoundException,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import { Throttle } from '@nestjs/throttler';
import { isAudioFormat, Permission } from '@bookorbit/types';
import { createReadStream } from 'fs';
import { mkdtemp, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { MAX_OFFSET_ROWS, isOffsetWithinLimit } from '../../common/constants/pagination.constants';
import { InteractiveOnly } from '../../common/decorators/api-key-policy.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ResolvesMergedBook } from '../../common/decorators/resolves-merged-book.decorator';
import type { RequestUser } from '../../common/types/request-user';
import { contentDispositionHeader } from '../../common/utils/content-disposition.utils';
import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { constantTimeEqual } from '../auth/ephemeral-credential.utils';
import { AudiolessEpubService } from '../book/audioless-epub.service';
import { BookService } from '../book/book.service';
import { StaleDeliverySourceException } from '../book/delivery-artifact.service';
import { DeliverySelectionService } from '../book/delivery-selection.service';
import { EmailPreferencesService } from '../email/email-preferences.service';
import { EmailRecipientService } from '../email/email-recipient.service';
import { EmailSendLogService } from '../email/email-send-log.service';
import { EmailSendOrchestrator } from '../email/email-send-orchestrator.service';
import { OpdsBookService } from '../opds/opds-book.service';
import { fileMimeType } from '../opds/opds-xml.helpers';
import { ScannerService } from '../scanner/scanner.service';
import {
  EREADER_HTML_CSP,
  EREADER_MAX_SEARCH_LENGTH,
  EREADER_PAGE_SIZE,
  EREADER_PAIR_TTL_MS,
  EREADER_POST_BODY_LIMIT_BYTES,
  type EreaderPortalMode,
} from './ereader.constants';
import { EreaderAuthService, type AuthenticatedEreaderSession } from './ereader-auth.service';
import {
  renderBookDetailPage,
  renderBrowsePage,
  renderDisabledPage,
  renderErrorPage,
  renderPairingPage,
  type EreaderBookSendStatus,
  type EreaderBrowseSort,
} from './ereader-html.renderer';
import { EreaderSettingsService } from './ereader-settings.service';

const ONE_MINUTE_MS = 60_000;
const ALLOWED_SORTS: ReadonlySet<string> = new Set(['recent', 'title_asc', 'author_asc']);
const KINDLE_EMAIL_PATTERN = /@(?:free\.)?kindle\.com$/i;

interface ResolvedKindleTarget {
  recipient?: { id: number; name: string; email: string };
  unavailableReason?: string;
}

function readBodyField(req: FastifyRequest, key: string): string | undefined {
  const body = req.body;
  if (!body || typeof body !== 'object') return undefined;
  const raw = (body as Record<string, unknown>)[key];
  if (typeof raw === 'string') return raw;
  return undefined;
}

function readCookie(req: FastifyRequest, name: string): string | undefined {
  const cookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
  const value = cookies?.[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveMode(req: FastifyRequest): EreaderPortalMode {
  const rawUrl = req.url ?? '';
  const queryIndex = rawUrl.indexOf('?');
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  return pathname === '/kindle' || pathname.startsWith('/kindle/') ? 'kindle' : 'kobo';
}

function basePathFor(mode: EreaderPortalMode): '/kindle' | '/kobo' {
  return mode === 'kindle' ? '/kindle' : '/kobo';
}

function sanitizeKindleReturnTo(raw: string | undefined): string {
  if (!raw || !raw.startsWith('/kindle') || raw.startsWith('//') || /[\r\n]/.test(raw)) {
    return '/kindle';
  }
  try {
    const parsed = new URL(raw, 'http://localhost');
    if (parsed.origin !== 'http://localhost' || (parsed.pathname !== '/kindle' && !parsed.pathname.startsWith('/kindle/'))) {
      return '/kindle';
    }
    parsed.searchParams.delete('sendStatus');
    const qs = parsed.searchParams.toString();
    return qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
  } catch {
    return '/kindle';
  }
}

function appendQueryParam(pathWithQuery: string, key: string, value: string): string {
  const separator = pathWithQuery.includes('?') ? '&' : '?';
  return `${pathWithQuery}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

function isKindleRecipient(recipient: { deviceType: string | null; email: string }): boolean {
  return recipient.deviceType === 'kindle' || KINDLE_EMAIL_PATTERN.test(recipient.email);
}

@Controller(['kindle', 'kobo'])
@InteractiveOnly()
@Public()
export class EreaderPortalController {
  private readonly logger = new Logger(EreaderPortalController.name);

  constructor(
    private readonly settingsService: EreaderSettingsService,
    private readonly authService: EreaderAuthService,
    private readonly opdsBookService: OpdsBookService,
    private readonly bookService: BookService,
    private readonly scanner: ScannerService,
    @Optional() private readonly audiolessEpubService?: AudiolessEpubService,
    @Optional() private readonly selections?: DeliverySelectionService,
    @Optional() private readonly emailSendOrchestrator?: EmailSendOrchestrator,
    @Optional() private readonly emailPreferencesService?: EmailPreferencesService,
    @Optional() private readonly emailRecipientService?: EmailRecipientService,
    @Optional() private readonly emailSendLogService?: EmailSendLogService,
  ) {}

  @Get()
  async home(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Query('libraryId') libraryIdStr?: string,
    @Query('q') rawQuery?: string,
    @Query('sort') rawSort?: string,
    @Query('page') pageStr?: string,
    @Query('pairStatus') pairStatus?: string,
    @Query('sendStatus') sendStatus?: string,
  ) {
    const mode = resolveMode(req);
    const settings = await this.settingsService.getSettings();
    if (!settings.enabled) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      return this.renderPairingView(mode, req, reply, settings.pairUrl, pairStatus);
    }

    const selectedLibraryId = this.parseOptionalPositiveInt(libraryIdStr);
    const sort: EreaderBrowseSort = rawSort && ALLOWED_SORTS.has(rawSort) ? (rawSort as EreaderBrowseSort) : 'recent';
    const page = this.parsePageNumber(pageStr);
    const query = rawQuery ? rawQuery.trim().slice(0, EREADER_MAX_SEARCH_LENGTH) : '';

    if (!isOffsetWithinLimit((page - 1) * EREADER_PAGE_SIZE)) {
      return this.sendHtml(
        reply,
        renderErrorPage(mode, 'Page out of range', `Try searching to narrow down results (maximum browse depth is ${MAX_OFFSET_ROWS} books).`),
        400,
      );
    }

    const libraries = await this.opdsBookService.getAccessibleLibraries(session.user.id, session.user.isSuperuser);
    const effectiveLibraryId =
      selectedLibraryId !== undefined && libraries.some((library) => library.id === selectedLibraryId) ? selectedLibraryId : undefined;

    const { entries, total } = await this.opdsBookService.getBooksPage(
      session.user.id,
      sort,
      page,
      EREADER_PAGE_SIZE,
      {
        libraryId: effectiveLibraryId,
        q: query || undefined,
        excludeAudioOnly: true,
      },
      session.user.isSuperuser,
      session.user.contentFilters,
    );

    let kindleTarget: ResolvedKindleTarget | undefined;
    let sendStatusByBookId: Map<number, EreaderBookSendStatus> | undefined;
    if (mode === 'kindle') {
      kindleTarget = await this.resolveKindleTarget(session.user);
      if (kindleTarget.recipient && entries.length > 0 && this.emailSendLogService) {
        const latestSends = await this.emailSendLogService.findLatestByBookIds(
          session.user.id,
          kindleTarget.recipient.id,
          kindleTarget.recipient.email,
          entries.map((entry) => entry.id),
        );
        sendStatusByBookId = new Map(
          latestSends.map((item) => [item.bookId, { status: item.status, createdAt: item.createdAt, sentAt: item.sentAt }]),
        );
      }
    }

    const flash = mode === 'kindle' ? this.resolveSendFlash(sendStatus, kindleTarget?.recipient?.name) : {};

    const html = renderBrowsePage({
      mode,
      deviceName: session.device.name,
      username: session.user.username,
      csrfToken: session.csrfToken,
      libraries,
      selectedLibraryId: effectiveLibraryId,
      query,
      sort,
      page,
      pageSize: EREADER_PAGE_SIZE,
      total,
      books: entries,
      kindleRecipientName: kindleTarget?.recipient?.name,
      kindleUnavailableReason: kindleTarget?.unavailableReason,
      sendStatusByBookId,
      notice: flash.notice,
      error: flash.error,
    });

    return this.sendHtml(reply, html, 200);
  }

  @Throttle({ default: { limit: 10, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/start')
  async startPair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const mode = resolveMode(req);
    const basePath = basePathFor(mode);
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const cookieCfg = this.authService.getCookieConfig();
    const existingPairSecret = readCookie(req, cookieCfg.pairCookieName);
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;

    try {
      const started = await this.authService.startPairing(userAgent, existingPairSecret);
      this.setCookie(reply, cookieCfg.pairCookieName, started.deviceSecret, {
        maxAge: Math.floor(EREADER_PAIR_TTL_MS / 1000),
        secure: cookieCfg.secure,
      });
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(basePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to start pairing right now.';
      return this.sendHtml(reply, renderErrorPage(mode, 'Pairing Unavailable', message), 503);
    }
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/complete')
  async completePair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const mode = resolveMode(req);
    const basePath = basePathFor(mode);
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const cookieCfg = this.authService.getCookieConfig();
    const pairSecret = readCookie(req, cookieCfg.pairCookieName);
    if (!pairSecret) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(`${basePath}?pairStatus=expired`);
    }

    const csrfToken = readBodyField(req, '_csrf');
    const result = await this.authService.completePairing(pairSecret, csrfToken);

    if (result.outcome === 'paired') {
      this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
      this.setCookie(reply, cookieCfg.sessionCookieName, result.sessionToken, {
        maxAge: result.sessionMaxAgeSeconds,
        secure: cookieCfg.secure,
      });
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(basePath);
    }

    if (result.outcome === 'pending') {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(`${basePath}?pairStatus=waiting`);
    }

    if (result.outcome === 'invalid_csrf') {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(`${basePath}?pairStatus=csrf`);
    }

    this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
    this.applySecurityHeaders(reply);
    const statusParam = result.outcome === 'denied' ? 'denied' : 'expired';
    return reply.status(303).redirect(`${basePath}?pairStatus=${statusParam}`);
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/cancel')
  async cancelPair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const mode = resolveMode(req);
    const basePath = basePathFor(mode);
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const cookieCfg = this.authService.getCookieConfig();
    const pairSecret = readCookie(req, cookieCfg.pairCookieName);
    if (pairSecret) {
      const csrfToken = readBodyField(req, '_csrf');
      const cancelled = await this.authService.cancelPairing(pairSecret, csrfToken);
      if (cancelled) {
        this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
      }
    }

    this.applySecurityHeaders(reply);
    return reply.status(303).redirect(basePath);
  }

  @ResolvesMergedBook({ params: ['bookId'] })
  @Get('books/:bookId')
  async bookDetail(
    @Param('bookId', ParseIntPipe) bookId: number,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
    @Query('sendStatus') sendStatus?: string,
  ) {
    const mode = resolveMode(req);
    const basePath = basePathFor(mode);
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(basePath);
    }

    try {
      await this.opdsBookService.validateBookAccess(bookId, session.user.id, session.user.isSuperuser, session.user.contentFilters);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        return this.sendHtml(reply, renderErrorPage(mode, 'Book Not Available', 'You do not have access to this book.'), 404);
      }
      throw error;
    }

    const { entries } = await this.opdsBookService.getBooksPage(
      session.user.id,
      'recent',
      1,
      1,
      { ids: [bookId], excludeAudioOnly: true },
      session.user.isSuperuser,
      session.user.contentFilters,
    );

    const book = entries[0];
    if (!book) {
      return this.sendHtml(reply, renderErrorPage(mode, 'Book Not Available', 'This book could not be found in your e-reader catalog.'), 404);
    }

    let kindleTarget: ResolvedKindleTarget | undefined;
    let latestSend: EreaderBookSendStatus | undefined;
    if (mode === 'kindle') {
      kindleTarget = await this.resolveKindleTarget(session.user);
      if (kindleTarget.recipient && this.emailSendLogService) {
        const latestSends = await this.emailSendLogService.findLatestByBookIds(
          session.user.id,
          kindleTarget.recipient.id,
          kindleTarget.recipient.email,
          [book.id],
        );
        const match = latestSends[0];
        if (match) {
          latestSend = { status: match.status, createdAt: match.createdAt, sentAt: match.sentAt };
        }
      }
    }

    const flash = mode === 'kindle' ? this.resolveSendFlash(sendStatus, kindleTarget?.recipient?.name) : {};

    return this.sendHtml(
      reply,
      renderBookDetailPage({
        mode,
        deviceName: session.device.name,
        username: session.user.username,
        csrfToken: session.csrfToken,
        book,
        backHref: basePath,
        kindleRecipientName: kindleTarget?.recipient?.name,
        kindleUnavailableReason: kindleTarget?.unavailableReason,
        sendStatus: latestSend,
        notice: flash.notice,
        error: flash.error,
      }),
      200,
    );
  }

  @ResolvesMergedBook({ params: ['bookId'] })
  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('books/:bookId/send')
  async sendToKindle(@Param('bookId', ParseIntPipe) bookId: number, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const mode = resolveMode(req);
    if (mode !== 'kindle') {
      throw new NotFoundException('Send to Kindle is only available on /kindle');
    }

    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/kindle');
    }

    const returnTo = sanitizeKindleReturnTo(readBodyField(req, 'returnTo'));
    const csrfToken = readBodyField(req, '_csrf');
    if (!csrfToken || !constantTimeEqual(csrfToken, session.csrfToken)) {
      return this.sendHtml(
        reply,
        renderErrorPage(mode, 'Invalid Request', 'Your page needed a refresh. Please return to the library and try sending again.', returnTo),
        403,
      );
    }

    if (!session.user.isSuperuser && !session.user.permissions.includes(Permission.EmailSend)) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(appendQueryParam(returnTo, 'sendStatus', 'no_permission'));
    }

    if (!this.emailSendOrchestrator) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(appendQueryParam(returnTo, 'sendStatus', 'error'));
    }

    const target = await this.resolveKindleTarget(session.user);
    if (!target.recipient) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(appendQueryParam(returnTo, 'sendStatus', 'no_recipient'));
    }

    const startedAt = Date.now();
    this.logger.log(
      `[ereader.kindle_send] [start] userId=${session.user.id} deviceId=${session.device.id} bookId=${bookId} recipientId=${target.recipient.id} - kindle send started`,
    );

    try {
      await this.emailSendOrchestrator.send({ bookIds: [bookId], recipientIds: [target.recipient.id] }, session.user);
      this.logger.log(
        `[ereader.kindle_send] [end] userId=${session.user.id} deviceId=${session.device.id} bookId=${bookId} recipientId=${target.recipient.id} durationMs=${Date.now() - startedAt} - kindle send queued`,
      );
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(appendQueryParam(returnTo, 'sendStatus', 'queued'));
    } catch (error) {
      const errorClass = error instanceof Error && error.name ? error.name : 'Error';
      const errorMessage = sanitizeLogValue(error instanceof Error ? error.message : String(error));
      this.logger.warn(
        `[ereader.kindle_send] [fail] userId=${session.user.id} deviceId=${session.device.id} bookId=${bookId} durationMs=${Date.now() - startedAt} errorClass=${errorClass} error="${errorMessage}" - kindle send failed`,
      );
      const statusCode = errorMessage.toLowerCase().includes('provider') ? 'no_provider' : 'error';
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect(appendQueryParam(returnTo, 'sendStatus', statusCode));
    }
  }

  @ResolvesMergedBook({ params: ['bookId'] })
  @RouteConfig({ compress: false })
  @Get('books/:bookId/download/:fileId')
  async downloadBook(
    @Param('bookId', ParseIntPipe) bookId: number,
    @Param('fileId', ParseIntPipe) fileId: number,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    const mode = resolveMode(req);
    if (mode !== 'kobo') {
      throw new NotFoundException('Direct downloads are only available on /kobo');
    }

    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(mode), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/kobo');
    }

    if (fileId <= 0) {
      throw new BadRequestException('Invalid file ID');
    }

    if (!session.user.isSuperuser && !session.user.permissions.includes(Permission.LibraryDownload)) {
      return this.sendHtml(
        reply,
        renderErrorPage(
          mode,
          'Downloads Disabled',
          'Your account does not have permission to download books.',
          `/kobo/books/${bookId}`,
          'Back to Book',
        ),
        403,
      );
    }

    await this.opdsBookService.validateBookAccess(bookId, session.user.id, session.user.isSuperuser, session.user.contentFilters);

    const bookFile = await this.opdsBookService.getBookFiles(bookId, fileId, false);
    if (!bookFile || isAudioFormat(bookFile.format)) {
      throw new NotFoundException('Ebook file not found');
    }

    reply.header('Cache-Control', 'private, no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Content-Type-Options', 'nosniff');

    if (this.selections) {
      let currentFile = bookFile;
      let artifact;
      try {
        artifact = await this.selections.prepare(
          session.user.id,
          `ereader:${session.device.id}`,
          {
            ...currentFile,
            id: currentFile.id,
            absolutePath: currentFile.absolutePath,
            format: currentFile.format,
            mediaOverlayAvailable: currentFile.readAlong,
          },
          'audioless_epub',
          undefined,
          currentFile.contentVersion,
          false,
        );
      } catch (error) {
        if (!(error instanceof StaleDeliverySourceException)) {
          throw error;
        }
        const repaired = await this.scanner.rescanRegisteredFileAndWait(currentFile.libraryId, bookId, currentFile.id, currentFile.absolutePath);
        if (!repaired) {
          return this.sendHtml(
            reply,
            renderErrorPage(
              mode,
              'Download Unavailable',
              'This book file is being updated on the server. Please return to the book page and try again in a moment.',
              `/kobo/books/${bookId}`,
              'Back to Book',
            ),
            409,
          );
        }
        const reloaded = await this.opdsBookService.getBookFiles(bookId, fileId, false);
        if (!reloaded || isAudioFormat(reloaded.format)) {
          throw new NotFoundException('Ebook file not found');
        }
        currentFile = reloaded;
        try {
          artifact = await this.selections.prepare(
            session.user.id,
            `ereader:${session.device.id}`,
            {
              ...currentFile,
              id: currentFile.id,
              absolutePath: currentFile.absolutePath,
              format: currentFile.format,
              mediaOverlayAvailable: currentFile.readAlong,
            },
            'audioless_epub',
            undefined,
            currentFile.contentVersion,
            false,
          );
        } catch (retryError) {
          if (retryError instanceof StaleDeliverySourceException) {
            return this.sendHtml(
              reply,
              renderErrorPage(
                mode,
                'Download Unavailable',
                'This book file changed while preparing your download. Please return to the book page and try again.',
                `/kobo/books/${bookId}`,
                'Back to Book',
              ),
              409,
            );
          }
          throw retryError;
        }
      }

      const filename = await this.bookService.resolveDownloadFilename({
        bookId,
        absolutePath: currentFile.absolutePath,
        format: currentFile.format,
        mediaOverlayAvailable: artifact.actualVariant === 'original' && currentFile.readAlong,
      });
      return this.selections.stream(artifact, filename, fileMimeType(currentFile.format), reply);
    }

    const { absolutePath, format } = bookFile;
    const served = bookFile.readAlong ? await this.audiolessCopy(absolutePath, bookId, fileId) : null;
    const servedPath = served?.path ?? absolutePath;
    try {
      const { size: fileSize } = await stat(servedPath);
      const filename = await this.bookService.resolveDownloadFilename({
        bookId,
        absolutePath,
        format: format === 'unknown' ? null : format,
        mediaOverlayAvailable: false,
      });

      reply.header('Content-Disposition', contentDispositionHeader('attachment', filename, 'download'));
      reply.header('Content-Length', fileSize);
      reply.type(fileMimeType(format));
      const stream = createReadStream(servedPath);
      if (served) stream.once('close', () => void served.cleanup().catch(() => undefined));
      return reply.send(stream);
    } catch (error) {
      await served?.cleanup().catch(() => undefined);
      throw error;
    }
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('logout')
  async logout(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const mode = resolveMode(req);
    const basePath = basePathFor(mode);
    const session = await this.resolveSession(req);
    const cookieCfg = this.authService.getCookieConfig();

    if (session) {
      const csrfToken = readBodyField(req, '_csrf');
      const ok = await this.authService.logoutDevice(session, csrfToken, req.ip);
      if (!ok) {
        return this.sendHtml(reply, renderErrorPage(mode, 'Invalid Request', 'Please return to the library and try signing out again.'), 403);
      }
      this.clearCookie(reply, cookieCfg.sessionCookieName, cookieCfg.secure);
    }

    this.applySecurityHeaders(reply);
    return reply.status(303).redirect(`${basePath}?pairStatus=signed_out`);
  }

  private async resolveKindleTarget(user: RequestUser): Promise<ResolvedKindleTarget> {
    if (!user.isSuperuser && !user.permissions.includes(Permission.EmailSend)) {
      return { unavailableReason: 'Your account does not have permission to send books to Kindle.' };
    }

    if (!this.emailRecipientService) {
      return { unavailableReason: 'Send to Kindle is not available right now.' };
    }

    const [recipients, preferences] = await Promise.all([
      this.emailRecipientService.findAll(user),
      this.emailPreferencesService?.getForUser(user.id) ?? Promise.resolve(null),
    ]);

    const defaultRecipient = preferences?.defaultRecipientId ? recipients.find((item) => item.id === preferences.defaultRecipientId) : undefined;

    const chosen =
      (defaultRecipient && isKindleRecipient(defaultRecipient) ? defaultRecipient : undefined) ??
      recipients.find((item) => isKindleRecipient(item)) ??
      defaultRecipient;

    if (!chosen) {
      return {
        unavailableReason: 'Add your @kindle.com email address in BookOrbit Settings -> Email to enable Send to Kindle.',
      };
    }

    return {
      recipient: {
        id: chosen.id,
        name: chosen.name || chosen.email,
        email: chosen.email,
      },
    };
  }

  private resolveSendFlash(sendStatus: string | undefined, recipientName?: string): { notice?: string; error?: string } {
    if (!sendStatus) return {};
    if (sendStatus === 'queued') {
      return {
        notice: recipientName
          ? `Book queued for ${recipientName}. It will arrive on your Kindle shortly.`
          : 'Book queued for Send to Kindle. It will arrive on your Kindle shortly.',
      };
    }
    if (sendStatus === 'no_provider') {
      return { error: 'Email sending is not configured yet. Set up an email provider in BookOrbit Settings -> Email.' };
    }
    if (sendStatus === 'no_recipient') {
      return { error: 'Add your @kindle.com email address in BookOrbit Settings -> Email to use Send to Kindle.' };
    }
    if (sendStatus === 'no_permission') {
      return { error: 'Your account does not have permission to send books by email.' };
    }
    if (sendStatus === 'error') {
      return { error: 'Could not send that book right now. Check your Email Settings or Send History in BookOrbit.' };
    }
    return {};
  }

  private async resolveSession(req: FastifyRequest): Promise<AuthenticatedEreaderSession | null> {
    const cookieCfg = this.authService.getCookieConfig();
    const token = readCookie(req, cookieCfg.sessionCookieName);
    return this.authService.authenticateDevice(token);
  }

  private async renderPairingView(mode: EreaderPortalMode, req: FastifyRequest, reply: FastifyReply, pairUrl: string, pairStatus?: string) {
    const cookieCfg = this.authService.getCookieConfig();
    const pairSecret = readCookie(req, cookieCfg.pairCookieName);
    const activePairing = pairSecret ? await this.authService.getPairingStatus(pairSecret) : null;

    if (pairSecret && !activePairing) {
      this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
    }

    let notice: string | undefined;
    let error: string | undefined;
    if (pairStatus === 'waiting') {
      notice = 'Still waiting for approval. Approve this code on your phone or computer, then tap Continue again.';
    } else if (pairStatus === 'denied') {
      error = 'Pairing was declined. Tap Get Pairing Code to try again.';
    } else if (pairStatus === 'expired') {
      error = 'That pairing code expired. Tap Get Pairing Code for a new one.';
    } else if (pairStatus === 'signed_out') {
      notice = 'This e-reader has been signed out.';
    } else if (pairStatus === 'csrf') {
      error = 'Your page needed a refresh. Please tap Continue again.';
    }

    if (activePairing && activePairing.status === 'denied') {
      this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
      return this.sendHtml(
        reply,
        renderPairingPage({
          mode,
          pairUrl,
          error: 'Pairing was declined. Tap Get Pairing Code to try again.',
        }),
        200,
      );
    }

    const expiresInMinutes = activePairing ? Math.max(1, Math.ceil((activePairing.expiresAt.getTime() - Date.now()) / 60_000)) : undefined;

    return this.sendHtml(
      reply,
      renderPairingPage({
        mode,
        pairUrl,
        code: activePairing?.userCode,
        status: activePairing?.status,
        pairCsrfToken: activePairing?.pairCsrfToken,
        expiresInMinutes,
        notice,
        error,
      }),
      200,
    );
  }

  private async audiolessCopy(absolutePath: string, bookId: number, fileId: number): Promise<{ path: string; cleanup: () => Promise<void> } | null> {
    if (!this.audiolessEpubService) return null;
    const tempDir = await mkdtemp(join(tmpdir(), 'bookorbit-ereader-epub-'));
    const cleanup = () => rm(tempDir, { recursive: true, force: true });
    try {
      const path = join(tempDir, 'download.epub');
      await this.audiolessEpubService.writeArchive(absolutePath, path);
      return { path, cleanup };
    } catch (error) {
      await cleanup().catch(() => undefined);
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn(
        `[ereader.download] [fail] bookId=${bookId} fileId=${fileId} errorClass=${err.constructor.name} error="${sanitizeLogValue(err.message)}" - audioless rebuild failed, serving original EPUB`,
      );
      return null;
    }
  }

  private applySecurityHeaders(reply: FastifyReply): void {
    reply.header('Cache-Control', 'no-store, max-age=0');
    reply.header('Pragma', 'no-cache');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', EREADER_HTML_CSP);
  }

  private sendHtml(reply: FastifyReply, html: string, statusCode: number) {
    this.applySecurityHeaders(reply);
    return reply.status(statusCode).type('text/html; charset=utf-8').send(html);
  }

  private setCookie(reply: FastifyReply, name: string, value: string, options: { maxAge: number; secure: boolean }): void {
    const cookieReply = reply as FastifyReply & {
      setCookie(cookieName: string, cookieValue: string, opts: Record<string, unknown>): FastifyReply;
    };
    cookieReply.setCookie(name, value, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: options.secure,
      maxAge: options.maxAge,
    });
  }

  private clearCookie(reply: FastifyReply, name: string, secure: boolean): void {
    const cookieReply = reply as FastifyReply & {
      clearCookie(cookieName: string, opts: Record<string, unknown>): FastifyReply;
    };
    cookieReply.clearCookie(name, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
    });
  }

  private parseOptionalPositiveInt(raw?: string): number | undefined {
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  private parsePageNumber(raw?: string): number {
    const parsed = this.parseOptionalPositiveInt(raw);
    return parsed ?? 1;
  }
}
