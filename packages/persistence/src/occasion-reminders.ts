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
>;

export interface BirthdayReminder {
  key: string;
  occasionId: string;
  contactId: string;
  contactName: string;
  occurrence: string;
  due: string;
  stage: 'ship' | 'prepare' | 'wish';
}

const dayMs = 86_400_000;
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
  const preparations = reminders.filter(({ stage }) => stage === 'prepare');
  if (!preparations.length) return [];
  const today = birthdayLocalDay(now, timeZone);
  return preparations.filter(({ due }) => due !== today).map(({ key }) => key);
}

export function birthdayReminders(
  rows: readonly BirthdayReminderSource[],
  contactName: string,
  now: Date,
  timeZone: string,
): BirthdayReminder[] {
  const row = confirmedBirthday(rows);
  if (!row || !contactName.trim()) return [];
  const today = birthdayLocalDay(now, timeZone);
  const year = Number(today.slice(0, 4));
  const result: BirthdayReminder[] = [];
  for (const occurrenceYear of [year, year + 1]) {
    const date = new Date(Date.UTC(occurrenceYear, row.month - 1, row.day));
    if (date.getUTCMonth() !== row.month - 1 || date.getUTCDate() !== row.day) continue;
    const occurrence = isoDate(date);
    const lead = row.shippingLeadDays ?? 0;
    const ship =
      Number.isInteger(lead) &&
      lead >= 1 &&
      lead <= 60 &&
      isoDate(new Date(+date - lead * dayMs)) === today;
    const add = (stage: BirthdayReminder['stage']) => {
      result.push({
        key: `${row.id}:${occurrence}:${stage}`,
        occasionId: row.id,
        contactId: row.contactId,
        contactName,
        occurrence,
        due: today,
        stage,
      });
    };
    if (ship) add('ship');
    if (isoDate(new Date(+date - dayMs)) === today) add('prepare');
    if (occurrence === today) add('wish');
  }
  return result;
}

export function birthdayReminderReceiptField(stage: BirthdayReminder['stage']) {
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
    row[birthdayReminderReceiptField(source.stage)] !== source.occurrence &&
    birthdayReminders(rows, contactName, now, timeZone).some(
      (current) =>
        current.key === source.key &&
        current.contactName === source.contactName &&
        current.due === source.due,
    )
  );
}
