import { createHash } from 'node:crypto';
import { z } from 'zod';
import { completeSenderLines } from './email-provenance-text.js';
import type { Records } from './records.js';
import type { Signal, SignalFields } from './signals.js';

const form = "([\\p{L}\\p{N}][\\p{L}\\p{N} &'-]{0,79} form)";
const day = '(\\d{4}-\\d{2}-\\d{2})';
const formats = [
  new RegExp(`^(?:Please )?submit the ${form} by ${day}\\.$`, 'iu'),
  new RegExp(`^The ${form} is due (?:on |by )?${day}\\.$`, 'iu'),
  new RegExp(`^The ${form} deadline has been corrected to ${day}\\.$`, 'iu'),
  new RegExp(`^The ${form} deadline has been withdrawn\\.$`, 'iu'),
];
const rfcId = z.string().regex(/^<[^<>\s]{1,254}>$/u);
const identity = z.string().regex(/^[a-f0-9]{64}$/u);
const status = z.enum(['active', 'withdrawn', 'uncertain']);
export const schoolDeadlineFields = {
  kind: z.literal('school-form-deadline'),
  formIdentity: identity,
  formName: z.string().min(1).max(90),
  cutoffDate: z.iso.date(),
  status,
  action: z.enum(['initial', 'correction', 'withdrawal', 'uncertain']),
  dateEvidence: z.string().min(1).max(250),
  authority: z.enum(['school-dkim', 'owner']),
  mailbox: z.email(),
  issuer: z.email(),
  ingestId: z.string().min(1),
  providerMessageId: z.string().min(1).max(256),
  providerThreadId: z.string().min(1).max(256),
  sourceMessageId: rfcId,
  inReplyTo: rfcId.nullable(),
  replaces: identity.nullable(),
};

export type SchoolDeadlineSignal = SignalFields & z.infer<z.ZodObject<typeof schoolDeadlineFields>>;
export type SchoolDeadlineAdmission = {
  authority: SchoolDeadlineSignal['authority'];
  inReplyTo: string | null;
};

function formKey(formName: string) {
  return formName.replace(/\s+/gu, ' ').toLowerCase();
}

function hash(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function formIdentity(
  signal: Pick<
    SchoolDeadlineSignal,
    'agentId' | 'mailbox' | 'issuer' | 'providerThreadId' | 'formName'
  >,
) {
  return hash([
    signal.agentId,
    signal.mailbox,
    signal.issuer,
    signal.providerThreadId,
    formKey(signal.formName),
  ]);
}

export function schoolDeadlineId(signal: SchoolDeadlineSignal) {
  return hash([
    signal.kind,
    signal.formIdentity,
    signal.replaces ? signal.providerMessageId : 'initial',
  ]);
}

function cutoffKey(cutoff: string) {
  return `${cutoff}T00:00:00.000Z`;
}

export function validSchoolDeadline(signal: SchoolDeadlineSignal) {
  return (
    signal.formIdentity === formIdentity(signal) &&
    signal.at === cutoffKey(signal.cutoffDate) &&
    signal.subjectPersonIds.length === 1 &&
    signal.subjectPersonIds[0] === signal.agentId &&
    (signal.action === 'initial') === (signal.replaces === null) &&
    (signal.replaces === null) === (signal.inReplyTo === null) &&
    (signal.action === 'withdrawal'
      ? 'withdrawn'
      : signal.action === 'uncertain'
        ? 'uncertain'
        : 'active') === signal.status
  );
}

/** Derive only from full sender-authored lines bound to the admitted source. */
export function prepareSchoolDeadline(
  row: Partial<Records['emailIngest']>,
  text: string,
  sourceId: string,
  admission: SchoolDeadlineAdmission | undefined,
) {
  const {
    agentId,
    id: ingestId,
    mailbox,
    fromEmail,
    providerMessageId,
    providerThreadId,
    sourceMessageId,
    providerReceivedAt,
    emailContentProvenance,
  } = row;
  if (
    !admission ||
    row.ingestMode !== 'direct' ||
    row.authenticated !== true ||
    !agentId ||
    !ingestId ||
    !mailbox ||
    !fromEmail ||
    !sourceId ||
    !providerMessageId ||
    !providerThreadId ||
    !sourceMessageId ||
    providerMessageId.length > 256 ||
    providerThreadId.length > 256 ||
    row.channelMessageId !== `gmail:${providerMessageId}` ||
    !rfcId.safeParse(sourceMessageId).success ||
    (admission.inReplyTo !== null && !rfcId.safeParse(admission.inReplyTo).success) ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(providerReceivedAt.getTime()) ||
    !emailContentProvenance ||
    !z.email().safeParse(mailbox).success ||
    !z.email().safeParse(fromEmail).success ||
    (admission.authority === 'owner' && row.contentTrust !== 'owner')
  )
    return null;

  const lines = completeSenderLines(text, emailContentProvenance);
  const matches = lines.flatMap((line) =>
    formats.flatMap((pattern, index) => {
      const match = pattern.exec(line);
      return match?.[1] ? [{ formName: match[1], cutoff: match[2], line, index }] : [];
    }),
  );
  const [first] = matches;
  if (!first || matches.some((item) => formKey(item.formName) !== formKey(first.formName)))
    return null;
  const conflicting = matches.some(
    (item) =>
      item.cutoff !== first.cutoff ||
      (item.index >= 2 && item.index !== first.index) ||
      (first.index >= 2 && item.index !== first.index),
  );
  const linked = admission.inReplyTo !== null;
  if (
    !linked &&
    (first.index >= 2 || conflicting || !lines.some((line) => /\bschool\b/iu.test(line)))
  )
    return null;
  if (linked && first.index < 2 && !conflicting) return null;
  const action = conflicting
    ? 'uncertain'
    : first.index === 3
      ? 'withdrawal'
      : linked
        ? 'correction'
        : 'initial';
  const cutoffDate =
    first.cutoff && z.iso.date().safeParse(first.cutoff).success ? first.cutoff : null;
  if ((action === 'initial' || action === 'correction') && !cutoffDate) return null;

  const issuer = fromEmail.toLowerCase();
  const ownerMailbox = mailbox.toLowerCase();
  return {
    agentId,
    ingestId,
    sourceId,
    formName: first.formName,
    cutoffDate,
    formIdentity: formIdentity({
      agentId,
      mailbox: ownerMailbox,
      issuer,
      providerThreadId,
      formName: first.formName,
    }),
    action,
    dateEvidence: first.line,
    authority: admission.authority,
    mailbox: ownerMailbox,
    issuer,
    providerMessageId,
    providerThreadId,
    sourceMessageId,
    inReplyTo: admission.inReplyTo,
    validFrom: providerReceivedAt.toISOString(),
  } as const;
}

export function isSchoolDeadlineReplacement(
  prior: SchoolDeadlineSignal,
  next: SchoolDeadlineSignal,
) {
  return (
    prior.agentId === next.agentId &&
    prior.formIdentity === next.formIdentity &&
    prior.sourceMessageId === next.inReplyTo &&
    prior.status !== 'withdrawn' &&
    prior.id === next.replaces &&
    prior.validFrom < next.validFrom &&
    prior.sourceRefs[0].id !== next.sourceRefs[0].id &&
    (next.status === 'active' || next.cutoffDate === prior.cutoffDate)
  );
}

export function planSchoolDeadlineAdmission(
  input: NonNullable<ReturnType<typeof prepareSchoolDeadline>>,
  history: readonly Signal[],
) {
  const current = history.filter((item) => item.validTo === null);
  if (current.length > 1) throw new Error('School form has multiple current signals');
  const prior = current[0];
  if (prior && prior.kind !== 'school-form-deadline')
    throw new Error('Invalid school form history');
  if (history.some((item) => item.sourceRefs[0].id === input.sourceId)) return null;
  if ((input.action === 'initial') !== (prior === undefined)) return null;
  const { sourceId, ...fields } = input;
  const cutoffDate =
    input.action === 'initial' || input.action === 'correction'
      ? input.cutoffDate
      : prior?.cutoffDate;
  if (!cutoffDate) return null;
  const signal: SchoolDeadlineSignal = {
    ...fields,
    cutoffDate,
    id: '',
    version: 1,
    kind: 'school-form-deadline',
    status:
      input.action === 'withdrawal'
        ? 'withdrawn'
        : input.action === 'uncertain'
          ? 'uncertain'
          : 'active',
    at: cutoffKey(cutoffDate),
    subjectPersonIds: [input.agentId],
    sourceRefs: [{ kind: 'email', id: sourceId }],
    validTo: null,
    supersededBy: null,
    replaces: prior?.id ?? null,
  };
  if (prior && !isSchoolDeadlineReplacement(prior, signal)) return null;
  const next = { ...signal, id: schoolDeadlineId(signal) };
  return {
    next,
    close: prior ? { ...prior, validTo: next.validFrom, supersededBy: next.id } : null,
  };
}

export function admittedSchoolDeadlineDate(signal: SchoolDeadlineSignal | undefined) {
  return signal?.status === 'active'
    ? [
        {
          kind: 'school-notice',
          noticeType: 'form-deadline',
          formName: signal.formName,
          iso: signal.cutoffDate,
          precision: 'date',
          what: 'School form deadline',
          dateEvidence: signal.dateEvidence,
        },
      ]
    : [];
}
