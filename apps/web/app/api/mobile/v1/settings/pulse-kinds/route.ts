import { parsePulseKindChanges } from '@assistant/application/settings';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { mobilePulseKindSettings } from '@/lib/server';
import {
  authenticateMobileBearer,
  mobileJson,
  mobileUnauthorized,
  resolveMobileOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const principal = await authenticateMobileBearer(request);
  if (!principal) return mobileUnauthorized();
  const owner = await resolveMobileOwner(principal);
  if (!owner.ok) return mobileJson({ error: 'Owner unavailable' }, { status: 503 });
  try {
    return mobileJson(await mobilePulseKindSettings(owner.ownerId));
  } catch {
    return mobileJson({ error: 'Pulse moment kinds unavailable' }, { status: 503 });
  }
}

export async function PATCH(request: Request): Promise<Response> {
  const principal = await authenticateMobileBearer(request);
  if (!principal) return mobileUnauthorized();
  const body = await readMobileMutationBody(request, ['changes']);
  if (!body.ok) return body.response;
  const changes = parsePulseKindChanges(body.value.changes);
  if (!changes)
    return mobileJson(
      { error: 'Choose at least one supported Pulse moment kind.' },
      { status: 400 },
    );
  const owner = await resolveMobileOwner(principal);
  if (!owner.ok) return mobileJson({ error: 'Owner unavailable' }, { status: 503 });
  try {
    return mobileJson(await mobilePulseKindSettings(owner.ownerId, changes));
  } catch {
    return mobileJson({ error: 'Pulse kind save could not be confirmed' }, { status: 503 });
  }
}
