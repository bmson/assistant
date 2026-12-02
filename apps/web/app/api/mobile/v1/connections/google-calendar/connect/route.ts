import { getGoogleCalendarConnectionService } from '@/lib/google-calendar-connection-runtime';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { authenticateMobileOwner, mobileJson, mobileUnauthorized } from '@/mobile-auth';
export const dynamic = 'force-dynamic';
export async function POST(request: Request): Promise<Response> {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  // Older iPhone clients issue the read connect without a body or media type.
  // A declared JSON body must parse, and an upgrade must explicitly name its capability.
  const body = await readMobileMutationBody(request, ['capability'], {
    allowEmptyObject: !request.headers.has('content-type'),
  });
  if (!body.ok) return body.response;
  if (body.value.capability !== undefined && body.value.capability !== 'calendarWrite')
    return mobileJson({ error: 'Unsupported Calendar capability' }, { status: 400 });
  try {
    const service = getGoogleCalendarConnectionService();
    return mobileJson(
      await (body.value.capability === 'calendarWrite'
        ? service.connect(owner.ownerId, 'calendarWrite')
        : service.connect(owner.ownerId)),
    );
  } catch {
    return mobileJson(
      { error: 'Calendar connection is not configured or is unavailable' },
      { status: 503 },
    );
  }
}
