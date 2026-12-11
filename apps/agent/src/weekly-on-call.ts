import {
  createGoogleOnCallReader,
  type GoogleOnCallReader,
} from '@assistant/application/google-household-calendar';
import { googleOnCallRotaReady } from '@assistant/config/google-calendar';
import {
  type CareCoverageDay,
  primaryDutyCareImpact,
} from '@assistant/core/proactive/care-coverage';
import {
  personalCalendarAccountResolver,
  readGoogleOnCallRota,
} from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';

export type OnCallReceipt = Extract<Awaited<ReturnType<GoogleOnCallReader>>, { state: 'ready' }>;

export function weeklyOnCallReader({
  config,
  persistence,
}: AgentDeps): GoogleOnCallReader | undefined {
  if (!googleOnCallRotaReady(config) || !persistence?.googleCalendarConnection) return undefined;
  const personal = personalCalendarAccountResolver(config, persistence);
  if (!personal) return undefined;
  return createGoogleOnCallReader(
    persistence.googleCalendarConnection,
    (ownerId, connectionId, assertCurrent) => ({
      async readOnCall(calendarId, email, window, now) {
        const account = await personal(ownerId);
        if (account?.connectionId !== connectionId || account.email !== email)
          return { state: 'unknown' };
        return readGoogleOnCallRota(account.client, {
          calendarId,
          accountEmail: email,
          ...window,
          now,
          assertCurrent,
        });
      },
    }),
    true,
  );
}

export function weeklyOnCallFindings(
  receipt: OnCallReceipt,
  days: readonly CareCoverageDay[],
  now: Date,
) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: receipt.timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const range = (start: string, end: string) =>
    `${formatter.format(new Date(start))} – ${formatter.format(new Date(end))}`;
  return receipt.shifts.flatMap((shift) => {
    const start = Math.max(Date.parse(receipt.window.timeMin), Date.parse(shift.start));
    const end = Math.min(Date.parse(receipt.window.timeMax), Date.parse(shift.end));
    if (start >= end || end <= +now) return [];
    const interval = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    const impacts =
      shift.duty === 'secondary'
        ? []
        : days.flatMap((day) =>
            primaryDutyCareImpact(day, interval).map(({ start, end }) => {
              const label = day.childLabel ? `${day.childLabel} · ` : '';
              const times = range(start, end);
              return day.confirmedOwnerCare?.primaryDutyBlocksCare &&
                !day.extendedCare?.caregiverUnverified
                ? `${label}Care coverage needed ${times}. You marked primary duty as blocking your care.`
                : `${label}Care coverage needs confirmation ${times}.`;
            }),
          );
    return [
      {
        identity: ['on-call', shift.occurrenceId, shift.duty, shift.start, shift.end],
        title: shift.duty === 'primary' ? 'Primary on-call duty' : 'Secondary on-call duty',
        detail: [`${range(interval.start, interval.end)}.`, ...impacts].join(' '),
      },
    ];
  });
}
