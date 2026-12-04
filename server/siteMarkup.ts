import { MISSING_SITE_PAGE, SITE_PAGES, SITE_PATHS, type SitePage } from '../shared/sitePages.ts';

export function escapeMarkup(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function renderSiteMarkup(html: string, origin: string, page: SitePage | undefined) {
  const metadata = page ? SITE_PAGES[page] : MISSING_SITE_PAGE;
  const title = escapeMarkup(metadata.title);
  const description = escapeMarkup(metadata.description);
  const canonical = metadata.indexable && page ? escapeMarkup(origin + SITE_PATHS[page]) : null;
  return html.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(/(<meta\s+(?:name|property)="(?:description|og:description|twitter:description)"\s+content=")[^"]*(")/g, (_, start, end) => start + description + end)
    .replace(/(<meta\s+(?:name|property)="(?:og:title|twitter:title)"\s+content=")[^"]*(")/g, (_, start, end) => start + title + end)
    .replace('content="index, follow"', metadata.indexable ? 'content="index, follow"' : 'content="noindex, nofollow"')
    .replaceAll('content="/screenshot.png"', () => `content="${escapeMarkup(origin + '/screenshot.png')}"`)
    .replace('</head>', () => canonical
      ? `<link rel="canonical" href="${canonical}"><meta property="og:url" content="${canonical}"></head>`
      : '</head>');
}
