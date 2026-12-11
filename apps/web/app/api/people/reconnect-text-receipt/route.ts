import { loadConfig } from '@assistant/config';
import { z } from 'zod';
import { isAuthed } from '@/auth';
import { readBoundedJson } from '@/lib/bounded-json';
import { getRelationshipCadence } from '@/lib/server';

const input = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.enum(['confirm', 'refuse', 'undo-refusal']),
    personId: z.uuid(),
    receiptId: z.string().min(1).max(128),
    token: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  z.strictObject({
    action: z.literal('report'),
    personId: z.uuid(),
    revision: z.number().int().nonnegative(),
    binding: z.string().regex(/^[a-f0-9]{64}$/u),
    localTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u),
    timeZone: z.string().min(1).max(100),
  }),
  z.strictObject({
    action: z.literal('withdraw'),
    personId: z.uuid(),
    revision: z.number().int().nonnegative(),
  }),
]);
const reply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: Request) {
  const config = loadConfig();
  if (!config.AUTH_URL || request.headers.get('origin') !== new URL(config.AUTH_URL).origin)
    return reply({ error: 'Open People to review this text receipt.' }, 403);
  if (!(await isAuthed()))
    return reply({ error: 'Sign in again to review this text receipt.' }, 401);
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return reply({ error: 'Text receipt changes are temporarily unavailable.' }, 503);
  const body = await readBoundedJson(request, 2048, 5000);
  if (!body.ok) return reply({ error: 'This request could not be read.' }, body.status);
  const parsed = input.safeParse(body.value);
  if (!parsed.success) return reply({ error: 'Review the selected receipt again.' }, 400);
  try {
    const { personId, ...command } = parsed.data;
    const repository = await getRelationshipCadence();
    const now = new Date();
    const revision = await repository.decideTextReceipt(personId, command, now);
    if (revision === null)
      return reply(
        { error: 'The receipt or saved number changed. Reopen People and review again.' },
        409,
      );
    const settings = await repository.getPersonSettings(personId, now);
    if (settings?.textReceipt?.revision !== revision)
      return reply({ error: 'The receipt changed after saving. Reopen People to check.' }, 409);
    return reply({ saved: true, view: settings.textReceipt });
  } catch {
    return reply({ error: 'The result could not be confirmed. Reopen People to check.' }, 503);
  }
}
