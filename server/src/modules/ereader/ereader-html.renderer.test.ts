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

describe('ereader-html.renderer', () => {
  it('produces zero-JavaScript, self-contained HTML across all pages', () => {
    const pages = [
      renderDisabledPage(),
      renderErrorPage('Error', 'Something happened'),
      renderPairingPage({ pairUrl: 'https://books.example.com/pair' }),
      renderPairingPage({
        pairUrl: 'https://books.example.com/pair',
        code: 'ABCD-2345',
        status: 'pending',
        pairCsrfToken: 'csrf-token',
        expiresInMinutes: 9,
      }),
      renderBrowsePage({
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
        books: [
          {
            id: 101,
            title: 'Dune',
            folderPath: '/books/dune',
            addedAt: new Date(),
            updatedAt: new Date(),
            coverVersion: new Date(),
            description: '<p>Desert planet</p>',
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
          },
        ],
      }),
      renderBookDetailPage({
        deviceName: 'Kindle Paperwhite',
        username: 'brian',
        csrfToken: 'session-csrf',
        backHref: '/ereader',
        book: {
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
            { id: 2, format: 'mp3' },
          ],
        },
      }),
    ];

    for (const html of pages) {
      assertZeroJavaScriptAndExternalAssets(html);
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('no-referrer');
    }
  });

  it('filters out audio-only files from e-reader download links', () => {
    const html = renderBrowsePage({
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
          id: 5,
          title: 'Hybrid Book',
          folderPath: '/books/hybrid',
          addedAt: new Date(),
          updatedAt: new Date(),
          coverVersion: new Date(),
          description: null,
          seriesId: null,
          seriesName: null,
          seriesIndex: null,
          language: null,
          publisher: null,
          isbn13: null,
          hasCover: false,
          authors: ['Author'],
          files: [
            { id: 11, format: 'epub' },
            { id: 12, format: 'm4b' },
            { id: 13, format: 'mp3' },
          ],
        },
      ],
    });

    expect(html).toContain('Download EPUB');
    expect(html).not.toContain('Download M4B');
    expect(html).not.toContain('Download MP3');
  });

  it('escapes HTML injection payloads in user-supplied and metadata fields', () => {
    const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const html = renderBrowsePage({
      deviceName: xss,
      username: xss,
      csrfToken: 'safe-token',
      libraries: [{ id: 1, name: xss, bookCount: 1 }],
      query: xss,
      sort: 'recent',
      page: 1,
      pageSize: 20,
      total: 1,
      books: [
        {
          id: 1,
          title: xss,
          folderPath: '/books/x',
          addedAt: new Date(),
          updatedAt: new Date(),
          coverVersion: new Date(),
          description: xss,
          seriesId: null,
          seriesName: xss,
          seriesIndex: '1',
          language: null,
          publisher: null,
          isbn13: null,
          hasCover: false,
          authors: [xss],
          files: [{ id: 1, format: 'epub' }],
        },
      ],
    });

    assertZeroJavaScriptAndExternalAssets(html);
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });
});
