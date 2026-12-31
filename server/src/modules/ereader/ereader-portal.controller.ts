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
import { contentDispositionHeader } from '../../common/utils/content-disposition.utils';
import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { AudiolessEpubService } from '../book/audioless-epub.service';
import { BookService } from '../book/book.service';
import { StaleDeliverySourceException } from '../book/delivery-artifact.service';
import { DeliverySelectionService } from '../book/delivery-selection.service';
import { OpdsBookService } from '../opds/opds-book.service';
import { fileMimeType } from '../opds/opds-xml.helpers';
import { ScannerService } from '../scanner/scanner.service';
import {
  EREADER_HTML_CSP,
  EREADER_MAX_SEARCH_LENGTH,
  EREADER_PAGE_SIZE,
  EREADER_PAIR_TTL_MS,
  EREADER_POST_BODY_LIMIT_BYTES,
} from './ereader.constants';
import { EreaderAuthService, type AuthenticatedEreaderSession } from './ereader-auth.service';
import {
  renderBookDetailPage,
  renderBrowsePage,
  renderDisabledPage,
  renderErrorPage,
  renderPairingPage,
  type EreaderBrowseSort,
} from './ereader-html.renderer';
import { EreaderSettingsService } from './ereader-settings.service';

const ONE_MINUTE_MS = 60_000;
const ALLOWED_SORTS: ReadonlySet<string> = new Set(['recent', 'title_asc', 'author_asc']);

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

@Controller('ereader')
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
  ) {
    const settings = await this.settingsService.getSettings();
    if (!settings.enabled) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      return this.renderPairingView(req, reply, settings.pairUrl, pairStatus);
    }

    const selectedLibraryId = this.parseOptionalPositiveInt(libraryIdStr);
    const sort: EreaderBrowseSort = rawSort && ALLOWED_SORTS.has(rawSort) ? (rawSort as EreaderBrowseSort) : 'recent';
    const page = this.parsePageNumber(pageStr);
    const query = rawQuery ? rawQuery.trim().slice(0, EREADER_MAX_SEARCH_LENGTH) : '';

    if (!isOffsetWithinLimit((page - 1) * EREADER_PAGE_SIZE)) {
      return this.sendHtml(
        reply,
        renderErrorPage('Page out of range', `Try searching to narrow down results (maximum browse depth is ${MAX_OFFSET_ROWS} books).`),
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

    const html = renderBrowsePage({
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
    });

    return this.sendHtml(reply, html, 200);
  }

  @Throttle({ default: { limit: 10, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/start')
  async startPair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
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
      return reply.status(303).redirect('/ereader');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to start pairing right now.';
      return this.sendHtml(reply, renderErrorPage('Pairing Unavailable', message), 503);
    }
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/complete')
  async completePair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
    }

    const cookieCfg = this.authService.getCookieConfig();
    const pairSecret = readCookie(req, cookieCfg.pairCookieName);
    if (!pairSecret) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/ereader?pairStatus=expired');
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
      return reply.status(303).redirect('/ereader');
    }

    if (result.outcome === 'pending') {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/ereader?pairStatus=waiting');
    }

    if (result.outcome === 'invalid_csrf') {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/ereader?pairStatus=csrf');
    }

    this.clearCookie(reply, cookieCfg.pairCookieName, cookieCfg.secure);
    this.applySecurityHeaders(reply);
    const statusParam = result.outcome === 'denied' ? 'denied' : 'expired';
    return reply.status(303).redirect(`/ereader?pairStatus=${statusParam}`);
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: EREADER_POST_BODY_LIMIT_BYTES })
  @Post('pair/cancel')
  async cancelPair(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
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
    return reply.status(303).redirect('/ereader');
  }

  @ResolvesMergedBook({ params: ['bookId'] })
  @Get('books/:bookId')
  async bookDetail(@Param('bookId', ParseIntPipe) bookId: number, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/ereader');
    }

    try {
      await this.opdsBookService.validateBookAccess(bookId, session.user.id, session.user.isSuperuser, session.user.contentFilters);
    } catch (error) {
      if (error instanceof ForbiddenException) {
        return this.sendHtml(reply, renderErrorPage('Book Not Available', 'You do not have access to this book.'), 404);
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
      return this.sendHtml(reply, renderErrorPage('Book Not Available', 'This book could not be found in your e-reader catalog.'), 404);
    }

    return this.sendHtml(
      reply,
      renderBookDetailPage({
        deviceName: session.device.name,
        username: session.user.username,
        csrfToken: session.csrfToken,
        book,
        backHref: '/ereader',
      }),
      200,
    );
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
    if (!(await this.settingsService.isEnabled())) {
      return this.sendHtml(reply, renderDisabledPage(), 403);
    }

    const session = await this.resolveSession(req);
    if (!session) {
      this.applySecurityHeaders(reply);
      return reply.status(303).redirect('/ereader');
    }

    if (fileId <= 0) {
      throw new BadRequestException('Invalid file ID');
    }

    if (!session.user.isSuperuser && !session.user.permissions.includes(Permission.LibraryDownload)) {
      return this.sendHtml(
        reply,
        renderErrorPage('Downloads Disabled', 'Your account does not have permission to download books.', `/ereader/books/${bookId}`, 'Back to Book'),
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
              'Download Unavailable',
              'This book file is being updated on the server. Please return to the book page and try again in a moment.',
              `/ereader/books/${bookId}`,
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
                'Download Unavailable',
                'This book file changed while preparing your download. Please return to the book page and try again.',
                `/ereader/books/${bookId}`,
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
    const session = await this.resolveSession(req);
    const cookieCfg = this.authService.getCookieConfig();

    if (session) {
      const csrfToken = readBodyField(req, '_csrf');
      const ok = await this.authService.logoutDevice(session, csrfToken, req.ip);
      if (!ok) {
        return this.sendHtml(reply, renderErrorPage('Invalid Request', 'Please return to the library and try signing out again.'), 403);
      }
      this.clearCookie(reply, cookieCfg.sessionCookieName, cookieCfg.secure);
    }

    this.applySecurityHeaders(reply);
    return reply.status(303).redirect('/ereader?pairStatus=signed_out');
  }

  private async resolveSession(req: FastifyRequest): Promise<AuthenticatedEreaderSession | null> {
    const cookieCfg = this.authService.getCookieConfig();
    const token = readCookie(req, cookieCfg.sessionCookieName);
    return this.authService.authenticateDevice(token);
  }

  private async renderPairingView(req: FastifyRequest, reply: FastifyReply, pairUrl: string, pairStatus?: string) {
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
