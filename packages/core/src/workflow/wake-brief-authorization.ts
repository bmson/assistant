import { z } from 'zod';

/** A scoped, revocable authority. No production device adapter is wired. */
export type WakeBriefAuthorization = (agentId: string, consentRevision: string) => Promise<boolean>;

export const deviceWakeRevision = z.string().uuid();

const deviceWakeBrief = z.object({
  consentRevision: deviceWakeRevision,
  ordinaryDueAt: z.iso.datetime(),
});

/** Before the ordinary due time, a withdrawn or unreadable grant defers this same task. */
export async function wakeBriefDeferral(
  trigger: unknown,
  agentId: string,
  now: Date,
  authorize?: WakeBriefAuthorization,
): Promise<Date | undefined> {
  const event = trigger as { source?: unknown; payload?: { deviceWakeBrief?: unknown } } | null;
  if (event?.source !== 'schedule') return;
  const wake = deviceWakeBrief.safeParse(event.payload?.deviceWakeBrief);
  if (!wake.success) return;
  const dueAt = new Date(wake.data.ordinaryDueAt);
  if (now >= dueAt) return;
  if (!(await authorize?.(agentId, wake.data.consentRevision).catch(() => false))) return dueAt;
}
