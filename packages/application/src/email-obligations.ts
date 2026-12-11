import type {
  EmailObligationDecision,
  EmailObligationRecord,
  EmailSyncRepository,
  PulseMailNotificationDecision,
  PulseMailResolutionTarget,
} from '@assistant/persistence';

export type EmailObligationView = EmailObligationRecord;

export function listOwnerEmailObligations(
  repository: EmailSyncRepository,
  now = new Date(),
): Promise<EmailObligationView[]> {
  return repository.listEmailObligations(now);
}

export function decideOwnerEmailObligation(
  repository: Pick<EmailSyncRepository, 'decideEmailObligation'>,
  input: {
    agentId?: string;
    channelMessageId: string;
    expectedVersion: number;
    decision: EmailObligationDecision;
    now?: Date;
    snoozedUntil?: Date;
  },
): Promise<boolean> {
  if (
    input.decision === 'snooze' &&
    (!input.snoozedUntil || input.snoozedUntil <= (input.now ?? new Date()))
  ) {
    throw new Error('A snooze must end in the future');
  }
  return repository.decideEmailObligation({ ...input, now: input.now ?? new Date() });
}

export function resolveOwnerPulseMailObligation(
  repository: EmailSyncRepository,
  input: PulseMailResolutionTarget,
  now = new Date(),
  decision: PulseMailNotificationDecision = 'resolve',
) {
  return decision === 'resolve'
    ? repository.resolvePulseMailObligation(input, now)
    : repository.resolvePulseMailObligation(input, now, decision);
}
