import { authMode, isAuthed } from '@/auth';
import { createHouseholdCalendarSharingHandlers } from '@/lib/household-calendar-sharing-http';
import { householdCalendarConsentRuntime } from '@/lib/server';

export const dynamic = 'force-dynamic';

async function handlers() {
  const service = await householdCalendarConsentRuntime();
  return service
    ? createHouseholdCalendarSharingHandlers(
        service,
        async () => authMode !== 'dev-bypass' && !!(await isAuthed()),
      )
    : null;
}

export async function GET(request: Request) {
  return (
    (await handlers())?.get(request) ??
    new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
  );
}

export async function POST(request: Request) {
  return (await handlers())?.post(request) ?? new Response(null, { status: 404 });
}
