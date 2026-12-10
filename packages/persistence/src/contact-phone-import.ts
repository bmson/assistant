import { createHash } from 'node:crypto';

export interface ContactPhoneImport {
  contactId: string;
  operationId: string;
  selection?: { phone: string; expectedContactRevision: string };
}

type SavedOutcome = 'saved' | 'already_saved';

export type ContactPhoneImportResult =
  | { outcome: SavedOutcome; operationId: string; contactId: string; phone: string }
  | {
      outcome:
        | 'destination_changed'
        | 'phone_conflict'
        | 'not_found'
        | 'unconfirmed'
        | 'review_required';
    };

export interface ContactPhoneImportReceipt {
  operationId: string;
  binding: string;
  outcome: SavedOutcome;
}

export const CONTACT_PHONE_DIRECTORY_LIMIT = 500;
const RECEIPT_LIMIT = 32;

/** Import only explicit international numbers. Do not infer a dialing region or strip extensions. */
export function normalizeSelectedContactPhone(raw: string): string | null {
  if (raw.length > 64 || !/^\+[0-9(). \t-]+$/.test(raw.trim())) return null;
  const normalized = raw.trim().replace(/[^+0-9]/g, '');
  return /^\+[1-9][0-9]{6,14}$/.test(normalized) ? normalized : null;
}

type Person = {
  id: string;
  phones: string[];
  phoneImportReceipts?: ContactPhoneImportReceipt[] | null;
};

function binding(contactId: string, operationId: string, phone: string) {
  return createHash('sha256')
    .update(JSON.stringify([contactId, operationId, phone]))
    .digest('hex');
}

export function contactPhoneOperationReadback(
  person: Person,
  input: ContactPhoneImport,
): ContactPhoneImportResult {
  const receipt = person.phoneImportReceipts?.find(
    (item) => item.operationId === input.operationId,
  );
  if (!receipt) return { outcome: 'unconfirmed' };
  const phone = person.phones
    .map(normalizeSelectedContactPhone)
    .find((value) => value && binding(person.id, input.operationId, value) === receipt.binding);
  if (!phone) return { outcome: 'unconfirmed' };
  if (input.selection && input.selection.phone !== phone) return { outcome: 'review_required' };
  return { outcome: receipt.outcome, contactId: person.id, operationId: input.operationId, phone };
}

/** Resolve before writing inside the driver transaction, with the displayed destination revision. */
export function planContactPhoneImport(
  person: Person,
  currentRevision: string,
  directory: Person[],
  input: ContactPhoneImport & { selection: NonNullable<ContactPhoneImport['selection']> },
): {
  result: ContactPhoneImportResult;
  update?: { phones: string[]; phoneImportReceipts: ContactPhoneImportReceipt[] };
} {
  const { operationId, selection } = input;
  const { phone, expectedContactRevision } = selection;
  if (person.phoneImportReceipts?.some((item) => item.operationId === operationId))
    return { result: contactPhoneOperationReadback(person, input) };
  if (currentRevision !== expectedContactRevision)
    return { result: { outcome: 'destination_changed' } };
  if (directory.length > CONTACT_PHONE_DIRECTORY_LIMIT)
    return { result: { outcome: 'review_required' } };

  // Recognize the same formatting variants used by recipient verification, plus
  // explicit international prefixes in legacy data. Local dial strings are region-ambiguous.
  const equivalent = (raw: string) => raw.replace(/[^+0-9]/g, '').replace(/^00/, '+') === phone;
  if (directory.some((other) => other.id !== person.id && other.phones.some(equivalent)))
    return { result: { outcome: 'phone_conflict' } };
  if (
    directory.some((other) =>
      other.phoneImportReceipts?.some((item) => item.operationId === operationId),
    )
  )
    return { result: { outcome: 'review_required' } };

  const equivalentRaw = person.phones.find(equivalent);
  const outcome = equivalentRaw ? 'already_saved' : 'saved';
  if (equivalentRaw && normalizeSelectedContactPhone(equivalentRaw) !== phone)
    return { result: { outcome: 'review_required' } };
  return {
    result: { outcome, contactId: person.id, operationId, phone },
    update: {
      phones: equivalentRaw ? person.phones : [...person.phones, phone],
      phoneImportReceipts: [
        ...(person.phoneImportReceipts ?? []).slice(1 - RECEIPT_LIMIT),
        { operationId, binding: binding(person.id, operationId, phone), outcome },
      ],
    },
  };
}
