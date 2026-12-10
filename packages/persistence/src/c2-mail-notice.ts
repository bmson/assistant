import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appointmentRescheduleMail } from './appointment-reschedule-mail.js';
import { completeSenderLines } from './email-provenance-text.js';
import type { Records } from './records.js';
import type { SignalFields } from './signals.js';

const referencePattern = '([A-Z0-9][A-Z0-9-]{2,39})';
const dayPattern = '(\\d{4}-\\d{2}-\\d{2})';
const timePattern = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:Z|[+-]\\d{2}:\\d{2}))';
const appointmentTypes = ['medical', 'dental', 'vehicle'] as const;
const schoolTypes = ['early-dismissal', 'closure', 'break'] as const;
const appointment = new RegExp(
  `^(Medical|Dental|Vehicle) appointment ${referencePattern} is confirmed for ${timePattern}\\.$`,
  'iu',
);
const statement = new RegExp(
  `^Statement ${referencePattern} dated ${dayPattern} has a balance of (USD) (\\d{1,7})(?:\\.(\\d{2}))?\\.$`,
  'iu',
);
const pickup = new RegExp(
  `^School notice ${referencePattern}: early dismissal on ${dayPattern} at ${timePattern}\\.$`,
  'iu',
);
const closure = new RegExp(
  `^School notice ${referencePattern}: school is closed on ${dayPattern}\\.$`,
  'iu',
);
const schoolBreak = new RegExp(
  `^School notice ${referencePattern}: school break from ${dayPattern} through ${dayPattern}\\.$`,
  'iu',
);
const appointmentChange = /^(Medical|Dental|Vehicle) appointment update:$/iu;
const withdrawal = new RegExp(
  `^(Statement|Medical appointment|Dental appointment|Vehicle appointment|School notice) ${referencePattern} (?:is cancelled|is canceled|has been withdrawn)\\.$`,
  'iu',
);
const rfcId = z.string().regex(/^<[^<>\s]{1,254}>$/u);
const instant = z.iso.datetime({ offset: true });
const hashId = z.string().regex(/^[a-f0-9]{64}$/u);

const dataSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('statement'),
      statementDate: z.iso.date(),
      balanceMinor: z.number().int().nonnegative().max(999_999_999),
      currency: z.literal('USD'),
    })
    .strict(),
  z
    .object({
      type: z.literal('appointment'),
      subtype: z.enum(appointmentTypes),
      startsAt: instant,
    })
    .strict(),
  z
    .object({
      type: z.literal('school-notice'),
      subtype: z.enum(schoolTypes),
      startDate: z.iso.date(),
      endDate: z.iso.date(),
      pickupAt: instant.nullable(),
    })
    .strict(),
]);

type NoticeData = z.infer<typeof dataSchema>;
type NoticeType = NoticeData['type'];

export const c2MailNoticeFields = {
  kind: z.enum(['statement', 'appointment', 'school-notice']),
  noticeIdentity: hashId,
  reference: z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/u),
  issuer: z.email(),
  mailbox: z.email(),
  threadId: z.string().min(1).max(256),
  sourceMessageId: rfcId,
  inReplyTo: rfcId.nullable(),
  status: z.enum(['active', 'withdrawn']),
  evidence: z.array(z.string().min(1).max(400)).min(1).max(4),
  notice: dataSchema,
  replaces: hashId.nullable(),
};
export type C2MailNotice = SignalFields & z.infer<z.ZodObject<typeof c2MailNoticeFields>>;
export type C2MailAdmission = {
  inReplyTo: string | null;
  schoolAuthorized: boolean;
};

type Observation = {
  kind: NoticeType;
  reference: string;
  notice: NoticeData | null;
  evidence: string[];
  previousAppointment?: string | undefined;
  subtype?: string | undefined;
};

function parseObservation(lines: string[], received: Date): Observation | null {
  const [line, ...rest] = lines;
  if (!line || lines.length > 4 || lines.some((item) => item.length > 400)) return null;
  const header = appointmentChange.exec(line)?.[1]?.toLowerCase();
  if (header) {
    const result = appointmentRescheduleMail(rest.join('\n'), received);
    const subtype = z.enum(appointmentTypes).safeParse(header);
    if (!result || !subtype.success) return null;
    return {
      kind: 'appointment',
      reference: result.reference,
      evidence: lines,
      previousAppointment: result.previous.toISOString(),
      notice: { type: 'appointment', subtype: subtype.data, startsAt: result.next.toISOString() },
    };
  }
  if (rest.length) return null;
  const removed = withdrawal.exec(line);
  if (removed?.[1] && removed[2]) {
    const subject = removed[1].toLowerCase();
    const subtype = subject.endsWith(' appointment') ? subject.split(' ')[0] : undefined;
    const kind = subtype ? 'appointment' : subject === 'statement' ? 'statement' : 'school-notice';
    return { kind, reference: removed[2], evidence: lines, notice: null, subtype };
  }
  const bill = statement.exec(line);
  if (bill?.[1] && bill[2] && bill[4]) {
    const balanceMinor = Number(bill[4]) * 100 + Number(bill[5] ?? 0);
    return {
      kind: 'statement',
      reference: bill[1],
      evidence: lines,
      notice: { type: 'statement', statementDate: bill[2], balanceMinor, currency: 'USD' },
    };
  }
  const booking = appointment.exec(line);
  if (booking?.[2] && booking[3]) {
    const subtype = z.enum(appointmentTypes).safeParse(booking[1]?.toLowerCase());
    // Initial confirmations must name a future appointment, as in C3.
    if (!subtype.success || !(Date.parse(booking[3]) > +received)) return null;
    return {
      kind: 'appointment',
      reference: booking[2],
      evidence: lines,
      notice: { type: 'appointment', subtype: subtype.data, startsAt: booking[3] },
    };
  }
  const early = pickup.exec(line);
  const closed = closure.exec(line);
  const vacation = schoolBreak.exec(line);
  const school = early ?? closed ?? vacation;
  if (!school?.[1] || !school[2]) return null;
  return {
    kind: 'school-notice',
    reference: school[1],
    evidence: lines,
    notice: {
      type: 'school-notice',
      subtype: early ? 'early-dismissal' : closed ? 'closure' : 'break',
      startDate: school[2],
      endDate: vacation?.[3] ?? school[2],
      pickupAt: early?.[3] ?? null,
    },
  };
}

const hash = (values: string[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
function identity(
  input: Pick<C2MailNotice, 'agentId' | 'mailbox' | 'issuer' | 'threadId' | 'kind' | 'reference'>,
) {
  return hash([
    input.agentId,
    input.mailbox,
    input.issuer,
    input.threadId,
    input.kind,
    input.reference,
  ]);
}

export function c2MailNoticeId(signal: C2MailNotice) {
  return hash([
    signal.noticeIdentity,
    signal.replaces === null ? 'initial' : signal.sourceMessageId,
  ]);
}

function noticeAt(notice: NoticeData): string {
  if (notice.type === 'appointment') return new Date(notice.startsAt).toISOString();
  return `${notice.type === 'statement' ? notice.statementDate : notice.startDate}T00:00:00.000Z`;
}

function validData(notice: NoticeData) {
  if (notice.type === 'appointment') return Number.isFinite(Date.parse(notice.startsAt));
  if (notice.type !== 'school-notice') return true;
  return (
    notice.startDate <= notice.endDate &&
    (notice.subtype === 'early-dismissal'
      ? notice.startDate === notice.endDate && notice.pickupAt?.slice(0, 10) === notice.startDate
      : notice.pickupAt === null)
  );
}

export function validC2MailNotice(signal: C2MailNotice) {
  return (
    signal.kind === signal.notice.type &&
    validData(signal.notice) &&
    signal.noticeIdentity === identity(signal) &&
    signal.at === noticeAt(signal.notice) &&
    signal.subjectPersonIds.length === 1 &&
    signal.subjectPersonIds[0] === signal.agentId &&
    (signal.replaces === null) === (signal.inReplyTo === null) &&
    (signal.status === 'active' || signal.replaces !== null)
  );
}

export function prepareC2MailNotice(
  row: Partial<Records['emailIngest']>,
  body: string,
  sourceId: string,
  admission: C2MailAdmission | undefined,
) {
  const {
    agentId,
    mailbox,
    fromEmail,
    providerThreadId,
    sourceMessageId,
    providerReceivedAt,
    emailContentProvenance,
  } = row;
  if (
    !admission ||
    row.ingestMode !== 'direct' ||
    !row.authenticated ||
    !agentId ||
    !mailbox ||
    !fromEmail ||
    !providerThreadId ||
    !sourceMessageId ||
    providerThreadId.length > 256 ||
    !sourceId ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(+providerReceivedAt) ||
    !emailContentProvenance ||
    !rfcId.safeParse(sourceMessageId).success ||
    !z.email().safeParse(mailbox).success ||
    !z.email().safeParse(fromEmail).success
  )
    return null;
  const observation = parseObservation(
    completeSenderLines(body, emailContentProvenance),
    providerReceivedAt,
  );
  if (
    !observation ||
    (observation.kind === 'school-notice'
      ? !admission.schoolAuthorized
      : row.contentTrust !== 'owner' && row.contentTrust !== 'known')
  )
    return null;
  if (
    observation.notice &&
    (!dataSchema.safeParse(observation.notice).success || !validData(observation.notice))
  )
    return null;
  const candidate = {
    agentId,
    mailbox: mailbox.toLowerCase(),
    issuer: fromEmail.toLowerCase(),
    threadId: providerThreadId,
    kind: observation.kind,
    reference: observation.reference.toUpperCase(),
  };
  return {
    ...candidate,
    noticeIdentity: identity(candidate),
    sourceId,
    sourceMessageId,
    inReplyTo: admission.inReplyTo,
    validFrom: providerReceivedAt.toISOString(),
    observation,
  };
}

export function isC2MailNoticeKind(kind: string): kind is NoticeType {
  return kind === 'statement' || kind === 'appointment' || kind === 'school-notice';
}

export function isC2MailNoticeReplacement(prior: C2MailNotice, next: C2MailNotice) {
  return (
    prior.status === 'active' &&
    next.noticeIdentity === prior.noticeIdentity &&
    prior.sourceMessageId === next.inReplyTo &&
    prior.validFrom < next.validFrom &&
    prior.sourceMessageId !== next.sourceMessageId &&
    next.replaces === prior.id &&
    (next.status !== 'withdrawn' || JSON.stringify(next.notice) === JSON.stringify(prior.notice))
  );
}

export function planC2MailNotice(
  candidate: NonNullable<ReturnType<typeof prepareC2MailNotice>>,
  history: readonly C2MailNotice[],
) {
  const { observation, sourceId, ...source } = candidate;
  if (
    history.some(
      (fact) =>
        fact.sourceMessageId === source.sourceMessageId || fact.sourceRefs[0].id === sourceId,
    )
  )
    return null;
  const versions = history.filter((fact) => fact.noticeIdentity === source.noticeIdentity);
  const current = versions.filter((fact) => fact.validTo === null);
  const prior = current.length === 1 ? current[0] : undefined;
  if (history.length && (!prior || !source.inReplyTo)) return null;
  if (
    !history.length &&
    (source.inReplyTo || !observation.notice || observation.previousAppointment)
  )
    return null;
  const notice = observation.notice ?? prior?.notice;
  if (
    !notice ||
    (prior?.notice.type === 'appointment' &&
      (notice.type !== 'appointment' ||
        notice.subtype !== prior.notice.subtype ||
        (observation.subtype !== undefined && observation.subtype !== notice.subtype) ||
        (observation.notice && observation.previousAppointment !== noticeAt(prior.notice)))) ||
    (prior?.notice.type === 'school-notice' &&
      observation.notice &&
      notice.type === 'school-notice' &&
      prior.notice.subtype !== notice.subtype)
  )
    return null;
  const next: C2MailNotice = {
    ...source,
    version: 1,
    id: '',
    notice,
    at: noticeAt(notice),
    subjectPersonIds: [source.agentId],
    sourceRefs: [{ kind: 'email', id: sourceId }],
    status: observation.notice ? 'active' : 'withdrawn',
    evidence: observation.evidence,
    validTo: null,
    supersededBy: null,
    replaces: prior?.id ?? null,
  };
  if (prior && !isC2MailNoticeReplacement(prior, next)) return null;
  next.id = c2MailNoticeId(next);
  return {
    next,
    close: prior ? { ...prior, validTo: next.validFrom, supersededBy: next.id } : null,
  };
}
