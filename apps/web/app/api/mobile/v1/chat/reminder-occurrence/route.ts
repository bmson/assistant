import { reminderOccurrences } from '@assistant/application/reminder-occurrences';
import { loadConfig } from '@assistant/config';
import { firestoreReminderOccurrenceActions } from '@assistant/firestore';
import { reminderOccurrenceChoice, reminderOccurrenceOperation } from '@assistant/persistence';
import { z } from 'zod';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getFirestoreInstallationStore } from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

const targetIdentity = z.object({
  conversationId: z.uuid(),
  messageId: z.uuid(),
  cardId: z
    .string()
    .refine((value) => {
      const prefix = 'reminder-fired:';
      return value.startsWith(prefix) && z.uuid().safeParse(value.slice(prefix.length)).success;
    })
    .optional(),
});

async function handle(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const params = new URL(request.url).searchParams;
  const identity = targetIdentity.safeParse({
    conversationId: params.get('conversationId'),
    messageId: params.get('messageId'),
    cardId: params.get('cardId') ?? undefined,
  });
  if (!identity.success)
    return mobileJson({ error: 'Invalid reminder occurrence' }, { status: 400 });
  const owner = await resolveAuthenticatedInstallationOwner();
  if (!owner.ok) return mobileJson({ error: 'Reminder occurrence unavailable' }, { status: 503 });
  const target = { ...identity.data, agentId: owner.ownerId };
  const service = reminderOccurrences(
    firestoreReminderOccurrenceActions(getFirestoreInstallationStore()),
    owner.ownerId,
  );
  // Chat supplies the selected card. Notification actions keep their original
  // operation-ID contract and receive the same saved receipt on replay.
  if (target.cardId) {
    const config = loadConfig();
    const writesPaused = config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED;
    let confirmed = false;
    if (request.method === 'POST') {
      const body = await readMobileMutationBody(request, ['decision']);
      if (!body.ok) return body.response;
      const decision = reminderOccurrenceChoice.shape.decision.safeParse(body.value.decision);
      if (!decision.success)
        return mobileJson({ error: 'Invalid reminder decision' }, { status: 400 });
      if (!writesPaused)
        confirmed = Boolean(
          await service.decide(target, {
            decision: decision.data,
            operationId: reminderOccurrenceOperation(target, decision.data),
          }),
        );
    }
    const state = await service.state(target);
    return state
      ? mobileJson({ state, writesPaused, confirmed })
      : mobileJson({ error: 'Reminder occurrence unavailable' }, { status: 404 });
  }
  if (request.method === 'POST') {
    const body = await readMobileMutationBody(request, ['decision', 'operationId']);
    if (!body.ok) return body.response;
    const choice = reminderOccurrenceChoice.safeParse(body.value);
    if (!choice.success) return mobileJson({ error: 'Invalid reminder decision' }, { status: 400 });
    const receipt = await service.decide(target, choice.data);
    return receipt
      ? mobileJson(receipt)
      : mobileJson({ error: 'Reminder occurrence unavailable' }, { status: 404 });
  }
  const operationId = reminderOccurrenceChoice.shape.operationId.safeParse(
    params.get('operationId'),
  );
  if (!operationId.success)
    return mobileJson({ error: 'Invalid reminder operation' }, { status: 400 });
  const receipt = await service.read(target, operationId.data);
  return receipt
    ? mobileJson(receipt)
    : mobileJson({ error: 'Reminder receipt unavailable' }, { status: 404 });
}

export const GET = handle;
export const POST = handle;
