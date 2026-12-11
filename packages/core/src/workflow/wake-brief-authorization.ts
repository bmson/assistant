import { z } from 'zod';

export type EarlyBriefingAuthority = { revision: string; scope: string };
export type WakeBriefAuthorization = (
  ownerId: string,
  occurrenceId: string,
) => Promise<EarlyBriefingAuthority | null>;

const earlyOccurrence = z.object({
  source: z.literal('schedule'),
  externalEventId: z.string(),
  payload: z.object({
    schedule: z.literal('daily-briefing'),
    job: z.literal('briefing.compose'),
    occurrenceId: z.string(),
    ordinaryDueAt: z.iso.datetime().optional(),
    foregroundRequested: z.literal(true).optional(),
    deviceWakeBrief: z.object({ ordinaryDueAt: z.iso.datetime() }).optional(),
  }),
});

export async function readEarlyBriefingAuthority(
  trigger: unknown,
  ownerId: string,
  now: Date,
  authorize?: WakeBriefAuthorization,
) {
  const event = earlyOccurrence.safeParse(trigger);
  if (!event.success) return;
  const { payload, externalEventId } = event.data;
  if (payload.foregroundRequested || payload.occurrenceId !== externalEventId) return;
  const ordinaryDueAt = payload.ordinaryDueAt ?? payload.deviceWakeBrief?.ordinaryDueAt;
  if (!ordinaryDueAt) return;
  const dueAt = new Date(ordinaryDueAt);
  if (now >= dueAt) return;

  // Earlier synthetic drafts did not store a private claim. Let their ordinary
  // occurrence run at its original time if any remains in a local workspace.
  const authority = payload.deviceWakeBrief
    ? null
    : await authorize?.(ownerId, externalEventId).catch(() => null);
  return { dueAt, occurrenceId: externalEventId, authority };
}
