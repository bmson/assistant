import {
  decideOwnerEmailObligation,
  listOwnerEmailObligations,
  resolveOwnerPulseMailObligation,
} from '@assistant/application/email-obligations';
import { pulseMailNotificationWakeAt, pulseMailResolutionTarget } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getEmailObligationRepository } from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const obligations = await listOwnerEmailObligations(getEmailObligationRepository());
  return mobileJson({ obligations });
}

export async function POST(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const mutationBody = await readMobileMutationBody(request, [
    'channelMessageId',
    'decision',
    'expectedVersion',
    'agentId',
    'conversationId',
    'messageId',
  ]);
  if (!mutationBody.ok) return mutationBody.response;
  const notificationDecision = mutationBody.value.decision;
  if (
    notificationDecision === 'resolve-notification' ||
    notificationDecision === 'snooze-notification'
  ) {
    const target = pulseMailResolutionTarget.safeParse(mutationBody.value);
    if (!target.success || 'channelMessageId' in mutationBody.value)
      return mobileJson({ error: 'Invalid mail notification target.' }, { status: 400 });
    const owner = await resolveAuthenticatedInstallationOwner();
    if (!owner.ok) return mobileJson({ error: 'Mail obligation unavailable.' }, { status: 503 });
    const repository =
      target.data.agentId === owner.ownerId ? getEmailObligationRepository(owner.ownerId) : null;
    const receipt = repository
      ? notificationDecision === 'snooze-notification'
        ? await resolveOwnerPulseMailObligation(repository, target.data, new Date(), 'snooze')
        : await resolveOwnerPulseMailObligation(repository, target.data)
      : null;
    return receipt
      ? mobileJson(receipt)
      : mobileJson({ error: 'Mail obligation unavailable.' }, { status: 409 });
  }
  if (['agentId', 'conversationId', 'messageId'].some((key) => key in mutationBody.value))
    return mobileJson({ error: 'Unexpected mail notification target.' }, { status: 400 });
  const body = mutationBody.value as {
    channelMessageId?: unknown;
    expectedVersion?: unknown;
    decision?: unknown;
  } | null;
  const channelMessageId = typeof body?.channelMessageId === 'string' ? body.channelMessageId : '';
  const expectedVersion = body?.expectedVersion;
  const decision = body?.decision;
  if (!channelMessageId || !Number.isInteger(expectedVersion) || (expectedVersion as number) < 0) {
    return mobileJson(
      { error: 'channelMessageId and expectedVersion are required' },
      { status: 400 },
    );
  }
  if (!['confirm_open', 'resolve', 'snooze', 'reopen'].includes(String(decision))) {
    return mobileJson(
      { error: 'decision must be confirm_open, resolve, snooze, or reopen' },
      { status: 400 },
    );
  }
  const now = new Date();
  const changed = await decideOwnerEmailObligation(getEmailObligationRepository(), {
    channelMessageId,
    expectedVersion: expectedVersion as number,
    decision: decision as 'confirm_open' | 'resolve' | 'snooze' | 'reopen',
    now,
    ...(decision === 'snooze' ? { snoozedUntil: pulseMailNotificationWakeAt(now) } : {}),
  });
  return changed
    ? mobileJson({ ok: true })
    : mobileJson(
        { error: 'The source changed or the decision is stale. Reload the current thread.' },
        { status: 409 },
      );
}
