import { createHash } from 'node:crypto';
import { z } from 'zod';
import { giftLocalDay } from './birthday-gift-idea.js';
import type { GiftArrivalSignal } from './gift-arrival-email.js';
import type { Records } from './records.js';

const dayMs = 86_400_000;
export const giftThankYouPartType = 'data-gift-thank-you';
export const giftArrivalNoteLimit = 80;
const baseReference = z.object({
  contactId: z.string().uuid(),
  arrival: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
const referenceSchema = z.union([
  baseReference.extend({ memoryId: z.string().uuid() }).strict(),
  baseReference.extend({ emailSignalId: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
]);
export type GiftThankYouReference = z.infer<typeof referenceSchema>;

export function parseGiftThankYouReference(value: unknown) {
  const parsed = referenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function storedGiftThankYouReference(parts: unknown): GiftThankYouReference | null {
  if (!Array.isArray(parts)) return null;
  const matches = parts.filter((part) => part?.type === giftThankYouPartType);
  return matches.length === 1 ? parseGiftThankYouReference(matches[0]?.data) : null;
}

export const giftArrivalSearchStart = (now: Date) => new Date(+now - 5 * dayMs);

export function giftThankYouIsDue(reference: GiftThankYouReference, now: Date, timeZone: string) {
  const current = giftLocalDay(now, timeZone);
  const age = Date.parse(current) - Date.parse(reference.arrival);
  return age >= 0 && age <= 3 * dayMs;
}

const giftThanksDigest = (identity: readonly string[]) =>
  createHash('sha256').update(JSON.stringify(identity)).digest('hex');

export function giftThankYouReceiptKeys(agentId: string, reference: GiftThankYouReference) {
  const sourceKey = 'memoryId' in reference ? reference.memoryId : reference.emailSignalId;
  return [[reference.contactId, reference.arrival], [sourceKey]].map(
    (identity) => `gift-thanks:${agentId}:${giftThanksDigest(identity)}`,
  );
}

export const morningGiftThanksKey = (reference: GiftThankYouReference) =>
  `morning-gift-thanks:${giftThanksDigest([reference.contactId, reference.arrival])}`;

export const giftThankYouPart = (reference: GiftThankYouReference) => ({
  type: giftThankYouPartType,
  data: reference,
});

type ArrivalNote = Pick<
  Records['memories'],
  | 'id'
  | 'agentId'
  | 'subjectContactId'
  | 'content'
  | 'contentHash'
  | 'source'
  | 'domain'
  | 'ownerConfirmed'
  | 'originTrust'
  | 'quarantined'
  | 'supersededById'
  | 'validFrom'
  | 'validUntil'
  | 'expiresAt'
>;

export function readGiftArrivalNote(
  note: ArrivalNote,
  agentId: string,
  name: string,
  now: Date,
  timeZone: string,
) {
  if (
    note.agentId !== agentId ||
    note.source !== 'manual' ||
    note.domain !== 'relationships' ||
    note.ownerConfirmed !== true ||
    note.originTrust !== 'owner' ||
    note.quarantined ||
    note.supersededById ||
    (note.validFrom && note.validFrom > now) ||
    (note.validUntil && note.validUntil <= now) ||
    (note.expiresAt && note.expiresAt <= now) ||
    typeof note.content !== 'string' ||
    note.contentHash !== createHash('sha256').update(note.content).digest('hex')
  )
    return null;

  const match = /^Gift from (.+) arrived on (\d{4}-\d{2}-\d{2})\.$/iu.exec(note.content.trim());
  const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ').toLowerCase();
  if (!match?.[1] || !match[2] || normalize(match[1]) !== normalize(name)) return null;
  const arrival = match[2];
  const date = new Date(arrival);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== arrival) return null;
  const reference = parseGiftThankYouReference({
    memoryId: note.id,
    contactId: note.subjectContactId,
    contentHash: note.contentHash,
    arrival,
  });
  return reference && giftThankYouIsDue(reference, now, timeZone) ? reference : null;
}

export function giftMailThankYouReference(signal: GiftArrivalSignal) {
  return {
    emailSignalId: signal.id,
    contactId: signal.contactId,
    arrival: signal.arrivalDate,
    contentHash: createHash('sha256').update(signal.evidence).digest('hex'),
  };
}

export const sameGiftThankYou = (a: GiftThankYouReference, b: GiftThankYouReference) =>
  ('memoryId' in a
    ? 'memoryId' in b && a.memoryId === b.memoryId
    : 'emailSignalId' in b && a.emailSignalId === b.emailSignalId) &&
  a.contactId === b.contactId &&
  a.arrival === b.arrival &&
  a.contentHash === b.contentHash;
