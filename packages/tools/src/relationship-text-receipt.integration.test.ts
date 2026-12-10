import { contacts, createPostgresProfilePeopleReadRepository } from '@assistant/db';
import { FirestoreProfilePeopleReadRepository } from '@assistant/firestore';
import {
  applyTextReceiptDecision,
  type InboundTextReceipt,
  observedTextReceipt,
  type RelationshipTextReceipt,
  readTextReceiptState,
  reviewTextReceipt,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createCadenceFixture } from '../test-fixtures/c8-relationship-cadence.js';

const first = {
  id: 'fictional-text-one',
  source: 'synthetic-inbound-text',
  direction: 'inbound',
  conversation: 'direct',
  sender: '+12025550110',
  receivedAt: '2026-10-13T12:00:00Z',
} satisfies InboundTextReceipt;
const competing = { ...first, id: 'fictional-text-two', receivedAt: '2026-10-14T12:00:00Z' };
const now = new Date('2026-12-03T16:00:00Z');

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(
    driver === 'firestore' &&
      !/^(127\.0\.0\.1|localhost):\d+$/u.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
  )(
    `selects synthetic receipts against the canonical People directory on ${driver}`,
    async () => {
      const fixture = await createCadenceFixture(driver);
      const { db, store, agentId } = fixture;
      const [person, other] = fixture.people;
      if (!person || !other) throw new Error('Fixture People missing');
      const people = store
        ? new FirestoreProfilePeopleReadRepository(store, agentId)
        : db
          ? createPostgresProfilePeopleReadRepository(db, agentId)
          : null;
      if (!people) throw new Error('Disposable People store missing');
      async function bind(id: string, phones: string[]) {
        const choice = { name: person?.name ?? 'Fictional person', phones };
        if (db) await db.update(contacts).set(choice).where(eq(contacts.id, id));
        if (store) await store.doc('contacts', id).update(choice);
      }
      const review = async (
        state: RelationshipTextReceipt,
        receipt: InboundTextReceipt,
        receipts = [first, competing],
        personId = person.id,
      ) =>
        reviewTextReceipt({
          ownerId: agentId,
          personId,
          receiptId: receipt.id,
          directory: await people.listContacts(),
          receipts,
          state,
          secret: 'fixture-only-key',
          now,
        });

      try {
        await bind(person.id, ['+1 (202) 555-0110']);
        await bind(other.id, ['+12025550111']);
        const empty = readTextReceiptState(null);
        const reviewed = await review(empty, first);
        const candidate = await review(empty, competing);
        if (!reviewed || !candidate) throw new Error('Missing eligible fixtures');
        expect(reviewed).toMatchObject({
          personId: person.id,
          name: person.name,
          occurredAt: '2026-10-13T12:00:00.000Z',
        });
        expect(await review(empty, first, [first, first])).toEqual(reviewed);
        expect(await review(empty, first, [first], other.id)).toBeNull();
        expect(
          await review(empty, first, [first, { ...first, receivedAt: competing.receivedAt }]),
        ).toBeNull();
        const saved = applyTextReceiptDecision(
          empty,
          { action: 'confirm', token: reviewed.token },
          reviewed,
        );
        expect(saved.outcome).toBe('changed');
        expect(
          applyTextReceiptDecision(
            saved.state,
            { action: 'confirm', token: candidate.token },
            await review(saved.state, competing),
          ).outcome,
        ).toBe('conflict');
        const canonicalPeople = await people.listContacts();
        const current = canonicalPeople.find((row) => row.id === person.id);
        if (!current) throw new Error('Missing People readback');
        const observed = observedTextReceipt({
          ownerId: agentId,
          person: current,
          directory: canonicalPeople,
          state: saved.state,
          secret: 'fixture-only-key',
          sourceAvailable: true,
          now,
        });
        expect(observed).toMatchObject({ sourceKind: 'message', occurredAt: reviewed.occurredAt });

        await bind(other.id, ['0012025550110']);
        expect(await review(empty, first)).toBeNull();
        const unknown = { ...first, sender: '+12025550119' };
        expect(await review(empty, unknown, [unknown])).toBeNull();
      } finally {
        await fixture.dispose();
      }
    },
    30_000,
  );
}
