import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import {
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  type CalendarDigestOccurrence,
} from '@assistant/persistence';
import {
  personalCalendarAccountResolver,
  readCalendarDigestSource,
} from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';

/** Reads only sources explicitly selected on the owner's own account. The
 * separate household grants and all availability-only choices stay separate. */
export function calendarDigestObserver(deps: AgentDeps) {
  const persistence = deps.persistence;
  const repository = persistence?.googleCalendarConnection;
  if (
    !calendarChangeDigestEnabled(deps.config) ||
    !persistence ||
    !repository?.readCalendarDigest ||
    !repository.commitCalendarDigest
  )
    return undefined;
  const read = repository.readCalendarDigest;
  const commit = repository.commitCalendarDigest;
  const resolve = personalCalendarAccountResolver(deps.config, persistence);
  return async (ownerId: string, now: Date) => {
    const baseline = await read(ownerId);
    if (!baseline?.authority.calendarIds.length) return;
    const account = await resolve?.(ownerId);
    if (!account || account.connectionId !== baseline.authority.sourceId) return;
    const signal = AbortSignal.timeout(45_000);
    const timeMax = new Date(now.getTime() + CALENDAR_DIGEST_LOOKAHEAD_MS);
    const occurrences: CalendarDigestOccurrence[] = [];
    const revokedCalendarIds: string[] = [];
    let incomplete = 0;
    // A failing calendar does not prevent a verified change on another source.
    const scans = await Promise.allSettled(
      baseline.authority.calendarIds.map(async (calendarId) => ({
        calendarId,
        result: await readCalendarDigestSource(account.client, {
          sourceId: baseline.authority.sourceId,
          calendarId,
          ownerEmail: account.email,
          timeMin: now,
          timeMax,
          previous: baseline.state.baseline,
          signal,
        }),
      })),
    );
    for (const scan of scans) {
      if (scan.status === 'rejected') {
        incomplete++;
        continue;
      }
      const { calendarId, result } = scan.value;
      if (!result.authorized) revokedCalendarIds.push(calendarId);
      if (!result.complete) incomplete++;
      for (const occurrence of result.observations) occurrences.push(occurrence);
    }
    await account.assertCalendarSettingsCurrent?.();
    const committed = await commit(ownerId, {
      authority: baseline.authority,
      erasureFence: baseline.erasureFence,
      observedAt: Date.now(),
      occurrences,
      revokedCalendarIds,
    });
    if (incomplete)
      console.info('pulse: calendar digest partial coverage', { sources: incomplete });
    if (committed && (await read(ownerId))?.state.changes.length)
      await persistence.notifications.getOrCreate(ownerId);
  };
}
