import { expect, it, vi } from 'vitest';
import { readNewsFeed } from './news-feed.js';
import type { PublicWebFetch } from './public-web.js';

const endpoint = 'https://harbor-vale.invalid/feed.xml';

function fixture(body: string, status = 200) {
  const cancel = vi.fn();
  const fetchPublic = vi.fn<PublicWebFetch>(async () => ({
    status,
    headers: {
      contentType: 'application/rss+xml',
      contentEncoding: '',
      location: 'https://different.invalid/feed.xml',
    },
    body: (async function* () {
      yield Buffer.from(body);
    })(),
    cancel,
  }));
  return { fetchPublic, cancel };
}

it('reads bounded RSS as text and leaves unsafe links inert', async () => {
  const { fetchPublic, cancel } = fixture(
    '<rss><channel><item><title>Harbor &amp; Robotics</title><link>javascript:alert(1)</link></item></channel></rss>',
  );
  expect(await readNewsFeed(endpoint, fetchPublic)).toEqual([
    { title: 'Harbor & Robotics', url: null },
  ]);
  expect(fetchPublic.mock.calls).toEqual([
    [endpoint, expect.any(AbortSignal), { accept: 'application/rss+xml,application/xml,text/xml' }],
  ]);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([
  ['redirect', '<rss><channel/></rss>', 302],
  ['invalid XML', '<rss><channel><item>', 200],
  ['document type', '<!DOCTYPE rss><rss><channel/></rss>', 200],
  ['oversized body', 'x'.repeat(256 * 1024 + 1), 200],
  ['wrong format', '<html><body>Fixture</body></html>', 200],
])('rejects %s without a second request', async (_name, body, status) => {
  const { fetchPublic, cancel } = fixture(body, status);
  await expect(readNewsFeed(endpoint, fetchPublic)).rejects.toThrow();
  expect(fetchPublic).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it('distinguishes a valid empty feed from an unavailable source', async () => {
  const { fetchPublic } = fixture('<rss><channel/></rss>');
  await expect(readNewsFeed(endpoint, fetchPublic)).resolves.toEqual([]);
  await expect(
    readNewsFeed(endpoint, async () => {
      throw new DOMException('Timeout', 'TimeoutError');
    }),
  ).rejects.toThrow('Timeout');
});
