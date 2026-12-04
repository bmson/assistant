import {
  type CareAvailabilityEvidence,
  type CareCoverageReaders,
  type CareCoverageWitness,
  type CareWeekRequest,
  readWeeklyCareCoverage,
} from '@assistant/core/proactive/care-coverage';
import {
  type PhoneCalendarCache,
  phoneCalendarCoverage,
  readPhoneCalendars,
} from '@assistant/persistence';
import { type GoogleClient, readCalendarBusyIntervals } from '@assistant/tools/modules/google';

export type OwnerCareSources = Omit<CareCoverageReaders, 'readCalendar' | 'readAvailability'> & {
  readAvailability: (
    request: CareWeekRequest,
    source: string,
    kind: 'caregiver' | 'on-call',
    window: Parameters<CareCoverageReaders['readAvailability']>[3],
  ) => Promise<CareAvailabilityEvidence | null>;
  /** The owner-bound read client for the currently granted Google work source. */
  workClient?: (ownerId: string, source: string) => Promise<Pick<GoogleClient, 'api'> | null>;
};

/** Read-only agent entry point. C6 and G4 supply the owner-scoped consumer ports. */
export function readOwnerWeeklyCareCoverage(
  request: CareWeekRequest,
  sources: OwnerCareSources,
  phoneCalendars?: PhoneCalendarCache,
  onAssessment?: (witness: CareCoverageWitness) => void,
) {
  return readWeeklyCareCoverage(
    request,
    {
      ...sources,
      async readAvailability(input, source, kind, window) {
        if (kind !== 'work') return sources.readAvailability(input, source, kind, window);
        const calendarId = source.startsWith('google:') ? source.slice('google:'.length) : '';
        const client = calendarId && (await sources.workClient?.(input.ownerId, source));
        if (!client) return null;
        const intervals = await readCalendarBusyIntervals(client, calendarId, {
          timeMin: window.start,
          timeMax: window.end,
        });
        return (
          intervals && {
            kind,
            intervals,
            window,
            observedAt: input.now,
            expiresAt: new Date(input.now.getTime() + 60_000),
            complete: true,
          }
        );
      },
      async readCalendar(input, authorized) {
        // A legacy cached snapshot does not establish current phone sharing consent.
        const sharing = phoneCalendars?.phoneCalendarSharing;
        const snapshot =
          authorized.size && phoneCalendars && sharing?.readSnapshot
            ? await readPhoneCalendars(phoneCalendars, input.ownerId, input.now)
            : null;
        return {
          async stillCurrent() {
            if (!snapshot?.capturedAt || !sharing) return true;
            const state = await sharing.get(input.ownerId);
            return Boolean(
              state?.enabled &&
                state.generation === snapshot.selectionRevision &&
                state.receivedAt === snapshot.syncedAt &&
                state.capturedAt === snapshot.capturedAt,
            );
          },
          events(source, day) {
            const kind = authorized.get(source);
            const calendar = snapshot?.calendars.find(({ id }) => source === `iphone:${id}`);
            if (!kind || !snapshot?.capturedAt || !calendar) return null;
            const coverage = phoneCalendarCoverage(snapshot, day.start, day.end, input.now, [
              source,
            ]);
            if (!coverage.complete || coverage.sources?.[0]?.calendarId !== calendar.id)
              return null;
            return snapshot.events
              .filter((event) => event.calendarId === calendar.id)
              .map((event) => ({
                interval: {
                  start: event.start,
                  end: event.end,
                  calendarTimeZone:
                    event.calendarTimeZone ?? calendar.timeZone ?? snapshot.timeZone,
                },
                // An all-day camp marker alone does not establish staffed hours.
                status:
                  kind === 'camp' && event.allDay && event.status !== 'cancelled'
                    ? undefined
                    : event.status,
                ...(kind === 'holiday' && event.allDay ? { holiday: event.summary } : {}),
              }));
          },
        };
      },
    },
    onAssessment,
  );
}
