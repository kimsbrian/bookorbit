import { describe, expect, it } from 'vitest';

import { renderBookDetailPage, renderBrowsePage, renderDisabledPage, renderErrorPage, renderPairingPage } from './ereader-html.renderer';

function assertZeroJavaScriptAndExternalAssets(html: string) {
  const lower = html.toLowerCase();
  expect(lower).not.toContain('<script');
  const tagsWithoutQuotedValues = lower.replace(/"[^"]*"/g, '""');
  expect(tagsWithoutQuotedValues).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/);
  expect(lower).not.toMatch(/<link[^>]+rel=/);
  expect(lower).not.toMatch(/<img[^>]+src=/);
}

const SAMPLE_BOOK = {
  id: 101,
  title: 'Dune',
  folderPath: '/books/dune',
  addedAt: new Date(),
  updatedAt: new Date(),
  coverVersion: new Date(),
  description: '<p>Desert <b>planet</b></p>',
  seriesId: 1,
  seriesName: 'Dune',
  seriesIndex: '1',
  language: 'en',
  publisher: 'Chilton',
  isbn13: '9780441172719',
  hasCover: false,
  authors: ['Frank Herbert'],
  files: [
    { id: 1, format: 'epub' },
    { id: 2, format: 'm4b' },
  ],
};

describe('ereader-html.renderer', () => {
  it('produces zero-JavaScript, self-contained HTML across Kindle and Kobo pages', () => {
    const pages = [
      renderDisabledPage('kindle'),
      renderDisabledPage('kobo'),
      renderErrorPage('kindle', 'Error', 'Something happened'),
      renderPairingPage({ mode: 'kindle', pairUrl: 'https://books.example.com/pair' }),
      renderPairingPage({
        mode: 'kobo',
        pairUrl: 'https://books.example.com/pair',
        code: 'ABCD-2345',
        status: 'pending',
        pairCsrfToken: 'csrf-token',
        expiresInMinutes: 9,
      }),
      renderBrowsePage({
        mode: 'kindle',
        deviceName: 'Kindle Paperwhite',
        username: 'brian',
        csrfToken: 'session-csrf',
        libraries: [{ id: 1, name: 'Fiction', bookCount: 12 }],
        selectedLibraryId: 1,
        query: 'dune',
        sort: 'recent',
        page: 1,
        pageSize: 20,
        total: 1,
        books: [SAMPLE_BOOK],
        kindleRecipientName: 'My Kindle',
      }),
      renderBrowsePage({
        mode: 'kobo',
        deviceName: 'Kobo Clara',
        username: 'brian',
        csrfToken: 'session-csrf',
        libraries: [{ id: 1, name: 'Fiction', bookCount: 12 }],
        selectedLibraryId: 1,
        query: 'dune',
        sort: 'recent',
        page: 1,
        pageSize: 20,
        total: 1,
        books: [SAMPLE_BOOK],
      }),
      renderBookDetailPage({
        mode: 'kindle',
        deviceName: 'Kindle Paperwhite',
        username: 'brian',
        csrfToken: 'session-csrf',
        backHref: '/kindle',
        book: SAMPLE_BOOK,
        kindleRecipientName: 'My Kindle',
      }),
      renderBookDetailPage({
        mode: 'kobo',
        deviceName: 'Kobo Clara',
        username: 'brian',
        csrfToken: 'session-csrf',
        backHref: '/kobo',
        book: SAMPLE_BOOK,
      }),
    ];

    for (const html of pages) {
      assertZeroJavaScriptAndExternalAssets(html);
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('no-referrer');
    }
  });

  it('renders Send to Kindle actions with persistent status badges and no raw EPUB downloads on /kindle', () => {
    const html = renderBrowsePage({
      mode: 'kindle',
      deviceName: 'Kindle Paperwhite',
      username: 'brian',
      csrfToken: 'csrf-123',
      libraries: [],
      query: '',
      sort: 'recent',
      page: 1,
      pageSize: 20,
      total: 1,
      books: [SAMPLE_BOOK],
      kindleRecipientName: 'Living Room Kindle',
      sendStatusByBookId: new Map([[101, { status: 'sent', createdAt: new Date('2026-12-31T12:00:00Z'), sentAt: new Date('2026-12-31T12:01:00Z') }]]),
    });

    expect(html).toContain('BookOrbit Kindle');
    expect(html).toContain('Sending to: Living Room Kindle');
    expect(html).toContain('Sent to Kindle (Dec 31)');
    expect(html).toContain('action="/kindle/books/101/send"');
    expect(html).toContain('Send Again');
    expect(html).not.toContain('Download EPUB');
    expect(html).not.toContain('/download/');
  });

  it('filters out audio-only files from /kobo download links', () => {
    const html = renderBrowsePage({
      mode: 'kobo',
      deviceName: 'Kobo',
      username: 'brian',
      csrfToken: 'csrf',
      libraries: [],
      query: '',
      sort: 'recent',
      page: 1,
      pageSize: 20,
      total: 1,
      books: [
        {
          ...SAMPLE_BOOK,
          id: 5,
          title: 'Hybrid Book',
          files: [
            { id: 11, format: 'epub' },
            { id: 12, format: 'm4b' },
            { id: 13, format: 'mp3' },
          ],
        },
      ],
    });

    expect(html).toContain('BookOrbit Kobo');
    expect(html).toContain('/kobo/books/5/download/11');
    expect(html).toContain('Download EPUB');
    expect(html).not.toContain('Download M4B');
    expect(html).not.toContain('Download MP3');
    expect(html).not.toContain('Send to Kindle');
  });

  it('escapes HTML injection payloads in user-supplied and metadata fields', () => {
    const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const html = renderBrowsePage({
      mode: 'kindle',
      deviceName: xss,
      username: xss,
      csrfToken: 'safe-token',
      libraries: [{ id: 1, name: xss, bookCount: 1 }],
      query: xss,
      sort: 'recent',
      page: 1,
      pageSize: 20,
      total: 1,
      kindleRecipientName: xss,
      books: [
        {
          ...SAMPLE_BOOK,
          id: 1,
          title: xss,
          description: xss,
          seriesName: xss,
          authors: [xss],
        },
      ],
    });

    assertZeroJavaScriptAndExternalAssets(html);
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });
});
