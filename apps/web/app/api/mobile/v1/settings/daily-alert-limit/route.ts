import { parseDailyAlertCap } from '@assistant/application/settings';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { mobileDailyAlertLimit } from '@/lib/server';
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
    return mobileJson(await mobileDailyAlertLimit(owner.ownerId));
  } catch {
    return mobileJson({ error: 'Daily alert limit unavailable' }, { status: 503 });
  }
}

export async function PATCH(request: Request): Promise<Response> {
  const principal = await authenticateMobileBearer(request);
  if (!principal) return mobileUnauthorized();
  const body = await readMobileMutationBody(request, ['ambientDailyCap']);
  if (!body.ok) return body.response;
  const cap = parseDailyAlertCap(body.value.ambientDailyCap);
  if (cap === undefined)
    return mobileJson(
      { error: 'Choose a whole number from 1 to 100 or remove the limit.' },
      { status: 400 },
    );
  const owner = await resolveMobileOwner(principal);
  if (!owner.ok) return mobileJson({ error: 'Owner unavailable' }, { status: 503 });
  try {
    return mobileJson(await mobileDailyAlertLimit(owner.ownerId, cap));
  } catch {
    return mobileJson({ error: 'Daily alert limit save could not be confirmed' }, { status: 503 });
  }
}
