import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  contactFieldOperationReadback,
  normalizeSelectedContactField,
} from './contact-field-import.js';
import { resolveBookingLocalDateTime } from './email-booking.js';
import type { CadenceContact } from './relationship-cadence.js';

const receiptKey = z.string().regex(/^[a-f0-9]{64}$/u);
const number = z.string().regex(/^\+[1-9]\d{6,14}$/u);
const instant = z.iso.datetime();
const decision = z.enum(['refused', 'withdrawn']);
const evidence = z.strictObject({
  receiptKey,
  numberBinding: receiptKey,
  occurredAt: instant,
  ownerReported: z.literal(true).optional(),
});
export const relationshipTextReceipt = z.strictObject({
  revision: z.number().int().nonnegative(),
  confirmed: evidence.nullable(),
  exclusions: z.array(z.strictObject({ receiptKey, decision })).max(32),
});
export type RelationshipTextReceipt = z.infer<typeof relationshipTextReceipt>;

export type TextReceiptPerson = {
  id: string;
  name: string;
  trust: string;
  identityAuthority?: 'owner' | 'inferred' | null;
  phones: readonly string[];
  confirmedPhones?: readonly string[];
};

/** Metadata supplied by an explicitly permitted reader. The first reader is a synthetic fixture. */
export type InboundTextReceipt = {
  id: string;
  source: 'synthetic-inbound-text';
  direction: 'inbound';
  conversation: 'direct';
  sender: string;
  receivedAt: string;
};

function savedNumber(value: string): string | null {
  const padded = value.trim().replace(/^00/u, '+');
  return normalizeSelectedContactField('phone', padded);
}

/** The exact saved international number must identify only one current person. */
function matchesNumber(
  person: TextReceiptPerson,
  sender: string,
  directory: readonly TextReceiptPerson[],
): boolean {
  return (
    person.trust !== 'owner' &&
    person.identityAuthority === 'owner' &&
    (!person.confirmedPhones || person.confirmedPhones.includes(sender)) &&
    person.phones.some((phone) => savedNumber(phone) === sender) &&
    directory.filter((row) => row.phones.some((phone) => savedNumber(phone) === sender)).length ===
      1
  );
}

const hash = (values: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');

function numberBinding(ownerId: string, personId: string, phone: string, secret: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['relationship-text-number', ownerId, personId, phone]))
    .digest('hex');
}

export function readTextReceiptState(value: unknown): RelationshipTextReceipt {
  return value == null
    ? { revision: 0, confirmed: null, exclusions: [] }
    : relationshipTextReceipt.parse(value);
}

/** Review is read-only. The caller selects one person and one receipt by their stable IDs. */
export function reviewTextReceipt(input: {
  ownerId: string;
  personId: string;
  receiptId: string;
  directory: readonly TextReceiptPerson[];
  receipts: readonly InboundTextReceipt[];
  state: RelationshipTextReceipt;
  secret: string;
  now: Date;
}) {
  const { ownerId, personId, receiptId, directory, receipts, state, secret, now } = input;
  const person = directory.find((row) => row.id === personId);
  const rows = receipts.filter((row) => row.id === receiptId);
  const receipt = rows[0];
  if (
    !person ||
    !receipt ||
    !receiptId ||
    receiptId.length > 128 ||
    !secret ||
    !Number.isFinite(+now) ||
    receipt.source !== 'synthetic-inbound-text' ||
    receipt.direction !== 'inbound' ||
    receipt.conversation !== 'direct' ||
    !number.safeParse(receipt.sender).success ||
    !instant.safeParse(receipt.receivedAt).success ||
    Date.parse(receipt.receivedAt) > +now ||
    !matchesNumber(person, receipt.sender, directory) ||
    rows.some(
      (row) =>
        row.source !== receipt.source ||
        row.direction !== receipt.direction ||
        row.conversation !== receipt.conversation ||
        row.sender !== receipt.sender ||
        row.receivedAt !== receipt.receivedAt,
    )
  )
    return null;

  const candidate = {
    receiptKey: hash([receipt.source, ownerId, receiptId]),
    numberBinding: numberBinding(ownerId, personId, receipt.sender, secret),
    occurredAt: new Date(receipt.receivedAt).toISOString(),
  };
  return {
    source: 'Synthetic inbound text',
    personId,
    name: person.name,
    sender: receipt.sender,
    occurredAt: candidate.occurredAt,
    candidate,
    token: hash([personId, candidate, state.revision]),
    excluded:
      state.exclusions.find((item) => item.receiptKey === candidate.receiptKey)?.decision ?? null,
  };
}

type Review = NonNullable<ReturnType<typeof reviewTextReceipt>>;
export type TextReceiptDecision =
  | { action: 'confirm' | 'refuse' | 'undo-refusal'; token: string }
  | { action: 'withdraw'; revision: number };

/** Rebuild the current review and apply the decision inside the owner's contact transaction. */
export function applyTextReceiptDecision(
  state: RelationshipTextReceipt,
  command: TextReceiptDecision,
  review?: Review | null,
): { outcome: 'changed' | 'unchanged' | 'conflict'; state: RelationshipTextReceipt } {
  const result = (outcome: 'unchanged' | 'conflict') => ({ outcome, state });
  const changed = (next: Omit<RelationshipTextReceipt, 'revision'>) => ({
    outcome: 'changed' as const,
    state: { ...next, revision: state.revision + 1 },
  });
  if (command.action === 'withdraw') {
    if (command.revision !== state.revision) return result('conflict');
    if (!state.confirmed) return result('unchanged');
    if (state.exclusions.length >= 32) return result('conflict');
    return changed({
      confirmed: null,
      exclusions: [
        ...state.exclusions,
        { receiptKey: state.confirmed.receiptKey, decision: 'withdrawn' },
      ],
    });
  }
  if (!review || command.token !== review.token) return result('conflict');
  const { candidate } = review;
  const exclusion = state.exclusions.find((item) => item.receiptKey === candidate.receiptKey);
  if (command.action === 'undo-refusal') {
    if (exclusion?.decision !== 'refused') return result('conflict');
    return changed({
      confirmed: state.confirmed,
      exclusions: state.exclusions.filter((item) => item !== exclusion),
    });
  }
  if (command.action === 'refuse') {
    if (exclusion) return result('unchanged');
    if (state.confirmed?.receiptKey === candidate.receiptKey || state.exclusions.length >= 31)
      return result('conflict');
    return changed({
      confirmed: state.confirmed,
      exclusions: [...state.exclusions, { receiptKey: candidate.receiptKey, decision: 'refused' }],
    });
  }
  return confirmTextReceipt(state, candidate);
}

function confirmTextReceipt(
  state: RelationshipTextReceipt,
  candidate: NonNullable<RelationshipTextReceipt['confirmed']>,
) {
  const conflict = { outcome: 'conflict' as const, state };
  if (state.exclusions.some(({ receiptKey }) => receiptKey === candidate.receiptKey))
    return conflict;
  if (state.confirmed?.receiptKey === candidate.receiptKey) {
    return state.confirmed.numberBinding === candidate.numberBinding &&
      state.confirmed.occurredAt === candidate.occurredAt
      ? { outcome: 'unchanged' as const, state }
      : conflict;
  }
  // Keep capacity for a withdrawal before accepting a confirmation.
  if (
    state.exclusions.length >= 32 ||
    (state.confirmed && state.confirmed.occurredAt >= candidate.occurredAt)
  )
    return conflict;
  return {
    outcome: 'changed' as const,
    state: { ...state, confirmed: candidate, revision: state.revision + 1 },
  };
}

/** Keep observation references opaque and recheck the current binding on every read. */
export function observedTextReceipt(input: {
  ownerId: string;
  person: TextReceiptPerson;
  directory: readonly TextReceiptPerson[];
  state: RelationshipTextReceipt;
  sourceAvailable: boolean;
  secret: string;
  now: Date;
}) {
  const { ownerId, person, directory, state, sourceAvailable, secret, now } = input;
  const current = state.confirmed;
  if (
    !current ||
    !secret ||
    !sourceAvailable ||
    !Number.isFinite(+now) ||
    Date.parse(current.occurredAt) > +now ||
    state.exclusions.some((item) => item.receiptKey === current.receiptKey)
  )
    return null;
  const currentPhone = person.phones
    .map(savedNumber)
    .find(
      (phone) =>
        phone &&
        matchesNumber(person, phone, directory) &&
        numberBinding(ownerId, person.id, phone, secret) === current.numberBinding,
    );
  return currentPhone
    ? {
        sourceKind: 'message' as const,
        sourceRef: current.receiptKey,
        occurredAt: current.occurredAt,
      }
    : null;
}

export type SyntheticTextReceiptSource = {
  secret: string;
  receipts: readonly InboundTextReceipt[];
};

const syntheticReceipts: readonly InboundTextReceipt[] = [
  {
    id: 'fictional-inbound-one',
    source: 'synthetic-inbound-text',
    direction: 'inbound',
    conversation: 'direct',
    sender: '+12025550110',
    receivedAt: '2026-10-13T12:00:00Z',
  },
  {
    id: 'fictional-inbound-two',
    source: 'synthetic-inbound-text',
    direction: 'inbound',
    conversation: 'direct',
    sender: '+12025550110',
    receivedAt: '2026-10-14T12:00:00Z',
  },
];

/** The only mounted source is the opted-in loopback test fixture. */
export function syntheticTextReceiptSource(input: {
  environment: string | undefined;
  previewEnabled: boolean;
  authUrl: string;
  secret: string;
}): SyntheticTextReceiptSource | null {
  if (input.environment !== 'test' || !input.previewEnabled || !input.secret) return null;
  try {
    const url = new URL(input.authUrl);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      ? { secret: input.secret, receipts: syntheticReceipts }
      : null;
  } catch {
    return null;
  }
}

export type TextReceiptCommand =
  | { action: 'confirm' | 'refuse' | 'undo-refusal'; receiptId: string; token: string }
  | { action: 'report'; revision: number; binding: string; localTime: string; timeZone: string }
  | { action: 'withdraw'; revision: number };

export type TextReceiptView = {
  revision: number;
  available: boolean;
  confirmed: { occurredAt: string; active: boolean; ownerReported?: true } | null;
  report: { name: string; numbers: { number: string; binding: string }[] } | null;
  choices: {
    receiptId: string;
    source: string;
    name: string;
    sender: string;
    occurredAt: string;
    token: string;
    excluded: z.infer<typeof decision> | null;
  }[];
};

export interface TextReceiptRepository {
  decideTextReceipt(
    personId: string,
    command: TextReceiptCommand,
    now: Date,
  ): Promise<number | null>;
}

/** C8 consumes B4's receipt through its existing canonical readback. */
function textDirectory(contacts: readonly CadenceContact[]): TextReceiptPerson[] {
  return contacts.map((person) => ({
    ...person,
    phones: person.phones ?? [],
    confirmedPhones: selectedPhones(person).map(({ number }) => number),
  }));
}

function selectedPhones(person: CadenceContact) {
  const saved = { ...person, phones: person.phones ?? [] };
  const numbers = new Map<string, string>();
  for (const receipt of person.phoneImportReceipts ?? []) {
    const result = contactFieldOperationReadback(saved, {
      kind: 'phone',
      contactId: person.id,
      operationId: receipt.operationId,
    });
    if ('value' in result && !numbers.has(result.value)) {
      numbers.set(result.value, hash(['owner-reported-text-number', person.id, receipt.binding]));
    }
  }
  return Array.from(numbers, ([number, binding]) => ({ number, binding }));
}

function reportNumbers(person: CadenceContact, contacts: readonly CadenceContact[]) {
  const directory = contacts.map((row) => ({ ...row, phones: row.phones ?? [] }));
  const contact = directory.find(({ id }) => id === person.id);
  if (!contact) return [];
  return selectedPhones(person).filter(({ number }) => matchesNumber(contact, number, directory));
}

function ownerReportedObservation(
  person: CadenceContact,
  contacts: readonly CadenceContact[],
  state: RelationshipTextReceipt,
  now: Date,
) {
  const receipt = state.confirmed;
  if (
    !receipt?.ownerReported ||
    !(Date.parse(receipt.occurredAt) <= +now) ||
    state.exclusions.some(({ receiptKey }) => receiptKey === receipt.receiptKey) ||
    !reportNumbers(person, contacts).some(({ binding }) => binding === receipt.numberBinding)
  )
    return null;

  return {
    sourceKind: 'message' as const,
    sourceRef: receipt.receiptKey,
    occurredAt: receipt.occurredAt,
    ownerReported: true as const,
  };
}

function currentTextReview(
  personId: string,
  receiptId: string,
  ownerId: string,
  directory: readonly TextReceiptPerson[],
  state: RelationshipTextReceipt,
  source: SyntheticTextReceiptSource,
  now: Date,
) {
  return reviewTextReceipt({ ownerId, personId, receiptId, directory, state, now, ...source });
}

function boundTextObservation(
  personId: string,
  ownerId: string,
  directory: readonly TextReceiptPerson[],
  state: RelationshipTextReceipt,
  source: SyntheticTextReceiptSource | null,
  now: Date,
) {
  if (!source || !state.confirmed || state.confirmed.ownerReported) return null;
  const person = directory.find((row) => row.id === personId);
  if (
    !person ||
    !source.receipts.some(({ id }) => {
      const candidate = currentTextReview(
        personId,
        id,
        ownerId,
        directory,
        state,
        source,
        now,
      )?.candidate;
      return (
        candidate?.receiptKey === state.confirmed?.receiptKey &&
        candidate?.occurredAt === state.confirmed?.occurredAt &&
        candidate?.numberBinding === state.confirmed?.numberBinding
      );
    })
  )
    return null;
  return observedTextReceipt({
    ownerId,
    person,
    directory,
    state,
    secret: source.secret,
    sourceAvailable: true,
    now,
  });
}

export function textReceiptView(
  person: CadenceContact,
  contacts: readonly CadenceContact[],
  ownerId: string,
  source: SyntheticTextReceiptSource | null,
  now: Date,
): TextReceiptView | null {
  const numbers = reportNumbers(person, contacts);
  const report = numbers.length ? { name: person.name, numbers } : null;
  if (!report && !source && !person.relationshipTextReceipt) return null;
  const directory = source ? textDirectory(contacts) : [];
  const state = readTextReceiptState(person.relationshipTextReceipt);
  return {
    revision: state.revision,
    available: source !== null,
    report,
    confirmed: state.confirmed
      ? {
          occurredAt: state.confirmed.occurredAt,
          ...(state.confirmed.ownerReported ? { ownerReported: true as const } : {}),
          active: Boolean(
            state.confirmed.ownerReported
              ? ownerReportedObservation(person, contacts, state, now)
              : boundTextObservation(person.id, ownerId, directory, state, source, now),
          ),
        }
      : null,
    choices: source
      ? [...new Set(source.receipts.map(({ id }) => id))].flatMap((receiptId) => {
          const review = currentTextReview(
            person.id,
            receiptId,
            ownerId,
            directory,
            state,
            source,
            now,
          );
          if (!review) return [];
          const { source: label, name, sender, occurredAt, token, excluded } = review;
          return [{ receiptId, source: label, name, sender, occurredAt, token, excluded }];
        })
      : [],
  };
}

export function decideContactTextReceipt(
  person: CadenceContact,
  contacts: readonly CadenceContact[],
  ownerId: string,
  source: SyntheticTextReceiptSource | null,
  command: TextReceiptCommand,
  now: Date,
  timeZone: string,
) {
  const state = readTextReceiptState(person.relationshipTextReceipt);
  if (command.action === 'withdraw') return applyTextReceiptDecision(state, command);
  if (command.action === 'report') {
    const conflict = { outcome: 'conflict' as const, state };
    if (
      command.revision !== state.revision ||
      command.timeZone !== timeZone ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(command.localTime) ||
      !reportNumbers(person, contacts).some(({ binding }) => binding === command.binding)
    )
      return conflict;
    const occurredAt = resolveBookingLocalDateTime(command.localTime, timeZone);
    if (!occurredAt || !(Date.parse(occurredAt) <= +now)) return conflict;
    return confirmTextReceipt(state, {
      receiptKey: hash(['owner-reported-text', ownerId, person.id, occurredAt]),
      numberBinding: command.binding,
      occurredAt,
      ownerReported: true,
    });
  }
  const review = source
    ? currentTextReview(
        person.id,
        command.receiptId,
        ownerId,
        textDirectory(contacts),
        state,
        source,
        now,
      )
    : null;
  return applyTextReceiptDecision(state, command, review);
}

export function cadenceTextReceipts(
  contacts: readonly CadenceContact[],
  ownerId: string,
  source: SyntheticTextReceiptSource | null,
  now: Date,
) {
  const observations = new Map<
    string,
    NonNullable<
      ReturnType<typeof observedTextReceipt> | ReturnType<typeof ownerReportedObservation>
    >
  >();
  const unavailablePersonIds = new Set<string>();
  const directory = source ? textDirectory(contacts) : [];
  let syntheticUnavailable = false;
  for (const person of contacts) {
    if (!person.relationshipTextReceipt?.confirmed) continue;
    const state = readTextReceiptState(person.relationshipTextReceipt);
    const observed = state.confirmed?.ownerReported
      ? ownerReportedObservation(person, contacts, state, now)
      : boundTextObservation(person.id, ownerId, directory, state, source, now);
    if (observed) observations.set(person.id, observed);
    else {
      unavailablePersonIds.add(person.id);
      if (!state.confirmed?.ownerReported) syntheticUnavailable = true;
    }
  }
  const coverage = source
    ? 'observed_only'
    : syntheticUnavailable
      ? 'unavailable'
      : 'outside_permission';
  return { observations, unavailablePersonIds, coverage } as const;
}
