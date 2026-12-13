import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import {
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  type CalendarDigestOccurrence,
  type CalendarDigestRead,
  sameCalendarDigestAuthority,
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
  return async (ownerId: string, now: Date): Promise<CalendarDigestRead | void> => {
    const baseline = await read(ownerId);
    if (!baseline?.authority.calendarIds.length) return;
    const account = await resolve?.(ownerId);
    if (!account || account.connectionId !== baseline.authority.sourceId) return;
    const signal = AbortSignal.timeout(45_000);
    const timeMax = new Date(now.getTime() + CALENDAR_DIGEST_LOOKAHEAD_MS);
    const occurrences: CalendarDigestOccurrence[] = [];
    const revokedCalendarIds: string[] = [];
    const revisionKey = (row: CalendarDigestOccurrence) =>
      JSON.stringify([row.sourceId, row.calendarId, row.occurrenceId, row.revision, row.updatedAt]);
    const verified = new Set<string>();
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
      if (result.authorized && result.complete) {
        for (const occurrence of result.positiveObservations) verified.add(revisionKey(occurrence));
      }
    }
    await account.assertCalendarSettingsCurrent?.();
    const observedAt = Date.now();
    const committed = await commit(ownerId, {
      authority: baseline.authority,
      erasureFence: baseline.erasureFence,
      observedAt,
      occurrences,
      revokedCalendarIds,
    });
    if (incomplete)
      console.info('pulse: calendar digest partial coverage', { sources: incomplete });
    const current = committed ? await read(ownerId) : null;
    if (!current?.state.changes.length) return;
    await persistence.notifications.getOrCreate(ownerId);
    if (
      current.observedAt !== observedAt ||
      current.erasureFence !== baseline.erasureFence ||
      !sameCalendarDigestAuthority(current.authority, baseline.authority)
    )
      return;
    return {
      ...current,
      state: {
        baseline: [],
        changes: current.state.changes.filter(({ occurrence }) =>
          verified.has(revisionKey(occurrence)),
        ),
      },
    };
  };
}
