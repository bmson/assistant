import { loadConfig } from '@assistant/config';
import { relationshipCadencePreference } from '@assistant/persistence';
import { z } from 'zod';
import { isAuthed } from '@/auth';
import { readBoundedJson } from '@/lib/bounded-json';
import { getRelationshipCadence } from '@/lib/server';

const requestSchema = z
  .object({
    personId: z.uuid(),
    choice: relationshipCadencePreference.nullable(),
    expected: relationshipCadencePreference.nullable(),
  })
  .strict();

const json = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: Request) {
  const config = loadConfig();
  if (!config.AUTH_URL || request.headers.get('origin') !== new URL(config.AUTH_URL).origin)
    return json({ error: 'Open People to change reconnect cadence.' }, 403);
  if (!(await isAuthed()))
    return json({ error: 'Sign in again to change reconnect cadence.' }, 401);
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return json({ error: 'Reconnect settings are temporarily unavailable.' }, 503);
  const body = await readBoundedJson(request, 2_048, 5_000);
  if (!body.ok) return json({ error: 'This request could not be read.' }, body.status);
  const parsed = requestSchema.safeParse(body.value);
  if (!parsed.success)
    return json({ error: 'Check the selected tier, interval, and email address.' }, 400);

  try {
    const { personId, choice, expected } = parsed.data;
    const repository = await getRelationshipCadence();
    if (!(await repository.savePreference(personId, choice, expected)))
      return json(
        { error: 'The person or email source changed. Refresh People and check the address.' },
        409,
      );
    return json({ saved: true }, 200);
  } catch {
    return json(
      { error: 'The save could not be confirmed. Refresh People to check the setting.' },
      503,
    );
  }
}
