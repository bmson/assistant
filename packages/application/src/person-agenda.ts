import { selectUpcomingOccasions } from '@assistant/core/memory/occasions';
import { resolveTimeWindow } from '@assistant/core/workflow/read-intent';
import type { ProfileOccasion } from '@assistant/persistence';

function localDay(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', {
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value));
}

export function personAgendaWindow(anchor: Date, timeZone: string) {
  const window = resolveTimeWindow('next two weeks', 'calendar', false, { now: anchor, timeZone });
  if (!window) throw new Error('Person agenda window unavailable');
  const { timeMin, timeMax } = window;
  return {
    timeMin,
    timeMax,
    timeZone,
    startDay: localDay(timeMin, timeZone),
    endDay: localDay(new Date(Date.parse(timeMax) - 1).toISOString(), timeZone),
  };
}

export function personAgendaOccasions(
  rows: ProfileOccasion[],
  ownerId: string,
  personId: string,
  startDay: string,
  endDay: string,
) {
  const eligible = rows.filter(
    (row) =>
      row.agentId === ownerId &&
      row.contactId === personId &&
      !row.quarantined &&
      (row.ownerConfirmed || row.originTrust === 'owner') &&
      !(row.kind === 'birthday' && row.deceased),
  );
  return selectUpcomingOccasions(
    eligible.map((row) => ({ ...row, contactName: '' })),
    { now: new Date(`${startDay}T00:00:00Z`), withinDays: 13 },
  )
    .filter(({ nextDate }) => nextDate >= startDay && nextDate <= endDay)
    .map(({ id, kind, label, nextDate }) => ({ id, kind, label, day: nextDate }));
}
