import { confirmedBirthday } from './family-occasion-review.js';
import type { Records } from './records.js';

export type BirthdayReminderSource = Pick<
  Records['occasions'],
  | 'id'
  | 'contactId'
  | 'kind'
  | 'month'
  | 'day'
  | 'recurrence'
  | 'quarantined'
  | 'ownerConfirmed'
  | 'deceased'
  | 'shippingLeadDays'
  | 'shipReminderOccurrence'
>;

export interface BirthdayReminder {
  key: string;
  occasionId: string;
  contactId: string;
  contactName: string;
  occurrence: string;
  due: string;
  stage: 'ship-ahead' | 'ship' | 'prepare' | 'wish';
  shipBy?: string;
}

const dayMs = 86_400_000;
const shipAheadDays = 3;
const isoDate = (date: Date) => date.toISOString().slice(0, 10);

function birthdayLocalDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function expiredBirthdayPreparations(
  reminders: readonly BirthdayReminder[],
  now: Date,
  timeZone: string,
): string[] {
  const preparations = reminders.filter(
    ({ stage }) => stage === 'prepare' || stage === 'ship-ahead',
  );
  if (!preparations.length) return [];
  const today = birthdayLocalDay(now, timeZone);
  return preparations.filter(({ due }) => due !== today).map(({ key }) => key);
}

function annualBirthdayDates(row: BirthdayReminderSource, today: string): Date[] {
  const year = Number(today.slice(0, 4));
  return [year, year + 1]
    .map((occurrenceYear) => new Date(Date.UTC(occurrenceYear, row.month - 1, row.day)))
    .filter((date) => date.getUTCMonth() === row.month - 1 && date.getUTCDate() === row.day);
}

function birthdayShippingDeadline(row: BirthdayReminderSource, occurrence: Date): string | null {
  const lead = row.shippingLeadDays;
  return typeof lead === 'number' && Number.isInteger(lead) && lead >= 1 && lead <= 60
    ? isoDate(new Date(+occurrence - lead * dayMs))
    : null;
}

export function upcomingBirthdayShipping(
  rows: readonly BirthdayReminderSource[],
  from: string,
  through: string,
): { occasionId: string; occurrence: string; due: string }[] {
  const row = confirmedBirthday(rows);
  if (!row) return [];
  return annualBirthdayDates(row, from).flatMap((date) => {
    const due = birthdayShippingDeadline(row, date);
    return due && row.shipReminderOccurrence !== isoDate(date) && from <= due && due <= through
      ? [{ occasionId: row.id, occurrence: isoDate(date), due }]
      : [];
  });
}

export function birthdayReminders(
  rows: readonly BirthdayReminderSource[],
  contactName: string,
  now: Date,
  timeZone: string,
  includeShipAhead = false,
): BirthdayReminder[] {
  const row = confirmedBirthday(rows);
  if (!row || !contactName.trim()) return [];
  const today = birthdayLocalDay(now, timeZone);
  const result: BirthdayReminder[] = [];
  for (const date of annualBirthdayDates(row, today)) {
    const occurrence = isoDate(date);
    const shipBy = birthdayShippingDeadline(row, date);
    const add = (stage: BirthdayReminder['stage'], deadline?: string) => {
      result.push({
        key: `${row.id}:${occurrence}:${stage}`,
        occasionId: row.id,
        contactId: row.contactId,
        contactName,
        occurrence,
        due: today,
        stage,
        ...(deadline ? { shipBy: deadline } : {}),
      });
    };
    if (shipBy === today) add('ship');
    if (
      includeShipAhead &&
      shipBy &&
      row.shipReminderOccurrence !== occurrence &&
      isoDate(new Date(Date.parse(`${shipBy}T00:00:00Z`) - shipAheadDays * dayMs)) === today
    )
      add('ship-ahead', shipBy);
    if (isoDate(new Date(+date - dayMs)) === today) add('prepare');
    if (occurrence === today) add('wish');
  }
  return result;
}

export function birthdayShippingAdvanceMomentKey(source: BirthdayReminder): string {
  return `gift-ship-by:advance:${source.occasionId}:${source.occurrence}`;
}

export function birthdayReminderReceiptField(
  stage: Exclude<BirthdayReminder['stage'], 'ship-ahead'>,
) {
  switch (stage) {
    case 'ship':
      return 'shipReminderOccurrence';
    case 'prepare':
      return 'preparationReminderOccurrence';
    case 'wish':
      return 'wishReminderOccurrence';
  }
}

export function birthdayReminderIsCurrent(
  source: BirthdayReminder,
  rows: readonly Records['occasions'][],
  contactName: string,
  now: Date,
  timeZone: string,
): boolean {
  const row = confirmedBirthday(rows);
  return (
    !!row &&
    (source.stage === 'ship-ahead' ||
      row[birthdayReminderReceiptField(source.stage)] !== source.occurrence) &&
    birthdayReminders(rows, contactName, now, timeZone, source.stage === 'ship-ahead').some(
      (current) =>
        current.key === source.key &&
        current.contactName === source.contactName &&
        current.due === source.due &&
        current.shipBy === source.shipBy,
    )
  );
}
