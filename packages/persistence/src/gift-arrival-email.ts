import { createHash } from 'node:crypto';
import { z } from 'zod';
import { completeSenderLines } from './email-provenance-text.js';
import type { Records } from './records.js';
import type { SignalFields } from './signals.js';

const rfcId = z.string().regex(/^<[^<>\s]{1,254}>$/u);
const arrivalLine = /^I received a gift from <([^<>\s]+)> on (\d{4}-\d{2}-\d{2})\.$/iu;

export const giftArrivalFields = {
  kind: z.literal('gift-arrival'),
  contactId: z.uuid(),
  contactEmail: z.email(),
  arrivalDate: z.iso.date(),
  evidence: z.string().max(400),
  issuer: z.email(),
  mailbox: z.email(),
  ingestId: z.string().min(1),
  providerMessageId: z.string().min(1).max(256),
  providerThreadId: z.string().min(1).max(256),
  sourceMessageId: rfcId,
};

export type GiftArrivalSignal = SignalFields & z.infer<z.ZodObject<typeof giftArrivalFields>>;

function parseArrivalLine(evidence: string) {
  const match = arrivalLine.exec(evidence);
  const contactEmail = match?.[1]?.toLowerCase();
  const arrivalDate = z.iso.date().safeParse(match?.[2]);
  return contactEmail && z.email().safeParse(contactEmail).success && arrivalDate.success
    ? { contactEmail, arrivalDate: arrivalDate.data }
    : null;
}

export function giftArrivalSignalId(signal: GiftArrivalSignal) {
  return createHash('sha256')
    .update(JSON.stringify([signal.kind, signal.agentId, signal.mailbox, signal.providerMessageId]))
    .digest('hex');
}

export function validGiftArrivalSignal(signal: GiftArrivalSignal) {
  const parsed = parseArrivalLine(signal.evidence);
  return (
    parsed?.contactEmail === signal.contactEmail &&
    parsed.arrivalDate === signal.arrivalDate &&
    signal.issuer !== signal.contactEmail &&
    signal.at === `${signal.arrivalDate}T00:00:00.000Z` &&
    signal.subjectPersonIds.length === 1 &&
    signal.subjectPersonIds[0] === signal.contactId &&
    signal.validTo === null &&
    signal.supersededBy === null
  );
}

type GiftArrivalEvidence = Omit<GiftArrivalSignal, 'id' | 'subjectPersonIds' | 'contactId'>;

export function prepareGiftArrivalEvidence(
  row: Partial<Records['emailIngest']>,
  body: string,
  sourceId: string,
  ownerEmail: string | undefined,
): GiftArrivalEvidence | null {
  const {
    agentId,
    id: ingestId,
    mailbox,
    fromEmail,
    providerMessageId,
    providerThreadId,
    sourceMessageId,
    providerReceivedAt,
    emailContentProvenance: provenance,
  } = row;
  if (
    !ownerEmail ||
    row.ingestMode !== 'direct' ||
    !row.authenticated ||
    row.contentTrust !== 'owner' ||
    fromEmail !== ownerEmail ||
    !agentId ||
    !ingestId ||
    !mailbox ||
    !sourceId ||
    !providerMessageId ||
    !providerThreadId ||
    !sourceMessageId ||
    row.channelMessageId !== `gmail:${providerMessageId}` ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(+providerReceivedAt) ||
    !provenance ||
    provenance.hasExternalOrUnknown
  )
    return null;
  const lines = completeSenderLines(body, provenance);
  const evidence = lines.length === 1 ? lines[0] : undefined;
  const parsed = evidence && evidence.length <= 400 ? parseArrivalLine(evidence) : null;
  if (!parsed || !evidence || parsed.contactEmail === ownerEmail) return null;
  return {
    version: 1,
    kind: 'gift-arrival',
    agentId,
    sourceRefs: [{ kind: 'email', id: sourceId }],
    at: `${parsed.arrivalDate}T00:00:00.000Z`,
    validFrom: providerReceivedAt.toISOString(),
    validTo: null,
    supersededBy: null,
    mailbox,
    issuer: ownerEmail,
    ingestId,
    providerMessageId,
    providerThreadId,
    sourceMessageId,
    evidence,
    ...parsed,
  };
}

export function bindGiftArrivalContact(evidence: GiftArrivalEvidence, contactId: string) {
  const fields = giftArrivalFieldsSchema.safeParse({ ...evidence, contactId });
  if (!fields.success) return null;
  const signal: GiftArrivalSignal = {
    ...evidence,
    id: '',
    contactId,
    subjectPersonIds: [contactId],
  };
  signal.id = giftArrivalSignalId(signal);
  return signal;
}

const giftArrivalFieldsSchema = z.object(giftArrivalFields);

export function confirmedGiftContact(
  contacts: ReadonlyArray<
    Pick<Records['contacts'], 'id' | 'name' | 'emails' | 'identityAuthority'>
  >,
  email: string,
) {
  const matches = contacts.filter((contact) =>
    contact.emails.some((address) => address.trim().toLowerCase() === email),
  );
  const [match] = matches;
  return matches.length === 1 && match?.identityAuthority === 'owner' && match.name.trim()
    ? match
    : null;
}
