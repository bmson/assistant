import { loadConfig } from '@assistant/config';
import { weeklyReconnectCommand } from '@assistant/persistence';
import { isAuthed } from '@/auth';
import { readBoundedJson } from '@/lib/bounded-json';
import { getRelationshipCadence } from '@/lib/server';

const json = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: Request) {
  const config = loadConfig();
  if (!config.AUTH_URL || request.headers.get('origin') !== new URL(config.AUTH_URL).origin)
    return json({ error: 'Open People to update weekly reconnect suggestions.' }, 403);
  if (!(await isAuthed())) return json({ error: 'Sign in again to update suggestions.' }, 401);
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return json({ error: 'Weekly reconnect settings are temporarily unavailable.' }, 503);

  const body = await readBoundedJson(request, 2_048, 5_000);
  if (!body.ok) return json({ error: 'This request could not be read.' }, body.status);
  const parsed = weeklyReconnectCommand.safeParse(body.value);
  if (!parsed.success) return json({ error: 'Refresh People to see the current suggestion.' }, 400);

  try {
    const repository = await getRelationshipCadence();
    const { ok, view } = await repository.updateWeekly(parsed.data, new Date());
    return ok
      ? json({ view }, 200)
      : json({ view, error: 'The suggestion or setting changed. Check the current state.' }, 409);
  } catch {
    return json(
      { error: 'The update could not be confirmed. Refresh People to check its state.' },
      503,
    );
  }
}
