import { loadConfig } from '@assistant/config';
import { z } from 'zod';
import { isAuthed } from '@/auth';
import { readBoundedJson } from '@/lib/bounded-json';
import { getReconnectEncounterEvent, getRelationshipCadence } from '@/lib/server';

const sourceTime = z.iso.datetime({ offset: true });
const hint = {
  calendarId: z.string().min(1).max(1024),
  eventId: z.string().min(1).max(1024),
  start: sourceTime,
  originalStartTime: sourceTime.optional(),
};
const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const input = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('review'), ...hint }),
  z.strictObject({ action: z.literal('confirm'), ...hint, personId: z.uuid(), review: revision }),
  z.strictObject({ action: z.literal('withdraw'), personId: z.uuid(), revision }),
]);
const reply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: Request) {
  const config = loadConfig();
  if (!config.AUTH_URL || request.headers.get('origin') !== new URL(config.AUTH_URL).origin)
    return reply({ error: 'Open Chat or People to manage the encounter.' }, 403);
  if (!(await isAuthed())) return reply({ error: 'Sign in again to manage the encounter.' }, 401);
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return reply({ error: 'Encounter confirmation is temporarily unavailable.' }, 503);
  const body = await readBoundedJson(request, 5_000, 5_000);
  if (!body.ok) return reply({ error: 'This request could not be read.' }, body.status);
  const parsed = input.safeParse(body.value);
  if (!parsed.success) return reply({ error: 'Review the exact event and saved person.' }, 400);

  const command = parsed.data;
  try {
    const repository = await getRelationshipCadence();
    if (command.action === 'withdraw') {
      return (await repository.withdrawEncounter(command.personId, command.revision, new Date()))
        ? reply({ saved: true })
        : reply({ error: 'The confirmation changed. Reopen People.' }, 409);
    }
    const event = await getReconnectEncounterEvent(command.calendarId, command.eventId);
    if (
      !event ||
      Date.parse(command.start) !== Date.parse(event.start) ||
      (command.originalStartTime || event.originalStartTime
        ? Date.parse(command.originalStartTime ?? '') !== Date.parse(event.originalStartTime ?? '')
        : Boolean(event.recurringEventId))
    )
      return reply({ error: 'Open a current calendar result to review this occurrence.' }, 409);
    const now = new Date();
    if (command.action === 'review') {
      const options = await repository.previewEncounter(event, now);
      return reply({ options });
    }
    return (await repository.confirmEncounter(event, command.personId, command.review, now))
      ? reply({ saved: true })
      : reply({ error: 'The event or person changed. Review it again.' }, 409);
  } catch {
    return reply({ error: 'The result could not be confirmed. Reopen People to check.' }, 503);
  }
}
