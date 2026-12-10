import { createHash } from 'node:crypto';
import { contacts, type Db, occasions } from '@assistant/db';
import { decodeRecord, type InstallationStore } from '@assistant/firestore';
import {
  type BirthdayReminderSource,
  type Records,
  upcomingBirthdayShipping,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { and, eq } from 'drizzle-orm';

const scanLimit = 5000;
type BirthdayRow = BirthdayReminderSource & { contactName: string };

export async function postgresWeeklyBirthdays(
  db: Pick<Db, 'select'>,
  agentId: string,
): Promise<BirthdayRow[]> {
  const rows = await db
    .select({
      id: occasions.id,
      contactId: occasions.contactId,
      contactName: contacts.name,
      kind: occasions.kind,
      month: occasions.month,
      day: occasions.day,
      recurrence: occasions.recurrence,
      quarantined: occasions.quarantined,
      ownerConfirmed: occasions.ownerConfirmed,
      deceased: occasions.deceased,
      shippingLeadDays: occasions.shippingLeadDays,
      shipReminderOccurrence: occasions.shipReminderOccurrence,
    })
    .from(occasions)
    .innerJoin(contacts, eq(occasions.contactId, contacts.id))
    .where(
      and(
        eq(occasions.agentId, agentId),
        eq(occasions.kind, 'birthday'),
        eq(occasions.quarantined, false),
      ),
    )
    .orderBy(occasions.id)
    .limit(scanLimit + 1)
    .for('share');
  return rows.length <= scanLimit ? rows : [];
}

export async function firestoreWeeklyBirthdays(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
): Promise<BirthdayRow[]> {
  const page = await tx.get(
    store
      .collection('occasions')
      .where('agentId', '==', agentId)
      .where('kind', '==', 'birthday')
      .where('quarantined', '==', false)
      .limit(scanLimit + 1),
  );
  if (page.size > scanLimit) return [];
  const rows = page.docs.flatMap((doc) => {
    const row = decodeRecord<Records['occasions']>(doc.data());
    return typeof row.id === 'string' &&
      typeof row.contactId === 'string' &&
      row.agentId === agentId &&
      doc.ref.path === store.doc('occasions', row.id).path
      ? [row]
      : [];
  });
  const ids = [...new Set(rows.map((row) => row.contactId))];
  if (!ids.length) return [];
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 200) {
    const people = await tx.getAll(
      ...ids.slice(start, start + 200).map((id) => store.doc('contacts', id)),
    );
    for (const person of people) {
      const id = person.get('id');
      const name = person.get('name');
      const owner = person.get('agentId');
      if (
        person.exists &&
        typeof id === 'string' &&
        typeof name === 'string' &&
        person.ref.path === store.doc('contacts', id).path &&
        (owner === undefined || owner === agentId)
      )
        names.set(id, name);
    }
  }
  return rows.flatMap((row) => {
    const contactName = names.get(row.contactId);
    return contactName ? [{ ...row, contactName }] : [];
  });
}

export function weeklyBirthdayShippingFindings(
  rows: readonly BirthdayRow[],
  from: string,
  through: string,
) {
  const byPerson = new Map<string, BirthdayRow[]>();
  for (const row of rows) {
    const siblings = byPerson.get(row.contactId);
    if (siblings) siblings.push(row);
    else byPerson.set(row.contactId, [row]);
  }
  const formatDate = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
  return [...byPerson.values()]
    .flatMap((birthdays) => {
      const name = birthdays[0]?.contactName.replace(/\s+/gu, ' ').trim().slice(0, 120);
      if (!name) return [];
      return upcomingBirthdayShipping(birthdays, from, through).map(
        ({ occasionId, occurrence, due }) => {
          const key = createHash('sha256')
            .update(JSON.stringify(['weekly-birthday-ship', occasionId, occurrence]))
            .digest('hex');
          const day = formatDate.format(new Date(`${due}T12:00:00Z`));
          return {
            key,
            title: `Ship by ${day} · ${name}’s birthday`,
            detail:
              'If you’re sending a gift, aim for this date based on your saved shipping lead.',
            source: { kind: 'gift-ship-by', occasionId, occurrence, due, key },
          };
        },
      );
    })
    .sort((a, b) => a.source.due.localeCompare(b.source.due) || a.key.localeCompare(b.key));
}

export type WeeklyBirthdayShippingFinding = ReturnType<
  typeof weeklyBirthdayShippingFindings
>[number];

export const weeklyBirthdayShippingReceipt = (agentId: string, key: string) =>
  `weekly-birthday-ship:${agentId}:${key}`;
