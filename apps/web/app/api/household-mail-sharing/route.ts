import { respondToHouseholdSchoolAddon } from '@assistant/application/household-school-gmail-addon';
import { authMode, isAuthed } from '@/auth';
import { householdMailRuntime, householdSchoolAddonConfig } from '@/lib/household-mail-runtime';
import { householdMailSharingHandlers, mailSharingPath } from '@/lib/household-mail-sharing-http';

export const dynamic = 'force-dynamic';

async function respond(method: 'get' | 'post', request: Request) {
  const service =
    authMode === 'passkey' || authMode === 'google' ? await householdMailRuntime() : null;
  if (!service)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const schoolAddon = householdSchoolAddonConfig();
  if (
    method === 'post' &&
    request.headers.get('content-type')?.split(';')[0] === 'application/json'
  ) {
    if (!schoolAddon)
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return respondToHouseholdSchoolAddon(
      request,
      service,
      new URL(mailSharingPath, service.origin).href,
      schoolAddon,
    );
  }
  return householdMailSharingHandlers(service, async () => !!(await isAuthed()), !!schoolAddon)[
    method
  ](request);
}
export const GET = (request: Request) => respond('get', request);
export const POST = (request: Request) => respond('post', request);
