import { createHash } from 'node:crypto';

export type ContactImportKind = 'phone' | 'email';
export interface ContactFieldImport {
  kind: ContactImportKind;
  contactId: string;
  operationId: string;
  selection?: { value: string; expectedContactRevision: string };
}

type SavedOutcome = 'saved' | 'already_saved';

export type ContactFieldImportResult =
  | { outcome: SavedOutcome; operationId: string; contactId: string; value: string }
  | {
      outcome:
        | 'destination_changed'
        | 'phone_conflict'
        | 'email_conflict'
        | 'not_found'
        | 'unconfirmed'
        | 'review_required';
    };

export interface ContactFieldImportReceipt {
  /** Older receipts have no kind and belong to phone imports. */
  kind?: ContactImportKind;
  operationId: string;
  binding: string;
  outcome: SavedOutcome;
}

export const CONTACT_IMPORT_DIRECTORY_LIMIT = 500;
const RECEIPT_LIMIT = 32;
export const contactImportFields = { phone: 'phones', email: 'emails' } as const;

type ContactImportPerson = {
  id: string;
  phones: string[];
  emails: string[];
  // The physical column and document key retain their 0174 names.
  phoneImportReceipts?: ContactFieldImportReceipt[] | null;
};

export function normalizeSelectedContactField(kind: ContactImportKind, raw: string): string | null {
  const trimmed = raw.trim();
  if (kind === 'phone') {
    if (raw.length > 64 || !/^\+[0-9(). \t-]+$/.test(trimmed)) return null;
    const normalized = trimmed.replace(/[^+0-9]/g, '');
    return /^\+[1-9][0-9]{6,14}$/.test(normalized) ? normalized : null;
  }

  // One bare ASCII mailbox. Compare as the recipient dispatcher does and preserve aliases.
  if (trimmed.length > 254 || [...raw].some((char) => char < ' ' || char > '~')) return null;
  const email =
    /^(?:[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+\.)*[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  return trimmed.indexOf('@') <= 64 && email.test(trimmed) ? trimmed.toLowerCase() : null;
}

function receiptKind(receipt: ContactFieldImportReceipt): ContactImportKind {
  return receipt.kind ?? 'phone';
}

function binding({ kind, contactId, operationId }: ContactFieldImport, value: string) {
  // Keep the original phone binding valid. An email binding is domain separated.
  const identity =
    kind === 'phone' ? [contactId, operationId, value] : [kind, contactId, operationId, value];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export function contactFieldOperationReadback(
  person: ContactImportPerson,
  input: ContactFieldImport,
): ContactFieldImportResult {
  const { kind, operationId } = input;
  const receipt = person.phoneImportReceipts?.find(
    (item) => item.operationId === operationId && receiptKind(item) === kind,
  );
  if (!receipt) return { outcome: 'unconfirmed' };
  const value = person[contactImportFields[kind]]
    .map((raw) => normalizeSelectedContactField(kind, raw))
    .find((current) => current && binding(input, current) === receipt.binding);
  if (!value) return { outcome: 'unconfirmed' };
  if (input.selection && input.selection.value !== value) return { outcome: 'review_required' };
  return { outcome: receipt.outcome, contactId: person.id, operationId, value };
}

/** Resolve before writing inside the driver transaction, with the displayed destination revision. */
export function planContactFieldImport(
  person: ContactImportPerson,
  currentRevision: string,
  directory: ContactImportPerson[],
  input: ContactFieldImport & { selection: NonNullable<ContactFieldImport['selection']> },
): {
  result: ContactFieldImportResult;
  update?: {
    phones?: string[];
    emails?: string[];
    phoneImportReceipts: ContactFieldImportReceipt[];
  };
} {
  const { kind, operationId, selection } = input;
  const { value, expectedContactRevision } = selection;
  const receipts = person.phoneImportReceipts ?? [];
  const existingReceipt = receipts.find((item) => item.operationId === operationId);
  if (existingReceipt)
    return {
      result:
        receiptKind(existingReceipt) === kind
          ? contactFieldOperationReadback(person, input)
          : { outcome: 'review_required' },
    };
  if (currentRevision !== expectedContactRevision)
    return { result: { outcome: 'destination_changed' } };
  if (directory.length > CONTACT_IMPORT_DIRECTORY_LIMIT)
    return { result: { outcome: 'review_required' } };

  const field = contactImportFields[kind];
  const equivalent = (raw: string) =>
    (kind === 'email'
      ? raw.trim().toLowerCase()
      : raw.replace(/[^+0-9]/g, '').replace(/^00/, '+')) === value;
  if (directory.some((other) => other.id !== person.id && other[field].some(equivalent)))
    return { result: { outcome: kind === 'email' ? 'email_conflict' : 'phone_conflict' } };
  if (
    directory.some((other) =>
      other.phoneImportReceipts?.some((item) => item.operationId === operationId),
    )
  )
    return { result: { outcome: 'review_required' } };

  const equivalentRaw = person[field].find(equivalent);
  const outcome = equivalentRaw ? 'already_saved' : 'saved';
  if (equivalentRaw && normalizeSelectedContactField(kind, equivalentRaw) !== value)
    return { result: { outcome: 'review_required' } };

  // Each field retains its own recent operation window.
  const keep = new Set(
    receipts.filter((item) => receiptKind(item) === kind).slice(1 - RECEIPT_LIMIT),
  );
  return {
    result: { outcome, contactId: person.id, operationId, value },
    update: {
      ...(equivalentRaw ? {} : { [field]: [...person[field], value] }),
      phoneImportReceipts: [
        ...receipts.filter((item) => receiptKind(item) !== kind || keep.has(item)),
        { kind, operationId, binding: binding(input, value), outcome },
      ],
    },
  };
}
