import { createHash } from 'node:crypto';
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
  stage: 'order' | 'ship-ahead' | 'ship' | 'prepare' | 'wish';
  shipBy?: string;
}

export const morningCalendarBirthdayKind = 'morning-calendar-birthday';
export type CalendarBirthdaySource = { calendarId: string; eventId: string; start: string };

export function morningCalendarBirthdayKey({ calendarId, eventId, start }: CalendarBirthdaySource) {
  const identity = createHash('sha256')
    .update(JSON.stringify([calendarId, eventId, start]))
    .digest('hex');
  return `${morningCalendarBirthdayKind}:${identity}`;
}

const shippingDate = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  day: 'numeric',
  timeZone: 'UTC',
});

export function weeklyBirthdayShippingItem(
  contactName: string,
  { occasionId, occurrence, due }: Pick<BirthdayReminder, 'occasionId' | 'occurrence' | 'due'>,
) {
  const key = createHash('sha256')
    .update(JSON.stringify(['weekly-birthday-ship', occasionId, occurrence]))
    .digest('hex');
  const day = shippingDate.format(new Date(`${due}T12:00:00Z`));
  const name = contactName.replace(/\s+/gu, ' ').trim().slice(0, 120);
  return {
    key,
    title: `Ship by ${day} · ${name}’s birthday`,
    detail: 'If you’re sending a gift, aim for this date based on your saved shipping lead.',
    source: { kind: 'gift-ship-by', occasionId, occurrence, due, key },
  };
}

export const weeklyBirthdayShippingReceipt = (agentId: string, key: string) =>
  `weekly-birthday-ship:${agentId}:${key}`;

type ShippingMessage = Pick<
  Records['messages'],
  'id' | 'taskId' | 'createdAt' | 'role' | 'origin' | 'parts'
>;

// Weekly Review can recover Monday before 09:00 local. A Sunday preview
// never replaces the ship-day action, even when it is already Monday in UTC.
export async function alreadyPublishedShippingToday(
  agentId: string,
  source: BirthdayReminder,
  timeZone: string,
  readReceipt: (name: string) => Promise<Records['maintenanceCursors'] | undefined>,
  readOwnerMessage: (id: string) => Promise<ShippingMessage | undefined>,
): Promise<boolean> {
  if (source.stage !== 'ship' || new Date(source.due).getUTCDay() !== 1) return false;
  const expected = weeklyBirthdayShippingItem(source.contactName, source);
  const name = weeklyBirthdayShippingReceipt(agentId, expected.key);
  const receipt = await readReceipt(name);
  if (
    receipt?.name !== name ||
    !(receipt.updatedAt instanceof Date) ||
    !Number.isFinite(+receipt.updatedAt) ||
    birthdayLocalDay(receipt.updatedAt, timeZone) !== source.due ||
    typeof receipt.cursor !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(receipt.cursor)
  )
    return false;

  // The receipt alone cannot prove the actual deadline or what the owner saw.
  const message = await readOwnerMessage(receipt.cursor);
  if (
    message?.id !== receipt.cursor ||
    !message.taskId ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    !(message.createdAt instanceof Date) ||
    +message.createdAt !== +receipt.updatedAt ||
    !Array.isArray(message.parts)
  )
    return false;
  const cards = message.parts.filter(
    (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
  );
  const card = cards[0]?.data;
  if (
    cards.length !== 1 ||
    card?.review !== 'weekly' ||
    card.timeZone !== timeZone ||
    card.id !== `weekly-review-v1:${agentId}:${source.due}` ||
    !Array.isArray(card.sections)
  )
    return false;
  const sections = card.sections.filter(
    (section: { title?: string } | null) => section?.title === 'Birthday shipping',
  );
  const section = sections[0];
  if (sections.length !== 1 || section?.type !== 'upcoming' || !Array.isArray(section.items))
    return false;
  return section.items.some(
    (item: Partial<typeof expected> | null) =>
      item?.title === expected.title &&
      item.detail === expected.detail &&
      item.source?.kind === expected.source.kind &&
      item.source.occasionId === source.occasionId &&
      item.source.occurrence === source.occurrence &&
      item.source.due === source.due &&
      item.source.key === expected.key,
  );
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
    ({ stage }) => stage === 'prepare' || stage === 'ship-ahead' || stage === 'order',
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
  includeStackLeads = false,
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
      includeStackLeads &&
      shipBy &&
      row.shipReminderOccurrence !== occurrence &&
      isoDate(new Date(Date.parse(`${shipBy}T00:00:00Z`) - shipAheadDays * dayMs)) === today
    )
      add('ship-ahead', shipBy);
    if (
      includeStackLeads &&
      (!shipBy || shipBy >= today) &&
      isoDate(new Date(+date - 10 * dayMs)) === today
    )
      add('order', shipBy ?? undefined);
    if (isoDate(new Date(+date - dayMs)) === today) add('prepare');
    if (occurrence === today) add('wish');
  }
  return result;
}

export function birthdayStackLeadMomentKey(
  source: Pick<BirthdayReminder, 'stage' | 'occasionId' | 'occurrence'>,
): string | null {
  if (source.stage === 'ship-ahead')
    return `gift-ship-by:advance:${source.occasionId}:${source.occurrence}`;
  if (source.stage === 'order')
    return `occasion-lead:gift-order:${source.occasionId}:${source.occurrence}`;
  return null;
}

export function morningBirthdayKey(
  source: Pick<BirthdayReminder, 'stage' | 'occasionId' | 'occurrence'>,
): string {
  return (
    birthdayStackLeadMomentKey(source) ??
    `morning-birthday:${source.occasionId}:${source.occurrence}:${source.stage}`
  );
}

/** An ordinary Morning row need not expose the person's ID or date to identify a vote. */
export function ordinaryBirthdayRatingKey(source: BirthdayReminder) {
  const { stage, contactId, occasionId, occurrence, due, contactName } = source;
  if (stage !== 'ship' && stage !== 'prepare' && stage !== 'wish') return null;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'birthday-feedback',
        stage,
        contactId,
        occasionId,
        occurrence,
        due,
        contactName,
      ]),
    )
    .digest('hex');
  return `${stage === 'ship' ? 'gift-ship-by' : 'occasion-lead'}:${stage}:${digest}`;
}

export function birthdayReminderReceiptField(
  stage: Exclude<BirthdayReminder['stage'], 'ship-ahead' | 'order'>,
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
  const { stage } = source;
  const stackLead = stage === 'ship-ahead' || stage === 'order';
  return (
    !!row &&
    (stackLead || row[birthdayReminderReceiptField(stage)] !== source.occurrence) &&
    birthdayReminders(rows, contactName, now, timeZone, stackLead).some(
      (current) =>
        current.key === source.key &&
        current.contactName === source.contactName &&
        current.due === source.due &&
        current.shipBy === source.shipBy,
    )
  );
}
