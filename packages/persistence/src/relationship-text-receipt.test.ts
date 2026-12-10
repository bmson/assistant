import { describe, expect, it } from 'vitest';
import { planContactFieldImport } from './contact-field-import.js';
import {
  applyTextReceiptDecision,
  type InboundTextReceipt,
  observedTextReceipt,
  type RelationshipTextReceipt,
  readTextReceiptState,
  reviewTextReceipt,
  type TextReceiptPerson,
  textReceiptView,
} from './relationship-text-receipt.js';

const ownerId = 'fictional-owner';
const secret = 'fixture-secret';
const now = new Date('2026-12-03T16:00:00Z');
const avery = {
  id: 'person-a',
  name: 'Avery Quinn',
  trust: 'known',
  identityAuthority: 'owner',
  phones: ['+1 (202) 555-0101'],
} as const;
const other = { ...avery, id: 'person-b', phones: ['+12025550102'] };
const directory = [avery, other];
const first = {
  id: 'text-one',
  source: 'synthetic-inbound-text',
  direction: 'inbound',
  conversation: 'direct',
  sender: '+12025550101',
  receivedAt: '2026-10-12T12:00:00Z',
} satisfies InboundTextReceipt;
const second = { ...first, id: 'text-two', receivedAt: '2026-10-13T12:00:00Z' };
const empty = readTextReceiptState(null);

function review(
  state: RelationshipTextReceipt,
  receipt: InboundTextReceipt,
  from: readonly TextReceiptPerson[] = directory,
  receipts = [first, second],
  personId = avery.id as string,
) {
  return reviewTextReceipt({
    ownerId,
    personId,
    receiptId: receipt.id,
    directory: from,
    receipts,
    state,
    secret,
    now,
  });
}
const observe = (
  state: RelationshipTextReceipt,
  sourceAvailable = true,
  from: readonly TextReceiptPerson[] = directory,
) =>
  observedTextReceipt({
    ownerId,
    person: avery,
    directory: from,
    state,
    secret,
    now,
    sourceAvailable,
  });

describe('owner-selected synthetic text receipt', () => {
  it('shows the source, person and original time without guessing from a same name', () => {
    expect(review(empty, first)).toMatchObject({
      source: 'Synthetic inbound text',
      personId: avery.id,
      name: avery.name,
      sender: first.sender,
      occurredAt: '2026-10-12T12:00:00.000Z',
    });
    expect(review(empty, first, directory, [first], other.id)).toBeNull();
    expect(review(empty, first, [avery, { ...other, phones: ['0012025550101'] }])).toBeNull();
    const unknown = { ...first, sender: '+12025550103' };
    expect(review(empty, unknown, directory, [unknown])).toBeNull();
    expect(review(empty, first, [{ ...avery, phones: ['2025550101'] }, other])).toBeNull();
  });

  it('requires a selected phone receipt even when a saved email and phone belong to the same person', () => {
    const contact = { ...avery, phones: [...avery.phones], emails: [] as string[] };
    const source = { receipts: [first], secret };
    const email = planContactFieldImport(contact, 'revision', [contact], {
      kind: 'email',
      contactId: contact.id,
      operationId: 'email-selection',
      selection: { value: 'avery@example.test', expectedContactRevision: 'revision' },
    });
    expect(email.result.outcome).toBe('saved');
    const withEmail = { ...contact, ...email.update };
    expect(textReceiptView(withEmail, [withEmail], ownerId, source, now)?.choices).toEqual([]);
    const phone = planContactFieldImport(withEmail, 'revision', [withEmail], {
      kind: 'phone',
      contactId: contact.id,
      operationId: 'phone-selection',
      selection: { value: first.sender, expectedContactRevision: 'revision' },
    });
    expect(phone.result.outcome).toBe('already_saved');
    const withPhone = { ...withEmail, ...phone.update };
    expect(textReceiptView(withPhone, [withPhone], ownerId, source, now)?.choices).toHaveLength(1);
  });

  it('admits one exact receipt and fences duplicates and competing selections', () => {
    const a = review(empty, first);
    const b = review(empty, second);
    if (!a || !b) throw new Error('Missing fixtures');
    expect(review(empty, first, directory, [first, first])).toEqual(a);
    expect(
      review(empty, first, directory, [first, { ...first, receivedAt: second.receivedAt }]),
    ).toBeNull();
    const saved = applyTextReceiptDecision(empty, { action: 'confirm', token: a.token }, a);
    expect(saved.outcome).toBe('changed');
    expect(observe(saved.state)).toMatchObject({ sourceKind: 'message', occurredAt: a.occurredAt });
    expect(JSON.stringify(saved.state)).not.toContain(first.sender);
    expect(
      applyTextReceiptDecision(
        saved.state,
        { action: 'confirm', token: b.token },
        review(saved.state, second),
      ).outcome,
    ).toBe('conflict');

    const reopened = review(saved.state, first);
    expect(reopened).not.toBeNull();
    expect(
      applyTextReceiptDecision(
        saved.state,
        { action: 'confirm', token: reopened?.token ?? '' },
        reopened,
      ),
    ).toEqual({
      outcome: 'unchanged',
      state: saved.state,
    });
    expect(observe(saved.state, false)).toBeNull();
    expect(observe(saved.state, true, [avery, { ...other, phones: avery.phones }])).toBeNull();
  });

  it('preserves refusal, explicit undo, and withdrawal with the source unavailable', () => {
    const a = review(empty, first);
    if (!a) throw new Error('Missing fixture');
    const refused = applyTextReceiptDecision(empty, { action: 'refuse', token: a.token }, a);
    expect(observe(refused.state)).toBeNull();
    const refusedReview = review(refused.state, first);
    if (!refusedReview) throw new Error('Missing refused review');
    expect(refusedReview.excluded).toBe('refused');
    expect(
      applyTextReceiptDecision(
        refused.state,
        { action: 'confirm', token: refusedReview.token },
        refusedReview,
      ).outcome,
    ).toBe('conflict');

    const undone = applyTextReceiptDecision(
      refused.state,
      { action: 'undo-refusal', token: refusedReview.token },
      refusedReview,
    );
    expect(observe(undone.state)).toBeNull();
    const fresh = review(undone.state, first);
    const committed = applyTextReceiptDecision(
      undone.state,
      { action: 'confirm', token: fresh?.token ?? '' },
      fresh,
    );
    const withdrawn = applyTextReceiptDecision(committed.state, {
      action: 'withdraw',
      revision: committed.state.revision,
    });
    expect(observe(withdrawn.state, false)).toBeNull();
    expect(observe(withdrawn.state)).toBeNull();
    const retired = review(withdrawn.state, first);
    expect(retired?.excluded).toBe('withdrawn');
    expect(
      applyTextReceiptDecision(
        withdrawn.state,
        { action: 'confirm', token: retired?.token ?? '' },
        retired,
      ).outcome,
    ).toBe('conflict');
  });
});
