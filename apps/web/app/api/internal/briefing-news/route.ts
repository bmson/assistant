import { createHash, timingSafeEqual } from 'node:crypto';
import { readBoundedJson } from '@assistant/application/http-body';
import { loadConfig } from '@assistant/config';
import { newsBriefingRequest } from '@assistant/persistence';
import { readScheduledNews } from '@/lib/server';

const noStore = { 'cache-control': 'no-store' };

function authorized(request: Request, secret: string): boolean {
  if (secret.length < 32) return false;
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(authorization.slice(7)), digest(secret));
}

export async function POST(request: Request) {
  const config = loadConfig();
  if (
    config.NEWS_BRIEFING_SERVICE_SECRET === config.AUTH_SECRET ||
    !authorized(request, config.NEWS_BRIEFING_SERVICE_SECRET)
  ) {
    return new Response(null, { status: 403, headers: noStore });
  }
  const body = await readBoundedJson(request, 2048, 2000);
  if (!body.ok) return new Response(null, { status: body.status, headers: noStore });
  const parsed = newsBriefingRequest.safeParse(body.value);
  if (!parsed.success) return new Response(null, { status: 400, headers: noStore });
  try {
    const result = await readScheduledNews(parsed.data);
    return result
      ? Response.json(result, { headers: noStore })
      : new Response(null, { status: 204, headers: noStore });
  } catch {
    return new Response(null, { status: 503, headers: noStore });
  }
}
