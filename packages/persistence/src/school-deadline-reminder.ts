import { createHash } from 'node:crypto';

import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { emailIngestReadable } from './email-ingest-readiness.js';
import { completeSenderLines } from './email-provenance-text.js';
import { isValidEmailContentProvenanceSnapshot } from './email-sync.js';
import { ownerLocalDay } from './nudge-policy.js';
import type { Records } from './records.js';

import {
  admittedSchoolDeadlineDate,
  prepareSchoolDeadline,
  type SchoolDeadlineSignal,
} from './school-form-deadline.js';
import { extractSchoolFormDeadline, type SchoolFormDeadline } from './school-form-extraction.js';

/** Only the existing recent-mail window participates in the first briefing slice. */
export const SCHOOL_DEADLINE_MAIL_LIMIT = 2_000;
export const SCHOOL_DEADLINE_DAY_LIMIT = 32;
export const EVENING_SCHOOL_DEADLINE_LIMIT = 4;
export const SCHOOL_DEADLINE_THREAD_LIMIT = 64;

type Ingest = Pick<
  Records['emailIngest'],
  | 'id'
  | 'agentId'
  | 'createdAt'
  | 'dates'
  | 'ingestMode'
  | 'authenticated'
  | 'contentTrust'
  | 'admittedSourceKind'
  | 'admittedSourceId'
  | 'messagePersisted'
  | 'conversationId'
  | 'channelMessageId'
  | 'providerMessageId'
  | 'providerThreadId'
  | 'providerReceivedAt'
  | 'sourceMessageId'
  | 'emailContentProvenance'
  | 'pipelineStage'
  | 'scoreStatus'
  | 'scoreOutcome'
  | 'fromEmail'
  | 'mailbox'
  | 'obligationVersion'
  | 'obligationStatus'
  | 'obligationDecision'
  | 'obligationSnoozedUntil'
>;
type CanonicalMail = Pick<
  Records['messages'],
  'id' | 'conversationId' | 'channelMessageId' | 'text' | 'role' | 'origin' | 'hiddenAt'
>;

export interface SchoolDeadlineCandidate {
  /** Typed C2 provenance for the Firestore owner audit. */
  ownerAuditSource?: { id: string; formIdentity: string; validFrom: string };
  cutoff: SchoolFormDeadline;
  ingestId: string;
  channelMessageId: string;
  messageId: string;
  conversationId: string;
  providerMessageId: string;
  sender: string;
  mailbox: string | null;
  threadId: string | null;
  receivedAt: Date;
  admittedAt: Date;
  revision: number;
  bodyHash: string;
  cleared: boolean;
  snoozedUntil: Date | null;
}

export interface SchoolDeadlineEvidence {
  candidates: SchoolDeadlineCandidate[];
  blockedForms: Set<string>;
}

export interface SchoolDeadlinePublication {
  preference: SchoolDeadlinePreference;
  since?: Date;
  cutoffDate: string;
  slot?: 'evening';
  ownerTimeZone: string;
  ownerDay: string;
  items: readonly SchoolDeadlineCandidate[];
}

export function hasSchoolFormDeadline(dates: unknown): boolean {
  return (
    Array.isArray(dates) &&
    dates.some((date) => date?.kind === 'school-notice' && date.noticeType === 'form-deadline')
  );
}

/** The canonical message has already been checked to belong to the requesting owner. */
function formKey(mailbox: string | null, sender: string, name: string) {
  return JSON.stringify([mailbox, sender.trim().toLowerCase(), name.toLowerCase()]);
}

export function collectSchoolDeadlineEvidence(
  rows: readonly { row: Ingest; message: CanonicalMail | undefined }[],
  ownerId: string,
  admitted: ReadonlyMap<string, SchoolDeadlineSignal> = new Map(),
): SchoolDeadlineEvidence {
  const candidates: SchoolDeadlineCandidate[] = [];
  const blockedForms = new Set<string>();
  for (const { row, message } of rows) {
    const candidate = schoolDeadlineFromMail(row, message, ownerId, admitted.get(row.id));
    if (candidate) candidates.push(candidate);
    else if (
      !admitted.has(row.id) &&
      row.agentId === ownerId &&
      row.ingestMode === 'direct' &&
      row.authenticated &&
      (row.contentTrust === 'known' || row.contentTrust === 'owner') &&
      row.admittedSourceKind === 'message' &&
      row.admittedSourceId &&
      Array.isArray(row.dates)
    ) {
      for (const date of row.dates) {
        if (hasSchoolFormDeadline([date]) && typeof date.formName === 'string')
          blockedForms.add(formKey(row.mailbox, row.fromEmail, date.formName));
      }
    }
  }
  return { candidates, blockedForms };
}

export function finishSchoolDeadlineLookup(
  evidence: SchoolDeadlineEvidence,
  threads: ReadonlyMap<string, readonly Ingest[] | null>,
  now: Date,
) {
  const names = new Map(
    evidence.candidates.map((item) => [item.ingestId, item.cutoff.formName.toLowerCase()]),
  );
  for (const source of evidence.candidates) {
    if (!source.threadId || !threads.has(source.threadId)) continue;
    const thread = threads.get(source.threadId);
    if (
      !thread ||
      thread.some((row) => {
        if (
          row.mailbox !== source.mailbox ||
          row.fromEmail.trim().toLowerCase() !== source.sender ||
          !row.authenticated ||
          row.ingestMode !== 'direct' ||
          (row.contentTrust !== 'known' && row.contentTrust !== 'owner') ||
          !row.admittedSourceId ||
          !emailIngestReadable(row) ||
          !(row.providerReceivedAt instanceof Date) ||
          row.providerReceivedAt > now ||
          row.createdAt > now ||
          row.id === source.ingestId ||
          row.providerReceivedAt < source.receivedAt
        )
          return false;
        // A newer authoritative message without a verifiable statement for this
        // form can invalidate the old instructions without providing a new date.
        return names.get(row.id) !== names.get(source.ingestId);
      })
    )
      evidence.blockedForms.add(formKey(source.mailbox, source.sender, source.cutoff.formName));
  }
  return evidence;
}

function schoolDeadlineFromMail(
  row: Ingest,
  message: CanonicalMail | undefined,
  ownerId: string,
  signal?: SchoolDeadlineSignal,
): SchoolDeadlineCandidate | null {
  const provenance = row.emailContentProvenance;
  if (
    row.agentId !== ownerId ||
    !emailIngestReadable(row) ||
    row.ingestMode !== 'direct' ||
    !row.authenticated ||
    (row.contentTrust !== 'known' && row.contentTrust !== 'owner') ||
    row.admittedSourceKind !== 'message' ||
    !row.messagePersisted ||
    !row.providerMessageId ||
    !(row.providerReceivedAt instanceof Date) ||
    !(row.createdAt instanceof Date) ||
    row.channelMessageId !== `gmail:${row.providerMessageId}` ||
    !message ||
    message.role !== 'user' ||
    message.hiddenAt ||
    !['owner', 'known_contact'].includes(message.origin) ||
    message.id !== row.admittedSourceId ||
    message.conversationId !== row.conversationId ||
    message.channelMessageId !== row.channelMessageId ||
    !isValidEmailContentProvenanceSnapshot(provenance) ||
    provenance.mode !== 'direct' ||
    !provenance.authenticated
  )
    return null;
  const cutoff = signal
    ? authenticatedCutoff(row, message, signal)
    : extractSchoolFormDeadline(completeSenderLines(message.text, provenance));
  const stored = Array.isArray(row.dates)
    ? row.dates.filter(
        (item) => item?.kind === 'school-notice' && item.noticeType === 'form-deadline',
      )
    : [];
  if (!cutoff || stored.length !== 1 || !isDeepStrictEqual(stored[0], cutoff)) return null;
  return {
    cutoff,
    ...(signal?.authority === 'owner' && row.contentTrust === 'owner' && message.origin === 'owner'
      ? {
          ownerAuditSource: {
            id: signal.id,
            formIdentity: signal.formIdentity,
            validFrom: signal.validFrom,
          },
        }
      : {}),
    ingestId: row.id,
    channelMessageId: row.channelMessageId,
    messageId: message.id,
    conversationId: message.conversationId,
    providerMessageId: row.providerMessageId,
    sender: row.fromEmail.trim().toLowerCase(),
    mailbox: row.mailbox,
    threadId: row.providerThreadId,
    receivedAt: row.providerReceivedAt,
    admittedAt: row.createdAt,
    revision: row.obligationVersion,
    bodyHash: provenance.bodyHash,
    cleared: row.obligationStatus === 'resolved' || row.obligationDecision === 'resolve',
    snoozedUntil: row.obligationSnoozedUntil,
  };
}

function authenticatedCutoff(row: Ingest, message: CanonicalMail, signal: SchoolDeadlineSignal) {
  if (
    signal.validTo !== null ||
    signal.status !== 'active' ||
    signal.sourceRefs[0].id !== message.id
  )
    return null;
  const proof = prepareSchoolDeadline(row, message.text, message.id, {
    authority: signal.authority,
    inReplyTo: signal.inReplyTo,
  });
  if (
    !proof ||
    proof.formIdentity !== signal.formIdentity ||
    proof.action !== signal.action ||
    proof.cutoffDate !== signal.cutoffDate ||
    proof.dateEvidence !== signal.dateEvidence ||
    proof.validFrom !== signal.validFrom ||
    proof.sourceMessageId !== signal.sourceMessageId ||
    proof.providerMessageId !== signal.providerMessageId
  )
    return null;
  return admittedSchoolDeadlineDate(signal)[0] as SchoolFormDeadline | undefined;
}

export function schoolDeadlineDay(ownerTimeZone: string, now: Date, leadDays = 2): string {
  const day = new Date(`${ownerLocalDay(ownerTimeZone, now)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + leadDays);
  return day.toISOString().slice(0, 10);
}

export function schoolDeadlinesDue(
  evidence: SchoolDeadlineEvidence,
  ownerTimeZone: string,
  now: Date,
): SchoolDeadlineCandidate[] {
  const due = schoolDeadlineDay(ownerTimeZone, now);
  return currentSchoolDeadlineCandidates(evidence, now).filter(({ cutoff }) => cutoff.iso === due);
}

export function currentSchoolDeadlineCandidates(
  evidence: SchoolDeadlineEvidence,
  now: Date,
  options: { includeSnoozed?: boolean } = {},
): SchoolDeadlineCandidate[] {
  const byForm = new Map<string, SchoolDeadlineCandidate[]>();
  for (const candidate of evidence.candidates) {
    const key = formKey(candidate.mailbox, candidate.sender, candidate.cutoff.formName);
    if (candidate.admittedAt > now || candidate.receivedAt > now || evidence.blockedForms.has(key))
      continue;
    const group = byForm.get(key) ?? [];
    group.push(candidate);
    byForm.set(key, group);
  }
  const result: SchoolDeadlineCandidate[] = [];
  for (const form of byForm.values()) {
    form.sort(
      (a, b) => Number(b.receivedAt) - Number(a.receivedAt) || a.ingestId.localeCompare(b.ingestId),
    );
    const latest = form[0];
    if (!latest) continue;
    // Only a strictly newer message in the same thread can replace an older
    // cutoff. Disagreement across threads or at the same revision stays quiet.
    const contenders = form.filter(
      (record) =>
        record.threadId === null ||
        record.threadId !== latest.threadId ||
        +record.receivedAt >= +latest.receivedAt,
    );
    if (
      contenders.some(
        (record) =>
          record.cutoff.iso !== latest.cutoff.iso ||
          record.cleared ||
          (!options.includeSnoozed && record.snoozedUntil && record.snoozedUntil > now),
      )
    )
      continue;
    result.push(latest);
  }
  return result;
}

export function inactiveSchoolDeadlineIds(
  batch: SchoolDeadlinePublication,
  evidence: SchoolDeadlineEvidence,
  ownerZone: unknown,
  at: Date,
) {
  const current =
    ownerZone === batch.ownerTimeZone &&
    ownerLocalDay(batch.ownerTimeZone, at) === batch.ownerDay &&
    schoolDeadlineDay(batch.ownerTimeZone, at, batch.slot === 'evening' ? 1 : 2) ===
      batch.cutoffDate
      ? currentSchoolDeadlineCandidates(evidence, at).filter(
          ({ cutoff }) => cutoff.iso === batch.cutoffDate,
        )
      : [];
  return batch.items
    .filter((old) => !current.some((item) => isDeepStrictEqual(item, old)))
    .map(({ ingestId }) => ingestId);
}

export interface SchoolDeadlinePreference {
  scheduleId: string;
  revision: string;
  scheduleEnabled: boolean;
}

export function readSchoolDeadlinePreference(
  schedule:
    | {
        id: string;
        taskTemplate: unknown;
        enabled: boolean;
      }
    | undefined,
): SchoolDeadlinePreference | null {
  const template = schedule?.taskTemplate as {
    job?: unknown;
    schoolDeadlineRevision?: unknown;
  } | null;
  if (
    !schedule ||
    template?.job !== 'briefing.compose' ||
    typeof template.schoolDeadlineRevision !== 'string' ||
    !z.uuid().safeParse(template.schoolDeadlineRevision).success
  )
    return null;
  return {
    scheduleId: schedule.id,
    revision: template.schoolDeadlineRevision,
    scheduleEnabled: schedule.enabled,
  };
}

export function isEveningSchoolDeadlineKey(key: unknown): key is string {
  return typeof key === 'string' && /^school-form-deadline:evening:[a-f0-9]{64}$/u.test(key);
}

export function schoolDeadlineMomentKey(item: SchoolDeadlineCandidate, slot?: 'evening') {
  const prefix = slot === 'evening' ? 'school-form-deadline:evening' : 'school-form-deadline';
  return `${prefix}:${createHash('sha256')
    .update(
      JSON.stringify([
        item.mailbox,
        item.sender,
        item.cutoff.formName.toLowerCase(),
        item.cutoff.iso,
      ]),
    )
    .digest('hex')}`;
}
