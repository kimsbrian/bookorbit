import { Readable } from 'stream';
import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EmailSendOrchestrator } from './email-send-orchestrator.service';
import { EmailProviderResolver } from './email-provider-resolver';
import { EmailFileSelector } from './email-file-selector';
import { EmailRecipientService } from './email-recipient.service';
import { EmailRecipientGroupService } from './email-recipient-group.service';
import { EmailTemplateService } from './email-template.service';
import { EmailTemplateContextService } from './email-template-context.service';
import { EmailPreferencesService } from './email-preferences.service';
import { EmailSendLogService } from './email-send-log.service';
import { EmailTransportService } from './email-transport.service';
import { EmailBookAccessService } from './email-book-access.service';
import { EmailBookReadRepository } from './email-book-read.repository';
import { NotificationService } from '../notification/notification.service';
import { BookService } from '../book/book.service';
import { DeliveryArtifactService, StaleDeliverySourceException } from '../book/delivery-artifact.service';
import { ScannerService } from '../scanner/scanner.service';
import type { RequestUser } from '../../common/types/request-user';
import type { SendBookDto } from './dto/send-book.dto';
import * as fs from 'fs';
import { KINDLE_CONVERT_SUBJECT } from './email-send.constants';
import { EMPTY_CONTENT_FILTER_RULES } from '@bookorbit/types';

vi.mock('fs');

describe('EmailSendOrchestrator', () => {
  let orchestrator: EmailSendOrchestrator;
  let providerResolver: EmailProviderResolver;
  let recipientService: EmailRecipientService;
  let groupService: EmailRecipientGroupService;
  let preferencesService: EmailPreferencesService;
  let sendLogService: EmailSendLogService;
  let transportService: EmailTransportService;
  let bookAccessService: EmailBookAccessService;
  let bookService: BookService;
  let templateService: EmailTemplateService;

  const mockUser: RequestUser = {
    id: 1,
    username: 'testuser',
    name: 'Test User',
    email: 'test@example.com',
    active: true,
    isDefaultPassword: false,
    tokenVersion: 1,
    settings: {},
    avatarUrl: null,
    provisioningMethod: 'manual',
    isSuperuser: false,
    permissions: [],

    contentFilters: EMPTY_CONTENT_FILTER_RULES,
  };

  const mockRecipient = {
    id: 10,
    email: 'recipient@test.com',
    name: 'Recipient',
    deviceType: 'kindle',
    preferredFormat: 'mobi',
    defaultTemplateId: null,
  };
  const mockFile = { id: 100, absolutePath: '/path/to/book.mobi', format: 'MOBI', relPath: 'Books/book.mobi' };
  const mockTemplate = { id: 200, subject: 'Subject {{title}}', bodyText: 'Body' };
  const mockProvider = {
    config: { host: 'smtp.test.com', fromName: 'BookOrbit Bot', fromAddress: 'bot@example.com' },
    providerId: 300,
  };
  const mockLogEntry = { id: 400 };

  beforeEach(async () => {
    // Avoid background tasks running in tests where we don't expect them
    vi.spyOn(global, 'setImmediate').mockImplementation((fn: any) => fn() as any);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailSendOrchestrator,
        {
          provide: BookService,
          useValue: {
            resolveSelectionToIds: vi.fn().mockImplementation((dto: SendBookDto) => Promise.resolve(dto.bookIds ?? [])),
          },
        },
        {
          provide: EmailProviderResolver,
          useValue: { resolve: vi.fn().mockResolvedValue(mockProvider) },
        },
        {
          provide: EmailFileSelector,
          useValue: { select: vi.fn().mockResolvedValue(mockFile) },
        },
        {
          provide: EmailRecipientService,
          useValue: {
            getOwnedById: vi.fn().mockResolvedValue(mockRecipient),
            getOwnedByIds: vi.fn().mockResolvedValue([mockRecipient]),
          },
        },
        {
          provide: EmailRecipientGroupService,
          useValue: { expandOwnedGroupToRecipientIds: vi.fn().mockResolvedValue([10]) },
        },
        {
          provide: EmailTemplateService,
          useValue: { resolveTemplate: vi.fn().mockResolvedValue(mockTemplate) },
        },
        {
          provide: EmailTemplateContextService,
          useValue: { buildForBook: vi.fn().mockResolvedValue({ title: 'Book Title' }) },
        },
        {
          provide: EmailPreferencesService,
          useValue: { getForUser: vi.fn() },
        },
        {
          provide: EmailSendLogService,
          useValue: {
            create: vi.fn().mockResolvedValue(mockLogEntry),
            markSent: vi.fn().mockResolvedValue(mockLogEntry),
            markFailed: vi.fn().mockResolvedValue({ isFinal: true }),
            getForResend: vi.fn(),
          },
        },
        {
          provide: EmailTransportService,
          useValue: { buildTransporter: vi.fn().mockReturnValue({ sendMail: vi.fn().mockResolvedValue({}) }) },
        },
        {
          provide: EmailBookAccessService,
          useValue: {
            assertUserCanAccessBook: vi.fn().mockResolvedValue(undefined),
            assertUserCanAccessBooks: vi.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: NotificationService,
          useValue: { notify: vi.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    orchestrator = module.get<EmailSendOrchestrator>(EmailSendOrchestrator);
    providerResolver = module.get<EmailProviderResolver>(EmailProviderResolver);
    recipientService = module.get<EmailRecipientService>(EmailRecipientService);
    groupService = module.get<EmailRecipientGroupService>(EmailRecipientGroupService);
    preferencesService = module.get<EmailPreferencesService>(EmailPreferencesService);
    sendLogService = module.get<EmailSendLogService>(EmailSendLogService);
    transportService = module.get<EmailTransportService>(EmailTransportService);
    bookAccessService = module.get<EmailBookAccessService>(EmailBookAccessService);
    bookService = module.get<BookService>(BookService);
    templateService = module.get<EmailTemplateService>(EmailTemplateService);

    (fs.createReadStream as vi.Mock).mockImplementation(() => Readable.from([]));
  });

  describe('send', () => {
    it('should queue emails for recipients', async () => {
      const dto: SendBookDto = { bookIds: [1], recipientIds: [10], providerId: 300 };
      const result = await orchestrator.send(dto, mockUser);

      expect(result.queued).toBe(1);
      expect(providerResolver.resolve).toHaveBeenCalledWith(mockUser, 300);
      expect(sendLogService.create).toHaveBeenCalled();
      expect(bookAccessService.assertUserCanAccessBooks).toHaveBeenCalledWith([1], mockUser);
      expect(recipientService.getOwnedByIds).toHaveBeenCalledWith([10], mockUser);
    });

    it('should resolve query selections and queue every matching book', async () => {
      const dto: SendBookDto = { query: { libraryId: 5, q: 'dune' }, recipientIds: [10], providerId: 300 };
      (bookService.resolveSelectionToIds as vi.Mock).mockResolvedValue([1, 2, 2]);

      const result = await orchestrator.send(dto, mockUser);

      expect(result.queued).toBe(2);
      expect(bookService.resolveSelectionToIds).toHaveBeenCalledWith(dto, mockUser);
      expect(bookAccessService.assertUserCanAccessBooks).toHaveBeenCalledWith([1, 2], mockUser);
      expect(sendLogService.create).toHaveBeenCalledTimes(2);
      expect(sendLogService.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ bookId: 1 }));
      expect(sendLogService.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ bookId: 2 }));
    });

    it('should expand groups and queue emails', async () => {
      const dto: SendBookDto = { bookIds: [1], groupIds: [5] };
      const result = await orchestrator.send(dto, mockUser);

      expect(result.queued).toBe(1);
      expect(groupService.expandOwnedGroupToRecipientIds).toHaveBeenCalledWith(5, mockUser);
      expect(recipientService.getOwnedByIds).toHaveBeenCalledWith([10], mockUser);
    });

    it('should throw BadRequestException if no recipients', async () => {
      const dto: SendBookDto = { bookIds: [1], recipientIds: [], groupIds: [] };
      await expect(orchestrator.send(dto, mockUser)).rejects.toThrow(BadRequestException);
    });

    it('should fail if user cannot access requested books', async () => {
      (bookAccessService.assertUserCanAccessBooks as vi.Mock).mockRejectedValue(new Error('No access to this library'));
      const dto: SendBookDto = { bookIds: [1], recipientIds: [10] };
      await expect(orchestrator.send(dto, mockUser)).rejects.toThrow('No access to this library');
    });

    it('should prefer explicit templateId over recipient default template', async () => {
      (recipientService.getOwnedByIds as vi.Mock).mockResolvedValue([{ ...mockRecipient, defaultTemplateId: 999 }]);

      await orchestrator.send(
        {
          bookIds: [1],
          recipientIds: [10],
          templateId: 123,
        },
        mockUser,
      );

      expect(templateService.resolveTemplate).toHaveBeenCalledWith(123, mockUser);
    });

    it('should fall back to user preference defaultTemplateId when recipient and request templates are missing', async () => {
      (preferencesService.getForUser as vi.Mock).mockResolvedValue({ defaultTemplateId: 777 });
      (recipientService.getOwnedByIds as vi.Mock).mockResolvedValue([{ ...mockRecipient, defaultTemplateId: null }]);

      await orchestrator.send(
        {
          bookIds: [1],
          recipientIds: [10],
        },
        mockUser,
      );

      expect(templateService.resolveTemplate).toHaveBeenCalledWith(777, mockUser);
    });
  });

  describe('quickSend', () => {
    it('should use default recipient from preferences', async () => {
      (preferencesService.getForUser as vi.Mock).mockResolvedValue({ defaultRecipientId: 10 });

      const result = await orchestrator.quickSend(1, mockUser);

      expect(result.queued).toBe(1);
      expect(bookAccessService.assertUserCanAccessBook).toHaveBeenCalledWith(1, mockUser);
      expect(recipientService.getOwnedById).toHaveBeenCalledWith(10, mockUser);
    });

    it('should throw if no default recipient', async () => {
      (preferencesService.getForUser as vi.Mock).mockResolvedValue(null);
      await expect(orchestrator.quickSend(1, mockUser)).rejects.toThrow(BadRequestException);
    });
  });

  describe('resend', () => {
    it('should queue a resend of an existing log entry', async () => {
      const existingLog = {
        userId: mockUser.id,
        bookId: 1,
        bookFileId: 100,
        providerId: 300,
        templateId: 200,
        toEmail: 'resend@test.com',
        toName: 'Resend',
        subject: 'Original Subject',
      };
      (sendLogService.getForResend as vi.Mock).mockResolvedValue(existingLog);

      const result = await orchestrator.resend(400, mockUser);

      expect(result.queued).toBe(1);
      expect(bookAccessService.assertUserCanAccessBook).toHaveBeenCalledWith(1, mockUser);
      expect(sendLogService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          toEmail: 'resend@test.com',
        }),
      );
    });
  });

  describe('dispatchSend', () => {
    let mockTransporter: { sendMail: vi.Mock };

    beforeEach(() => {
      mockTransporter = { sendMail: vi.fn().mockResolvedValue({ messageId: '123' }) };
      (transportService.buildTransporter as vi.Mock).mockReturnValue(mockTransporter);
    });

    it('uses the streamed file path for the attachment filename when relPath is stale', async () => {
      const task = { recipientEmail: 'test@test.com' } as any;
      const file = { absolutePath: '/library/Author/new.epub', relPath: 'Author/old.epub', format: 'EPUB' } as any;

      await (orchestrator as any).dispatchSend(400, {}, task, file, 'Subject', 'Body', 0);

      expect(fs.createReadStream).toHaveBeenCalledWith('/library/Author/new.epub');
      expect(mockTransporter.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [{ filename: 'new.epub', content: expect.any(Readable) }],
        }),
      );
    });

    it('should send email and mark log as sent', async () => {
      const task = { recipientEmail: 'test@test.com' } as any;
      const file = { absolutePath: '/test.mobi', relPath: 'test.mobi' } as any;

      await (orchestrator as any).dispatchSend(400, {}, task, file, 'Subject', 'Body', 0);

      expect(mockTransporter.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'test@test.com',
          subject: 'Subject',
          text: 'Body',
        }),
      );
      expect(sendLogService.markSent).toHaveBeenCalledWith(400);
    });

    it('should retry on failure', async () => {
      vi.useFakeTimers();
      vi.spyOn(global, 'setTimeout');
      mockTransporter.sendMail.mockRejectedValueOnce(Object.assign(new Error('SMTP Error'), { command: 'MAIL FROM' }));
      (sendLogService.markFailed as vi.Mock).mockResolvedValue({ isFinal: false });

      const task = { recipientEmail: 'test@test.com' } as any;
      const file = { absolutePath: '/test.mobi', relPath: 'test.mobi' } as any;

      await (orchestrator as any).dispatchSend(400, {}, task, file, 'Subject', 'Body', 0);

      expect(sendLogService.markFailed).toHaveBeenCalledWith(400, 'SMTP Error', 0);
      expect(setTimeout).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('should set subject to "convert" if task deviceType is kindle', async () => {
      const task = { recipientEmail: 'test@test.com', deviceType: 'kindle' } as any;
      const file = { absolutePath: '/test.mobi', relPath: 'test.mobi' } as any;

      await (orchestrator as any).dispatchSend(400, {}, task, file, 'Original', 'Body', 0);

      expect(mockTransporter.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: KINDLE_CONVERT_SUBJECT,
        }),
      );
    });

    it('should include from header when provider sender fields are configured', async () => {
      const task = { recipientEmail: 'test@test.com' } as any;
      const file = { absolutePath: '/test.mobi', relPath: 'test.mobi' } as any;

      await (orchestrator as any).dispatchSend(400, { fromName: 'BookOrbit Bot', fromAddress: 'bot@example.com' }, task, file, 'Subject', 'Body', 0);

      expect(mockTransporter.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'BookOrbit Bot <bot@example.com>',
        }),
      );
    });

    it('should use "convert" subject in resend if original was "convert"', async () => {
      const existingLog = {
        userId: mockUser.id,
        bookId: 1,
        bookFileId: 100,
        providerId: 300,
        templateId: 200,
        toEmail: 'resend@test.com',
        toName: 'Resend',
        subject: KINDLE_CONVERT_SUBJECT,
      };
      (sendLogService.getForResend as vi.Mock).mockResolvedValue(existingLog);

      await orchestrator.resend(400, mockUser);

      expect(sendLogService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: KINDLE_CONVERT_SUBJECT,
        }),
      );
    });

    it('should not retry if isFinal is true', async () => {
      vi.useFakeTimers();
      vi.spyOn(global, 'setTimeout');
      mockTransporter.sendMail.mockRejectedValueOnce(Object.assign(new Error('SMTP Error'), { command: 'MAIL FROM' }));
      (sendLogService.markFailed as vi.Mock).mockResolvedValue({ isFinal: true });

      const task = { recipientEmail: 'test@test.com' } as any;
      const file = { absolutePath: '/test.mobi', relPath: 'test.mobi' } as any;

      await (orchestrator as any).dispatchSend(400, {}, task, file, 'Subject', 'Body', 0);

      expect(sendLogService.markFailed).toHaveBeenCalledWith(400, 'SMTP Error', 0);
      expect(setTimeout).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  describe('buildAttachmentFilename', () => {
    it('should build filename from absolutePath instead of stale relPath', () => {
      const file = { absolutePath: '/library/Author/New Name.epub', relPath: 'Library/Author/Old Name.epub', format: 'EPUB' } as any;
      const filename = (orchestrator as any).buildAttachmentFilename(file);
      expect(filename).toBe('New Name.epub');
    });

    it('should use "book" if relPath is missing', () => {
      const file = { absolutePath: '/library/book.pdf', relPath: null, format: 'PDF' } as any;
      const filename = (orchestrator as any).buildAttachmentFilename(file);
      expect(filename).toBe('book.pdf');
    });

    it('should handle missing format', () => {
      const file = { absolutePath: '/library/some/book', relPath: 'some/old-book', format: null } as any;
      const filename = (orchestrator as any).buildAttachmentFilename(file);
      expect(filename).toBe('book');
    });
  });

  describe('stale delivery source automatic recovery', () => {
    const staleFile = {
      id: 100,
      bookId: 1,
      libraryFolderId: 1,
      absolutePath: '/library/Author/Book/book.epub',
      relPath: 'Author/Book/book.epub',
      ino: 1001n,
      sizeBytes: 1024,
      mtime: new Date('2024-01-01T00:00:00Z'),
      fileHash: 'hash-unchanged',
      format: 'epub',
      role: 'content',
      sortOrder: 0,
      mediaOverlayAvailable: false,
    };

    const repairedFile = {
      ...staleFile,
      sizeBytes: 2048,
      mtime: new Date('2024-06-01T00:00:00Z'),
    };

    function makeArtifact(sourceRevision = 'rev-1', path = staleFile.absolutePath) {
      return {
        artifactId: 'art-1',
        sourceRevision,
        requestedVariant: 'original' as const,
        actualVariant: 'original' as const,
        outcome: 'original' as const,
        path,
        sha256: sourceRevision,
        sizeBytes: 2048,
        release: vi.fn().mockResolvedValue(undefined),
      };
    }

    async function createRecoveryOrchestrator(
      overrides: {
        artifacts?: { prepare: ReturnType<typeof vi.fn> };
        scanner?: { rescanRegisteredFileAndWait: ReturnType<typeof vi.fn> };
        bookReadRepository?: { findBookById: ReturnType<typeof vi.fn>; findFileForBook: ReturnType<typeof vi.fn> };
        sendMail?: ReturnType<typeof vi.fn>;
      } = {},
    ) {
      const artifactsMock = overrides.artifacts ?? { prepare: vi.fn().mockResolvedValue(makeArtifact()) };
      const scannerMock = overrides.scanner ?? { rescanRegisteredFileAndWait: vi.fn().mockResolvedValue(true) };
      const bookReadRepoMock = overrides.bookReadRepository ?? {
        findBookById: vi.fn().mockResolvedValue({ id: 1, libraryId: 7 }),
        findFileForBook: vi.fn().mockResolvedValue(repairedFile),
      };
      const sendMailMock = overrides.sendMail ?? vi.fn().mockResolvedValue({ messageId: 'msg-1' });
      const sendLogMock = {
        create: vi.fn().mockResolvedValue({ id: 400 }),
        updateDelivery: vi.fn().mockResolvedValue(undefined),
        markSent: vi.fn().mockResolvedValue(undefined),
        markFailed: vi.fn().mockResolvedValue({ isFinal: true }),
      };

      const mod = await Test.createTestingModule({
        providers: [
          EmailSendOrchestrator,
          { provide: BookService, useValue: { resolveSelectionToIds: vi.fn().mockResolvedValue([1]) } },
          { provide: EmailBookAccessService, useValue: { assertUserCanAccessBooks: vi.fn().mockResolvedValue(undefined) } },
          { provide: EmailProviderResolver, useValue: { resolve: vi.fn().mockResolvedValue(mockProvider) } },
          { provide: EmailFileSelector, useValue: { select: vi.fn().mockResolvedValue(staleFile) } },
          {
            provide: EmailRecipientService,
            useValue: {
              getOwnedById: vi.fn().mockResolvedValue(mockRecipient),
              getOwnedByIds: vi.fn().mockResolvedValue([mockRecipient]),
            },
          },
          { provide: EmailRecipientGroupService, useValue: { expandOwnedGroupToRecipientIds: vi.fn().mockResolvedValue([]) } },
          { provide: EmailTemplateService, useValue: { resolveTemplate: vi.fn().mockResolvedValue(mockTemplate) } },
          { provide: EmailTemplateContextService, useValue: { buildForBook: vi.fn().mockResolvedValue({ title: 'Book Title' }) } },
          { provide: EmailPreferencesService, useValue: { getForUser: vi.fn().mockResolvedValue(null) } },
          { provide: EmailSendLogService, useValue: sendLogMock },
          { provide: EmailTransportService, useValue: { buildTransporter: vi.fn().mockReturnValue({ sendMail: sendMailMock }) } },
          { provide: NotificationService, useValue: { notify: vi.fn().mockResolvedValue(undefined) } },
          { provide: DeliveryArtifactService, useValue: artifactsMock },
          { provide: ScannerService, useValue: scannerMock },
          { provide: EmailBookReadRepository, useValue: bookReadRepoMock },
        ],
      }).compile();

      return {
        orchestrator: mod.get(EmailSendOrchestrator),
        artifactsMock,
        scannerMock,
        bookReadRepoMock,
        sendLogMock,
        sendMailMock,
      };
    }

    beforeEach(() => {
      vi.spyOn(global, 'setImmediate').mockImplementation(() => 0 as any);
    });

    it('leaves normal delivery unaffected without invoking single-file repair', async () => {
      const { orchestrator: svc, artifactsMock, scannerMock } = await createRecoveryOrchestrator();

      const result = await svc.send({ bookIds: [1], recipientIds: [10] }, mockUser);

      expect(result).toEqual({ queued: 1 });
      expect(artifactsMock.prepare).toHaveBeenCalledTimes(1);
      expect(scannerMock.rescanRegisteredFileAndWait).not.toHaveBeenCalled();
    });

    it('repairs stale metadata once for unchanged content, reloads the file, and logs without sensitive user data', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const artifact = makeArtifact('rev-repaired');
      const artifactsMock = {
        prepare: vi
          .fn()
          .mockRejectedValueOnce(new StaleDeliverySourceException(['sizeBytes', 'mtime']))
          .mockResolvedValueOnce(artifact),
      };
      const { orchestrator: svc, scannerMock, bookReadRepoMock } = await createRecoveryOrchestrator({ artifacts: artifactsMock });

      const result = await svc.send({ bookIds: [1], recipientIds: [10] }, mockUser);

      expect(result).toEqual({ queued: 1 });
      expect(scannerMock.rescanRegisteredFileAndWait).toHaveBeenCalledTimes(1);
      expect(scannerMock.rescanRegisteredFileAndWait).toHaveBeenCalledWith(7, 1, 100, staleFile.absolutePath);
      expect(bookReadRepoMock.findFileForBook).toHaveBeenCalledWith(1, 100);
      expect(artifactsMock.prepare).toHaveBeenCalledTimes(2);
      expect(artifactsMock.prepare).toHaveBeenNthCalledWith(2, repairedFile, 'original', undefined);

      const repairLogs = [...warnSpy.mock.calls, ...logSpy.mock.calls]
        .map((args) => String(args[0]))
        .filter((msg) => msg.includes('[email.delivery_repair]'));
      expect(repairLogs.some((msg) => msg.includes('[start] bookId=1 fileId=100 mismatchedFields=sizeBytes,mtime'))).toBe(true);
      expect(repairLogs.some((msg) => msg.includes('[end] bookId=1 fileId=100') && msg.includes('outcome=repaired'))).toBe(true);
      expect(repairLogs.every((msg) => !msg.includes(mockRecipient.email) && !msg.includes(mockUser.email))).toBe(true);
    });

    it('refuses recovery when the repaired file has genuinely changed content hash', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const artifactsMock = {
        prepare: vi.fn().mockRejectedValueOnce(new StaleDeliverySourceException(['sizeBytes'])),
      };
      const bookReadRepoMock = {
        findBookById: vi.fn().mockResolvedValue({ id: 1, libraryId: 7 }),
        findFileForBook: vi.fn().mockResolvedValue({ ...repairedFile, fileHash: 'hash-completely-different' }),
      };
      const {
        orchestrator: svc,
        scannerMock,
        sendMailMock,
      } = await createRecoveryOrchestrator({
        artifacts: artifactsMock,
        bookReadRepository: bookReadRepoMock,
      });

      await expect(svc.send({ bookIds: [1], recipientIds: [10] }, mockUser)).rejects.toBeInstanceOf(StaleDeliverySourceException);
      expect(scannerMock.rescanRegisteredFileAndWait).toHaveBeenCalledTimes(1);
      expect(artifactsMock.prepare).toHaveBeenCalledTimes(1);
      expect(sendMailMock).not.toHaveBeenCalled();
    });

    it('preserves pinned sourceRevision checks in prepareAttachment when content changed', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const artifactsMock = {
        prepare: vi
          .fn()
          .mockRejectedValueOnce(new StaleDeliverySourceException(['mtime']))
          .mockRejectedValueOnce(new ConflictException({ code: 'DELIVERY_SOURCE_CHANGED' })),
      };
      const { orchestrator: svc, scannerMock } = await createRecoveryOrchestrator({ artifacts: artifactsMock });
      const task = {
        bookId: 1,
        userId: 1,
        recipientId: 10,
        recipientEmail: 'recipient@test.com',
        recipientName: 'Recipient',
        deviceType: 'kindle',
        preferredFormat: 'epub',
        effectiveTemplateId: null,
        sourceRevision: 'pinned-rev-1',
      };

      await expect((svc as any).prepareAttachment(staleFile, task)).rejects.toBeInstanceOf(ConflictException);
      expect(scannerMock.rescanRegisteredFileAndWait).toHaveBeenCalledTimes(1);
      expect(artifactsMock.prepare).toHaveBeenNthCalledWith(2, repairedFile, null, 'pinned-rev-1');
    });

    it('does not attempt recovery for unsafe paths', async () => {
      const unsafeError = new ForbiddenException({ code: 'DELIVERY_SOURCE_OUTSIDE_LIBRARY' });
      const artifactsMock = {
        prepare: vi.fn().mockRejectedValueOnce(unsafeError),
      };
      const { orchestrator: svc, scannerMock, sendMailMock } = await createRecoveryOrchestrator({ artifacts: artifactsMock });

      await expect(svc.send({ bookIds: [1], recipientIds: [10] }, mockUser)).rejects.toBe(unsafeError);
      expect(scannerMock.rescanRegisteredFileAndWait).not.toHaveBeenCalled();
      expect(artifactsMock.prepare).toHaveBeenCalledTimes(1);
      expect(sendMailMock).not.toHaveBeenCalled();
    });

    it('terminates without looping when single-file repair fails or retry still sees stale metadata', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      // Case 1: rescanRegisteredFileAndWait returns false
      const artifactsFailRepair = {
        prepare: vi.fn().mockRejectedValue(new StaleDeliverySourceException(['sizeBytes'])),
      };
      const scannerFailRepair = { rescanRegisteredFileAndWait: vi.fn().mockResolvedValue(false) };
      const case1 = await createRecoveryOrchestrator({ artifacts: artifactsFailRepair, scanner: scannerFailRepair });

      await expect(case1.orchestrator.send({ bookIds: [1], recipientIds: [10] }, mockUser)).rejects.toBeInstanceOf(StaleDeliverySourceException);
      expect(scannerFailRepair.rescanRegisteredFileAndWait).toHaveBeenCalledTimes(1);
      expect(artifactsFailRepair.prepare).toHaveBeenCalledTimes(1);
      expect(case1.sendMailMock).not.toHaveBeenCalled();

      // Case 2: repair returns true, but retry still throws StaleDeliverySourceException
      const artifactsStillStale = {
        prepare: vi.fn().mockRejectedValue(new StaleDeliverySourceException(['mtime'])),
      };
      const scannerSucceeds = { rescanRegisteredFileAndWait: vi.fn().mockResolvedValue(true) };
      const case2 = await createRecoveryOrchestrator({ artifacts: artifactsStillStale, scanner: scannerSucceeds });

      await expect(case2.orchestrator.send({ bookIds: [1], recipientIds: [10] }, mockUser)).rejects.toBeInstanceOf(StaleDeliverySourceException);
      expect(scannerSucceeds.rescanRegisteredFileAndWait).toHaveBeenCalledTimes(1);
      expect(artifactsStillStale.prepare).toHaveBeenCalledTimes(2);
      expect(case2.sendMailMock).not.toHaveBeenCalled();
    });
  });
});
