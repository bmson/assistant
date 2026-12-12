import { loadConfig } from '@assistant/config';
import { isAuthed } from '@/auth';
import { readBoundedFormData } from '@/lib/bounded-json';
import { changeWeeklyRenewalAudit } from '@/lib/weekly-renewal-audit';

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') return failure(404, 'Renewal audit unavailable.');
  if (config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED)
    return failure(503, 'Renewal audit changes are paused.');
  const destination = URL.parse(config.AUTH_URL);
  if (!destination || request.headers.get('origin') !== destination.origin)
    return failure(403, 'Open Weekly Improvements to change renewal audit access.');
  if (!(await isAuthed())) return failure(401, 'Sign in to change renewal audit access.');
  const form = await readBoundedFormData(request, 2_048, 5_000);
  if (!form.ok) return failure(form.status, 'The renewal audit request could not be read.');
  if (!(await changeWeeklyRenewalAudit(form.value)))
    return failure(409, 'Renewal audit access changed. Reload Weekly Improvements and try again.');
  return new Response(null, {
    status: 303,
    headers: {
      'Cache-Control': 'no-store',
      Location: new URL('/improvements/weekly', destination).href,
    },
  });
}
