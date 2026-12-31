import { isAudioFormat } from '@bookorbit/types';
import type { OpdsBookEntry } from '../opds/opds-book.service';
import type { EreaderPortalMode } from './ereader.constants';

export type EreaderBrowseSort = 'recent' | 'title_asc' | 'author_asc';

export interface EreaderLibraryOption {
  id: number;
  name: string;
  bookCount: number;
}

export interface EreaderBookSendStatus {
  status: string;
  createdAt: Date;
  sentAt: Date | null;
}

export interface EreaderBrowsePageModel {
  mode: EreaderPortalMode;
  deviceName: string;
  username: string;
  csrfToken: string;
  libraries: EreaderLibraryOption[];
  selectedLibraryId?: number;
  query: string;
  sort: EreaderBrowseSort;
  page: number;
  pageSize: number;
  total: number;
  books: OpdsBookEntry[];
  kindleRecipientName?: string;
  kindleUnavailableReason?: string;
  sendStatusByBookId?: ReadonlyMap<number, EreaderBookSendStatus>;
  notice?: string;
  error?: string;
}

export interface EreaderBookDetailModel {
  mode: EreaderPortalMode;
  deviceName: string;
  username: string;
  csrfToken: string;
  book: OpdsBookEntry;
  backHref: string;
  kindleRecipientName?: string;
  kindleUnavailableReason?: string;
  sendStatus?: EreaderBookSendStatus;
  notice?: string;
  error?: string;
}

export interface EreaderPairingPageModel {
  mode: EreaderPortalMode;
  pairUrl: string;
  code?: string;
  status?: 'pending' | 'approved' | 'denied';
  pairCsrfToken?: string;
  expiresInMinutes?: number;
  notice?: string;
  error?: string;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function escapeHtml(value: string | null | undefined): string {
  if (!value) return '';
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function filterDownloadableFiles(files: readonly { id: number; format: string }[]): { id: number; format: string }[] {
  return files.filter((file) => !isAudioFormat(file.format));
}

function basePathForMode(mode: EreaderPortalMode): '/kindle' | '/kobo' {
  return mode === 'kindle' ? '/kindle' : '/kobo';
}

function brandTitleForMode(mode: EreaderPortalMode): string {
  return mode === 'kindle' ? 'BookOrbit Kindle' : 'BookOrbit Kobo';
}

function formatShortDateUtc(date: Date): string {
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? 'Jan';
  return `${month} ${date.getUTCDate()}`;
}

function formatSendStatusText(status: EreaderBookSendStatus | undefined): string | null {
  if (!status) return null;
  if (status.status === 'sent') {
    const timestamp = status.sentAt ?? status.createdAt;
    return `Sent to Kindle (${formatShortDateUtc(timestamp)})`;
  }
  if (status.status === 'pending') {
    return 'Sending to Kindle...';
  }
  if (status.status === 'failed') {
    return 'Last send to Kindle failed';
  }
  return null;
}

function sendButtonLabelForStatus(status: EreaderBookSendStatus | undefined): string {
  if (!status) return 'Send to Kindle';
  if (status.status === 'failed') return 'Retry Send to Kindle';
  return 'Send Again';
}

function buildBrowseHref(mode: EreaderPortalMode, params: { libraryId?: number; q?: string; sort?: EreaderBrowseSort; page?: number }): string {
  const basePath = basePathForMode(mode);
  const search = new URLSearchParams();
  if (params.libraryId !== undefined) search.set('libraryId', String(params.libraryId));
  if (params.q && params.q.trim().length > 0) search.set('q', params.q.trim());
  if (params.sort && params.sort !== 'recent') search.set('sort', params.sort);
  if (params.page && params.page > 1) search.set('page', String(params.page));
  const qs = search.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

const BASE_CSS = `
*{box-sizing:border-box}
body{margin:0;padding:16px;background:#fff;color:#000;font-family:Georgia,"Times New Roman",serif;font-size:17px;line-height:1.45}
.wrap{max-width:720px;margin:0 auto}
header{border-bottom:2px solid #000;padding-bottom:10px;margin-bottom:16px}
.top-row{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px}
h1{margin:0;font-size:24px;line-height:1.25}
h2{margin:0 0 8px 0;font-size:20px;line-height:1.3}
p{margin:0 0 12px 0}
.muted{color:#333;font-size:15px}
.code-box{border:3px solid #000;padding:20px 14px;margin:20px 0;text-align:center;font-family:"Courier New",Courier,monospace;font-size:32px;font-weight:700;letter-spacing:3px;background:#fff;color:#000}
.banner{border:2px solid #000;padding:12px 14px;margin:0 0 16px 0;font-weight:700}
.btn{display:inline-block;min-height:44px;padding:10px 18px;border:2px solid #000;background:#000;color:#fff;font-family:inherit;font-size:16px;font-weight:700;text-decoration:none;cursor:pointer;line-height:1.25}
.btn-secondary{background:#fff;color:#000}
.btn-sm{min-height:40px;padding:8px 14px;font-size:15px}
.inline-form{display:inline;margin:0}
.actions{margin:16px 0}
.actions .btn,.actions form{margin-right:8px;margin-bottom:10px}
.pair-actions{margin:20px 0}
.pair-actions form{display:block;margin:0 0 12px 0}
.pair-actions .btn{display:block;width:100%;min-height:50px;padding:14px 18px;font-size:17px;text-align:center}
.nav-row{margin:0 0 12px 0;padding-bottom:8px;border-bottom:1px solid #000}
.chip{display:inline-block;min-height:40px;padding:8px 12px;margin:0 6px 8px 0;border:2px solid #000;color:#000;background:#fff;text-decoration:none;font-size:15px;font-weight:700}
.chip-active{background:#000;color:#fff}
.search-form{margin:0 0 14px 0}
.search-input{width:100%;max-width:420px;min-height:44px;padding:8px 12px;border:2px solid #000;background:#fff;color:#000;font-family:inherit;font-size:17px;margin-right:8px;margin-bottom:8px}
.sort-row{margin:0 0 14px 0;font-size:15px}
.sort-link{display:inline-block;min-height:38px;padding:8px 12px;margin:0 8px 8px 0;border:1px solid #000;color:#000;text-decoration:none}
.sort-active{background:#000;color:#fff;font-weight:700}
.book-card{border:2px solid #000;padding:14px;margin-bottom:12px}
.book-title{font-size:19px;font-weight:700;margin:0 0 4px 0}
.book-title a{color:#000;text-decoration:underline}
.book-meta{margin:0 0 10px 0;color:#222;font-size:15px}
.send-status{font-size:14px;font-weight:700;margin:0 0 10px 0}
.book-links a,.book-links form{display:inline-block;margin-right:8px;margin-bottom:8px}
.pager{border-top:2px solid #000;padding-top:14px;margin-top:16px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px}
.detail-meta{border-top:1px solid #000;border-bottom:1px solid #000;padding:10px 0;margin:12px 0}
.desc{white-space:pre-line;margin:14px 0}
.url-line{font-family:"Courier New",Courier,monospace;font-size:18px;font-weight:700;word-break:break-all}
ol{padding-left:24px;margin:0 0 18px 0}
li{margin-bottom:10px}
`;

function renderLayout(title: string, body: string): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title)} - BookOrbit</title>`,
    `<style>${BASE_CSS}</style>`,
    '</head>',
    '<body>',
    '<div class="wrap">',
    body,
    '</div>',
    '</body>',
    '</html>',
  ].join('');
}

export function renderDisabledPage(mode: EreaderPortalMode = 'kindle'): string {
  return renderLayout(
    'E-Reader Portal Disabled',
    `<header><h1>${escapeHtml(brandTitleForMode(mode))}</h1></header>
<div class="banner">The Lightweight E-Reader Portal is currently turned off.</div>
<p>Ask your BookOrbit administrator to turn it on in <strong>Settings &rarr; Devices &rarr; E-Reader Portal</strong>.</p>`,
  );
}

export function renderErrorPage(
  mode: EreaderPortalMode,
  title: string,
  message: string,
  backHref: string = basePathForMode(mode),
  backLabel = 'Back to Library',
): string {
  return renderLayout(
    title,
    `<header><h1>${escapeHtml(brandTitleForMode(mode))}</h1></header>
<div class="banner">${escapeHtml(title)}</div>
<p>${escapeHtml(message)}</p>
<div class="actions"><a class="btn" href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a></div>`,
  );
}

export function renderPairingPage(model: EreaderPairingPageModel): string {
  const basePath = basePathForMode(model.mode);
  const brand = brandTitleForMode(model.mode);
  const noticeHtml = model.notice ? `<div class="banner">${escapeHtml(model.notice)}</div>` : '';
  const errorHtml = model.error ? `<div class="banner">${escapeHtml(model.error)}</div>` : '';

  if (!model.code || !model.pairCsrfToken) {
    return renderLayout(
      'Connect E-Reader',
      `<header><h1>${escapeHtml(brand)}</h1></header>
${noticeHtml}${errorHtml}
<h2>Connect this device to your library</h2>
<p>No password or browser sign-in is needed on your e-reader. You will get a short pairing code to approve on your phone or computer.</p>
<div class="pair-actions">
  <form method="POST" action="${basePath}/pair/start">
    <button type="submit" class="btn">Get Pairing Code</button>
  </form>
</div>`,
    );
  }

  const expiryText =
    model.expiresInMinutes !== undefined && model.expiresInMinutes > 0
      ? `Code expires in about ${model.expiresInMinutes} minute${model.expiresInMinutes === 1 ? '' : 's'}.`
      : 'Code expires shortly.';

  const heading = model.status === 'approved' ? 'This e-reader is approved' : 'Approve this e-reader';
  const primaryLabel = model.status === 'approved' ? 'Continue to Your Library' : "I've Approved It - Continue";

  return renderLayout(
    'Pair E-Reader',
    `<header><h1>${escapeHtml(brand)}</h1></header>
${noticeHtml}${errorHtml}
<h2>${escapeHtml(heading)}</h2>
<div class="code-box" aria-label="Pairing code">${escapeHtml(model.code)}</div>
<ol>
  <li>On your phone or computer, open:<br><span class="url-line">${escapeHtml(model.pairUrl)}</span></li>
  <li>Sign in if prompted, enter the code above, and tap <strong>Approve</strong>.</li>
  <li>Come back here and tap <strong>${escapeHtml(primaryLabel)}</strong>.</li>
</ol>
<p class="muted">${escapeHtml(expiryText)}</p>
<div class="pair-actions">
  <form method="POST" action="${basePath}/pair/complete">
    <input type="hidden" name="_csrf" value="${escapeHtml(model.pairCsrfToken)}">
    <button type="submit" class="btn">${escapeHtml(primaryLabel)}</button>
  </form>
  <form method="POST" action="${basePath}/pair/cancel">
    <input type="hidden" name="_csrf" value="${escapeHtml(model.pairCsrfToken)}">
    <button type="submit" class="btn btn-secondary">Get a New Code</button>
  </form>
</div>`,
  );
}

export function renderBrowsePage(model: EreaderBrowsePageModel): string {
  const basePath = basePathForMode(model.mode);
  const brand = brandTitleForMode(model.mode);
  const totalPages = Math.max(1, Math.ceil(model.total / model.pageSize));
  const currentBrowseHref = buildBrowseHref(model.mode, {
    libraryId: model.selectedLibraryId,
    q: model.query,
    sort: model.sort,
    page: model.page,
  });

  const libraryLinks = [
    `<a class="chip${model.selectedLibraryId === undefined ? ' chip-active' : ''}" href="${escapeHtml(buildBrowseHref(model.mode, { q: model.query, sort: model.sort }))}">All Libraries</a>`,
    ...model.libraries.map((lib) => {
      const active = model.selectedLibraryId === lib.id;
      const href = buildBrowseHref(model.mode, { libraryId: lib.id, q: model.query, sort: model.sort });
      return `<a class="chip${active ? ' chip-active' : ''}" href="${escapeHtml(href)}">${escapeHtml(lib.name)} (${lib.bookCount})</a>`;
    }),
  ].join('');

  const sortOptions: Array<{ key: EreaderBrowseSort; label: string }> = [
    { key: 'recent', label: 'Recently Added' },
    { key: 'title_asc', label: 'Title A-Z' },
    { key: 'author_asc', label: 'Author A-Z' },
  ];
  const sortHtml = sortOptions
    .map((option) => {
      const href = buildBrowseHref(model.mode, { libraryId: model.selectedLibraryId, q: model.query, sort: option.key });
      return `<a class="sort-link${model.sort === option.key ? ' sort-active' : ''}" href="${escapeHtml(href)}">${escapeHtml(option.label)}</a>`;
    })
    .join('');

  const hiddenLibraryInput = model.selectedLibraryId !== undefined ? `<input type="hidden" name="libraryId" value="${model.selectedLibraryId}">` : '';
  const hiddenSortInput = model.sort !== 'recent' ? `<input type="hidden" name="sort" value="${escapeHtml(model.sort)}">` : '';
  const clearSearchLink = model.query
    ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(buildBrowseHref(model.mode, { libraryId: model.selectedLibraryId, sort: model.sort }))}">Clear</a>`
    : '';

  const noticeHtml = model.notice ? `<div class="banner">${escapeHtml(model.notice)}</div>` : '';
  const errorHtml = model.error ? `<div class="banner">${escapeHtml(model.error)}</div>` : '';
  const unavailableHtml =
    model.mode === 'kindle' && model.kindleUnavailableReason ? `<div class="banner">${escapeHtml(model.kindleUnavailableReason)}</div>` : '';
  const canSendToKindle = model.mode === 'kindle' && Boolean(model.kindleRecipientName) && !model.kindleUnavailableReason;

  const booksHtml =
    model.books.length === 0
      ? `<div class="book-card"><p><strong>No books found.</strong></p><p class="muted">Try a different search or switch libraries.</p></div>`
      : model.books
          .map((book) => {
            const authorsText = book.authors.length > 0 ? book.authors.join(', ') : 'Unknown author';
            const seriesText = book.seriesName ? `${book.seriesName}${book.seriesIndex ? ` #${book.seriesIndex}` : ''}` : '';
            const metaLine = seriesText ? `${authorsText} | ${seriesText}` : authorsText;
            const files = filterDownloadableFiles(book.files);
            const sendStatus = model.mode === 'kindle' ? model.sendStatusByBookId?.get(book.id) : undefined;
            const sendStatusText = formatSendStatusText(sendStatus);
            const sendStatusHtml = sendStatusText ? `<div class="send-status">${escapeHtml(sendStatusText)}</div>` : '';

            let primaryActionsHtml = '';
            if (model.mode === 'kindle') {
              if (canSendToKindle && files.length > 0) {
                const label = sendButtonLabelForStatus(sendStatus);
                primaryActionsHtml = `<form method="POST" action="/kindle/books/${book.id}/send"><input type="hidden" name="_csrf" value="${escapeHtml(model.csrfToken)}"><input type="hidden" name="returnTo" value="${escapeHtml(currentBrowseHref)}"><button type="submit" class="btn btn-sm">${escapeHtml(label)}</button></form>`;
              }
            } else {
              primaryActionsHtml = files
                .map(
                  (file) =>
                    `<a class="btn btn-sm" href="/kobo/books/${book.id}/download/${file.id}">Download ${escapeHtml(file.format.toUpperCase())}</a>`,
                )
                .join('');
            }

            return `<article class="book-card">
  <div class="book-title"><a href="${basePath}/books/${book.id}">${escapeHtml(book.title)}</a></div>
  <div class="book-meta">${escapeHtml(metaLine)}</div>
  ${sendStatusHtml}
  <div class="book-links">${primaryActionsHtml}<a class="btn btn-secondary btn-sm" href="${basePath}/books/${book.id}">Details</a></div>
</article>`;
          })
          .join('');

  const prevLink =
    model.page > 1
      ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(buildBrowseHref(model.mode, { libraryId: model.selectedLibraryId, q: model.query, sort: model.sort, page: model.page - 1 }))}">&larr; Previous</a>`
      : '<span class="muted">First page</span>';

  const nextLink =
    model.page < totalPages
      ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(buildBrowseHref(model.mode, { libraryId: model.selectedLibraryId, q: model.query, sort: model.sort, page: model.page + 1 }))}">Next &rarr;</a>`
      : '<span class="muted">Last page</span>';

  const recipientSubtitle =
    model.mode === 'kindle' && model.kindleRecipientName ? ` &middot; Sending to: ${escapeHtml(model.kindleRecipientName)}` : '';

  return renderLayout(
    'Library',
    `<header>
  <div class="top-row">
    <h1>${escapeHtml(brand)}</h1>
    <form method="POST" action="${basePath}/logout" class="inline-form">
      <input type="hidden" name="_csrf" value="${escapeHtml(model.csrfToken)}">
      <button type="submit" class="btn btn-secondary btn-sm">Sign Out</button>
    </form>
  </div>
  <div class="muted">${escapeHtml(model.deviceName)} (${escapeHtml(model.username)})${recipientSubtitle}</div>
</header>
${noticeHtml}${errorHtml}${unavailableHtml}
<nav class="nav-row" aria-label="Libraries">${libraryLinks}</nav>
<form method="GET" action="${basePath}" class="search-form" role="search">
  ${hiddenLibraryInput}${hiddenSortInput}
  <label for="ereader-q" class="muted" style="display:block;margin-bottom:4px">Search title, author, or series</label>
  <input id="ereader-q" type="search" name="q" value="${escapeHtml(model.query)}" class="search-input" maxlength="200" placeholder="Search books...">
  <button type="submit" class="btn btn-sm">Search</button>
  ${clearSearchLink}
</form>
<div class="sort-row">Sort: ${sortHtml}</div>
<p class="muted">${model.total} book${model.total === 1 ? '' : 's'} &middot; Page ${model.page} of ${totalPages}</p>
${booksHtml}
<nav class="pager" aria-label="Pagination">
  <div>${prevLink}</div>
  <div class="muted">Page ${model.page} / ${totalPages}</div>
  <div>${nextLink}</div>
</nav>`,
  );
}

export function renderBookDetailPage(model: EreaderBookDetailModel): string {
  const { book } = model;
  const basePath = basePathForMode(model.mode);
  const brand = brandTitleForMode(model.mode);
  const authorsText = book.authors.length > 0 ? book.authors.join(', ') : 'Unknown author';
  const seriesText = book.seriesName ? `${book.seriesName}${book.seriesIndex ? ` #${book.seriesIndex}` : ''}` : null;
  const files = filterDownloadableFiles(book.files);
  const noticeHtml = model.notice ? `<div class="banner">${escapeHtml(model.notice)}</div>` : '';
  const errorHtml = model.error ? `<div class="banner">${escapeHtml(model.error)}</div>` : '';
  const unavailableHtml =
    model.mode === 'kindle' && model.kindleUnavailableReason ? `<div class="banner">${escapeHtml(model.kindleUnavailableReason)}</div>` : '';
  const sendStatusText = model.mode === 'kindle' ? formatSendStatusText(model.sendStatus) : null;
  const sendStatusHtml = sendStatusText ? `<div class="send-status">${escapeHtml(sendStatusText)}</div>` : '';

  let actionsHtml: string;
  if (model.mode === 'kindle') {
    if (files.length === 0) {
      actionsHtml = '<p class="muted">No sendable ebook formats are available for this book.</p>';
    } else if (model.kindleRecipientName && !model.kindleUnavailableReason) {
      const label = sendButtonLabelForStatus(model.sendStatus);
      actionsHtml = `<form method="POST" action="/kindle/books/${book.id}/send"><input type="hidden" name="_csrf" value="${escapeHtml(model.csrfToken)}"><input type="hidden" name="returnTo" value="${basePath}/books/${book.id}"><button type="submit" class="btn">${escapeHtml(label)}</button></form>`;
    } else {
      actionsHtml = '';
    }
  } else {
    actionsHtml =
      files.length === 0
        ? '<p class="muted">No downloadable ebook formats are available for this book.</p>'
        : files
            .map((file) => `<a class="btn" href="/kobo/books/${book.id}/download/${file.id}">Download ${escapeHtml(file.format.toUpperCase())}</a>`)
            .join(' ');
  }

  const metaParts: string[] = [`<strong>Author:</strong> ${escapeHtml(authorsText)}`];
  if (seriesText) metaParts.push(`<strong>Series:</strong> ${escapeHtml(seriesText)}`);
  if (book.publisher) metaParts.push(`<strong>Publisher:</strong> ${escapeHtml(book.publisher)}`);
  if (book.language) metaParts.push(`<strong>Language:</strong> ${escapeHtml(book.language)}`);
  if (book.isbn13) metaParts.push(`<strong>ISBN:</strong> ${escapeHtml(book.isbn13)}`);

  const plainDescription = book.description ? stripHtmlTags(book.description) : '';
  const descriptionHtml = plainDescription ? `<div class="desc">${escapeHtml(plainDescription)}</div>` : '';
  const recipientSubtitle =
    model.mode === 'kindle' && model.kindleRecipientName ? ` &middot; Sending to: ${escapeHtml(model.kindleRecipientName)}` : '';

  return renderLayout(
    book.title,
    `<header>
  <div class="top-row">
    <h1>${escapeHtml(brand)}</h1>
    <a class="btn btn-secondary btn-sm" href="${escapeHtml(model.backHref)}">&larr; Back to Library</a>
  </div>
  <div class="muted">${escapeHtml(model.deviceName)} (${escapeHtml(model.username)})${recipientSubtitle}</div>
</header>
${noticeHtml}${errorHtml}${unavailableHtml}
<h2>${escapeHtml(book.title)}</h2>
<div class="detail-meta">${metaParts.map((part) => `<div>${part}</div>`).join('')}</div>
${sendStatusHtml}
${actionsHtml ? `<div class="actions">${actionsHtml}</div>` : ''}
${descriptionHtml}`,
  );
}
