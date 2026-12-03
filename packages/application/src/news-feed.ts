import type { NewsFeedItem } from '@assistant/persistence';
import { SaxesParser } from 'saxes';
import { fetchPublicWebResponse, type PublicWebFetch } from './public-web.js';

const MAX_FEED_BYTES = 256 * 1024;
const MAX_ITEMS = 10;
const XML_TYPES = new Set(['application/rss+xml', 'application/xml', 'text/xml']);

export function newsFeedUrl(value: string): string {
  const raw = value.trim();
  const url = new URL(raw);
  if (
    raw.length > 2048 ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.search ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    throw new Error(
      'Enter a public HTTPS feed address without credentials, a query, or a fragment.',
    );
  }
  return url.href;
}

const RSS_DATE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), )?(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}:\d{2}(?::\d{2})?) (GMT|UTC|[+-]\d{4})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function publicationTime(value: string): string | undefined {
  if (value.length > 80) return;
  const [, day, month, year, time, zone] = RSS_DATE.exec(value.trim().replace(/\s+/g, ' ')) ?? [];
  if (!day || !month || !year || !time || !zone) return;
  const date = `${year}-${String(MONTHS.indexOf(month) + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
  const local = `${date}T${time.length === 5 ? `${time}:00` : time}`;
  const utc = new Date(`${local}Z`);
  // Date parsing can roll impossible dates and 24:00 into the next day.
  if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 19) !== local) return;
  const offset = zone === 'GMT' || zone === 'UTC' ? 'Z' : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const published = new Date(`${local}${offset}`);
  if (Number.isFinite(+published)) return published.toISOString();
}

function parseRss(xml: string): NewsFeedItem[] {
  const items: NewsFeedItem[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let isChannel = false;
  let sawChannel = false;
  let item: Record<'title' | 'link' | 'pubDate', string> | null = null;
  let field: 'title' | 'link' | 'pubDate' | null = null;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('doctype', () => {
    throw new Error('Feed document types are unsupported');
  });
  parser.on('error', (error) => {
    throw error;
  });
  parser.on('opentag', ({ name }) => {
    if (++depth > 32) throw new Error('Feed is too deeply nested');
    if (depth === 1 && name !== 'rss') throw new Error('Expected an RSS feed');
    if (depth === 2 && name === 'channel') {
      if (sawChannel) throw new Error('Expected one RSS channel');
      isChannel = true;
      sawChannel = true;
    }
    if (depth === 3 && isChannel && name === 'item' && items.length < MAX_ITEMS) {
      item = { title: '', link: '', pubDate: '' };
    }
    if (depth === 4 && item && (name === 'title' || name === 'link' || name === 'pubDate'))
      field = name;
  });
  function append(value: string) {
    if (depth === 4 && item && field)
      item[field] = (item[field] + value).slice(0, field === 'pubDate' ? 81 : 2048);
  }
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === 2) isChannel = false;
    if (depth === 4) field = null;
    if (depth === 3 && item) {
      const title = item.title.trim().slice(0, 300);
      let url: string | null = null;
      try {
        const link = new URL(item.link.trim());
        if (link.protocol === 'https:' && !link.username && !link.password) url = link.href;
      } catch {
        // A headline can be displayed without a valid article link.
      }
      const publishedAt = publicationTime(item.pubDate);
      const key = JSON.stringify([url, title, publishedAt]);
      if (title && !seen.has(key)) {
        seen.add(key);
        items.push({ title, url, ...(publishedAt ? { publishedAt } : {}) });
      }
      item = null;
    }
    depth--;
  });
  parser.write(xml).close();
  if (!sawChannel) throw new Error('Missing RSS channel');
  return items;
}

/** A single guarded GET. No redirects, secondary requests, credentials or cookies. */
export async function readNewsFeed(
  endpoint: string,
  fetchPublic: PublicWebFetch = fetchPublicWebResponse,
): Promise<NewsFeedItem[]> {
  if (newsFeedUrl(endpoint) !== endpoint) throw new Error('Invalid feed address');
  const signal = AbortSignal.timeout(8_000);
  const response = await fetchPublic(endpoint, signal, { accept: [...XML_TYPES].join(',') });
  try {
    const contentType = response.headers.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    const encoding = response.headers.contentEncoding.trim().toLowerCase();
    if (
      response.status < 200 ||
      response.status >= 300 ||
      !XML_TYPES.has(contentType) ||
      (encoding && encoding !== 'identity')
    ) {
      throw new Error('Feed unavailable');
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let xml = '';
    let size = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      size += chunk.byteLength;
      if (size > MAX_FEED_BYTES) throw new Error('Feed exceeded size limit');
      xml += decoder.decode(chunk, { stream: true });
    }
    signal.throwIfAborted();
    return parseRss(xml + decoder.decode());
  } finally {
    response.cancel();
  }
}
