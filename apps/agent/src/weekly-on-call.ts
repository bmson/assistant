import {
  createGoogleOnCallReader,
  type GoogleOnCallReader,
} from '@assistant/application/google-household-calendar';
import { googleOnCallRotaReady } from '@assistant/config/google-calendar';
import type { ExecutorDeps } from '@assistant/core';
import {
  assessScheduledCareWithDuty,
  type CareCoverageDay,
  type CareCoverageWitness,
  primaryDutyCareImpact,
  scheduledCareDutyWindow,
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

export function morningCareWithDuty(
  readCare: NonNullable<ExecutorDeps['weeklyCareReader']>,
  readOnCall: GoogleOnCallReader | undefined,
  clock: () => Date,
): NonNullable<ExecutorDeps['weeklyCareReader']> {
  return async (request, onAssessment) => {
    let witness: CareCoverageWitness | undefined;
    const result = await readCare(request, (value) => {
      witness = value;
    });
    if (result.status !== 'assessed') return result;
    const windows = result.days.flatMap((day) => {
      const window = scheduledCareDutyWindow(day, request.now);
      return window ? [window] : [];
    });
    let current: OnCallReceipt | null = null;
    if (readOnCall && windows.length) {
      const window = {
        timeMin: new Date(Math.min(...windows.map(({ start }) => Date.parse(start)))).toISOString(),
        timeMax: new Date(Math.max(...windows.map(({ end }) => Date.parse(end)))).toISOString(),
      };
      const rota = await readOnCall(request.ownerId, window, request.now).catch(() => null);
      if (
        rota?.state === 'ready' &&
        rota.binding.ownerId === request.ownerId &&
        rota.window.timeMin === window.timeMin &&
        rota.window.timeMax === window.timeMax &&
        (await rota.stillCurrent(clock()).catch(() => false))
      )
        current = rota;
    }
    if (witness)
      onAssessment?.({
        ...witness,
        ...(current && { onCall: { binding: current.binding, expiresAt: current.expiresAt } }),
      });
    return {
      status: 'assessed',
      days: result.days.map((day) => assessScheduledCareWithDuty(day, request.now, current)),
    };
  };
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
        : days
            .filter((day) => !day.extendedCare)
            .flatMap((day) =>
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
        hasCareImpact: impacts.length > 0,
      },
    ];
  });
}
