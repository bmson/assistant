import { authMode, isAuthed } from '@/auth';
import { householdMailRuntime } from '@/lib/household-mail-runtime';
import { householdMailSharingHandlers } from '@/lib/household-mail-sharing-http';

export const dynamic = 'force-dynamic';

async function respond(method: 'get' | 'post', request: Request) {
  const service =
    authMode === 'passkey' || authMode === 'google' ? await householdMailRuntime() : null;
  if (!service)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return householdMailSharingHandlers(service, async () => !!(await isAuthed()))[method](request);
}
export const GET = (request: Request) => respond('get', request);
export const POST = (request: Request) => respond('post', request);
