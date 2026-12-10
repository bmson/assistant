import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { z } from 'zod';
import { DAILY_BRIEFING } from './briefing.js';
import type { Records } from './records.js';

const MAX_PAYLOAD_BYTES = 4096;
const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u);
const instant = z.iso.datetime({ precision: 3 });
const token = /^[A-Za-z0-9_-]+$/u;
const currency = z.string().regex(/^[A-Z]{3}$/u);
const chargeReview = z.strictObject({
  currency,
  thresholdMinor: z.number().int().positive(),
});
type Purchase = { amountMinor: number; currency: string };

export const payrollGrantInput = z.strictObject({
  sourceId: id,
  accountId: id,
  originatorId: id,
  publicKey: z.string().min(1).max(512),
  enabled: z.boolean(),
  chargeReview: chargeReview.optional(),
});

export interface PayrollGrant extends z.infer<typeof payrollGrantInput> {
  audience: string;
  enabledAt: string | null;
}

export const payrollTransaction = z.strictObject({
  version: z.literal(1),
  audience: id,
  sourceId: id,
  accountId: id,
  transactionId: id,
  revision: z.number().int().positive(),
  originatorId: id,
  classification: z.enum(['payroll', 'purchase', 'transfer', 'other']),
  direction: z.enum(['credit', 'debit']),
  status: z.enum(['pending', 'settled', 'reversed']),
  amountMinor: z.number().int().positive(),
  currency,
  observedAt: instant,
  postedAt: instant.nullable(),
});

export const payrollEnvelope = z.strictObject({
  payload: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3)),
  signature: z.string().length(86),
});

export type PayrollTransaction = z.infer<typeof payrollTransaction>;

export interface PayrollObservation {
  id: string;
  audience: string;
  revision: number;
  status: PayrollTransaction['status'];
  payrollCredit: boolean;
  purchase?: Purchase;
  postedAt: string | null;
  observedAt: string;
  fingerprint: string;
}

function hash(values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function decode(value: string): Buffer | null {
  if (!token.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.toString('base64url') === value ? bytes : null;
}

export function payrollPublicKey(pem: string): string | null {
  // createPublicKey can also derive a key from a private PEM. Only accept an
  // explicit public key so a mistaken upload never stores private material.
  if (!pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) return null;
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'ed25519'
      ? key.export({ type: 'spki', format: 'pem' }).toString()
      : null;
  } catch {
    return null;
  }
}

/** Normalize owner-supplied source settings without retaining a private key. */
export function nextPayrollGrant(
  input: unknown,
  current: PayrollGrant | null,
  now: Date,
): PayrollGrant | null {
  const parsed = payrollGrantInput.safeParse(input);
  if (!parsed.success) return null;
  const next = parsed.data;
  const publicKey = payrollPublicKey(next.publicKey);
  if (!publicKey) return null;
  if (
    current &&
    current.enabled === next.enabled &&
    current.sourceId === next.sourceId &&
    current.accountId === next.accountId &&
    current.originatorId === next.originatorId &&
    current.publicKey === publicKey &&
    current.chargeReview?.currency === next.chargeReview?.currency &&
    current.chargeReview?.thresholdMinor === next.chargeReview?.thresholdMinor
  )
    return current;

  return {
    ...next,
    publicKey,
    audience: randomUUID(),
    enabledAt: next.enabled ? now.toISOString() : null,
  };
}

/** Admit only evidence signed by the key selected for this owner and account. */
export function verifyPayrollEnvelope(
  input: unknown,
  grant: PayrollGrant,
  now: Date,
): PayrollObservation | null {
  const envelope = payrollEnvelope.safeParse(input);
  const pem = payrollPublicKey(grant.publicKey);
  if (!grant.enabled || !grant.enabledAt || !pem || !envelope.success) return null;
  const payload = decode(envelope.data.payload);
  const signature = decode(envelope.data.signature);
  if (!payload || payload.length > MAX_PAYLOAD_BYTES || signature?.length !== 64) return null;
  if (!verify(null, payload, pem, signature)) return null;

  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    return null;
  }
  const parsed = payrollTransaction.safeParse(data);
  if (!parsed.success) return null;
  const row = parsed.data;
  if (
    row.audience !== grant.audience ||
    row.sourceId !== grant.sourceId ||
    row.accountId !== grant.accountId ||
    row.observedAt < grant.enabledAt ||
    Date.parse(row.observedAt) > now.getTime() + 60_000 ||
    (row.postedAt !== null && row.postedAt > row.observedAt) ||
    (row.status === 'settled' && row.postedAt === null) ||
    (row.status === 'pending' && row.postedAt !== null) ||
    (row.classification === 'purchase' && !grant.chargeReview)
  )
    return null;

  return {
    id: hash([row.sourceId, row.accountId, row.transactionId]),
    audience: row.audience,
    revision: row.revision,
    status: row.status,
    payrollCredit:
      row.direction === 'credit' &&
      row.classification === 'payroll' &&
      row.originatorId === grant.originatorId,
    ...(row.classification === 'purchase' && row.direction === 'debit'
      ? { purchase: { amountMinor: row.amountMinor, currency: row.currency } }
      : {}),
    postedAt: row.postedAt,
    observedAt: row.observedAt,
    fingerprint: hash([
      row.originatorId,
      row.classification,
      row.direction,
      row.status,
      row.amountMinor,
      row.currency,
      row.postedAt,
    ]),
  };
}

export type PayrollRevisionDecision = 'save' | 'replay' | 'stale' | 'conflict';

export function payrollRevisionDecision(
  current: PayrollObservation | null,
  next: PayrollObservation,
): PayrollRevisionDecision {
  if (!current) return 'save';
  if (next.id !== current.id) return 'conflict';
  if (next.revision < current.revision) return 'stale';
  if (next.revision === current.revision) {
    if (current.fingerprint !== next.fingerprint) return 'conflict';
    return current.audience === next.audience ? 'replay' : 'save';
  }
  if (
    next.observedAt < current.observedAt ||
    (current.status === 'reversed' && next.status !== 'reversed') ||
    (current.status === 'settled' && next.status === 'pending')
  )
    return 'conflict';
  return 'save';
}

/** Timing controls discovery. It never upgrades an unsettled source status. */
function postedDuringGrant(grant: PayrollGrant | null, row: PayrollObservation, now: Date) {
  const posted = row.postedAt === null ? NaN : Date.parse(row.postedAt);
  const timestamp = now.getTime();
  return Boolean(
    grant?.enabled &&
      grant.enabledAt &&
      row.audience === grant.audience &&
      row.status === 'settled' &&
      Date.parse(row.observedAt) <= timestamp &&
      posted >= Date.parse(grant.enabledAt) &&
      posted >= timestamp - 7 * 86_400_000 &&
      posted <= timestamp,
  );
}

export function payrollEligible(
  grant: PayrollGrant | null,
  row: PayrollObservation,
  now: Date,
): boolean {
  return row.payrollCredit && postedDuringGrant(grant, row, now);
}

function chargeAboveThreshold(grant: PayrollGrant | null, row: PayrollObservation): boolean {
  const policy = grant?.chargeReview;
  return Boolean(
    policy &&
      row.purchase &&
      row.purchase.currency === policy.currency &&
      row.purchase.amountMinor > policy.thresholdMinor,
  );
}

const MAX_TRANSACTIONS = 256;
const RETENTION_MS = 90 * 86_400_000;

export interface PayrollNoticeReceipt {
  taskId: string;
  conversationId: string;
  messageId: string;
  revision: number;
  postedAt: string;
  fingerprint: string;
  savedAt: string;
  purchase?: Purchase;
}

export interface SavedPayrollRecord extends PayrollObservation {
  receipt: PayrollNoticeReceipt | null;
}

export interface PayrollSourceState {
  grant: PayrollGrant | null;
  records: Record<string, SavedPayrollRecord>;
}

export function emptyPayrollSource(): PayrollSourceState {
  return { grant: null, records: {} };
}

export type PayrollImportResult =
  | { status: 'saved' | 'replay' | 'stale'; record: SavedPayrollRecord }
  | { status: 'invalid' | 'conflict' | 'capacity' };

export function importPayrollRevision(
  state: PayrollSourceState,
  input: unknown,
  now: Date,
): PayrollImportResult {
  const observation = state.grant && verifyPayrollEnvelope(input, state.grant, now);
  if (!observation || Date.parse(observation.observedAt) < now.getTime() - 7 * 86_400_000)
    return { status: 'invalid' };
  const current = state.records[observation.id] ?? null;
  const decision = payrollRevisionDecision(current, observation);
  if (decision === 'conflict') return { status: decision };
  if (current && (decision === 'replay' || decision === 'stale'))
    return { status: decision, record: current };
  if (current?.postedAt && observation.postedAt && current.postedAt !== observation.postedAt)
    return { status: 'conflict' };

  const oldest = new Date(now.getTime() - RETENTION_MS).toISOString();
  for (const record of Object.values(state.records)) {
    if (record.id !== observation.id && record.observedAt < oldest) delete state.records[record.id];
  }
  if (!current && Object.keys(state.records).length >= MAX_TRANSACTIONS)
    return { status: 'capacity' };

  const record: SavedPayrollRecord = { ...observation, receipt: current?.receipt ?? null };
  state.records[record.id] = record;
  return { status: 'saved', record };
}

/** Private transaction marker. Keep its original name for saved payroll receipts. */
export const PAYROLL_NOTICE_PART = 'data-payroll-notice';

export function planPayrollPublication(
  state: PayrollSourceState,
  taskId: string,
  now: Date,
  timeZone: string,
) {
  const records = Object.values(state.records);
  const candidates = (records.some(({ receipt }) => receipt?.taskId === taskId) ? [] : records)
    .filter(
      (record) =>
        !record.receipt &&
        (record.payrollCredit || chargeAboveThreshold(state.grant, record)) &&
        postedDuringGrant(state.grant, record, now),
    )
    .sort(
      (left, right) =>
        left.postedAt?.localeCompare(right.postedAt ?? '') || left.id.localeCompare(right.id),
    )
    .slice(0, 10)
    .flatMap((record) => (record.postedAt ? [{ ...record, postedAt: record.postedAt }] : []));
  const date = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone });
  return {
    candidates,
    text: candidates
      .map(({ postedAt, purchase }) => {
        const day = date.format(new Date(postedAt));
        if (!purchase) return `Paycheck posted on ${day}.`;
        const format = new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: purchase.currency,
          currencyDisplay: 'code',
        });
        const unit = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2);
        return `Charge above your review threshold: ${format.format(purchase.amountMinor / unit)} posted on ${day}.`;
      })
      .join('\n'),
    parts: candidates.map(({ id, revision, purchase }) => ({
      type: PAYROLL_NOTICE_PART,
      data: { recordId: id, revision, ...(purchase ? { kind: 'charge' } : {}) },
    })),
  };
}

export function recordPayrollPublication(
  state: PayrollSourceState,
  publication: ReturnType<typeof planPayrollPublication>,
  destination: Pick<PayrollNoticeReceipt, 'conversationId' | 'messageId' | 'taskId'>,
  now: Date,
): void {
  for (const record of publication.candidates) {
    state.records[record.id] = {
      ...record,
      receipt: {
        ...destination,
        revision: record.revision,
        postedAt: record.postedAt,
        fingerprint: record.fingerprint,
        savedAt: now.toISOString(),
        ...(record.purchase ? { purchase: record.purchase } : {}),
      },
    };
  }
}

export function payrollRecordView(
  record: SavedPayrollRecord,
  receipt: PayrollNoticeReceipt | null = record.receipt,
) {
  return {
    id: record.id,
    revision: record.revision,
    status: record.status,
    payrollCredit: record.payrollCredit,
    ...(record.purchase ? { purchase: record.purchase } : {}),
    postedAt: record.postedAt,
    receipt: receipt
      ? {
          taskId: receipt.taskId,
          conversationId: receipt.conversationId,
          messageId: receipt.messageId,
          revision: receipt.revision,
          postedAt: receipt.postedAt,
          savedAt: receipt.savedAt,
          ...(receipt.purchase ? { purchase: receipt.purchase } : {}),
        }
      : null,
  };
}

export function matchesPayrollMessage(
  parts: unknown,
  recordId: string,
  revision: number,
  charge = false,
): boolean {
  return (
    Array.isArray(parts) &&
    parts.some(
      (part) =>
        part?.type === PAYROLL_NOTICE_PART &&
        part.data?.recordId === recordId &&
        part.data?.revision === revision &&
        part.data?.kind === (charge ? 'charge' : undefined),
    )
  );
}

export function isScheduledPayrollBriefing(
  task:
    | Pick<Records['tasks'], 'agentId' | 'type' | 'trust' | 'trigger' | 'externalEventId'>
    | undefined,
  agentId: string,
): boolean {
  const trigger = task?.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { schedule?: unknown; job?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  const payload = trigger?.payload;
  return Boolean(
    task?.agentId === agentId &&
      task.type === 'scheduled' &&
      task.trust === 'assistant' &&
      trigger?.source === 'schedule' &&
      typeof task.externalEventId === 'string' &&
      task.externalEventId === trigger.externalEventId &&
      payload?.schedule === DAILY_BRIEFING &&
      payload.job === 'briefing.compose' &&
      typeof payload.scheduleId === 'string' &&
      payload.occurrenceId === task.externalEventId &&
      task.externalEventId.startsWith(`schedule:${payload.scheduleId}:`),
  );
}

export interface PayrollSourceRepository {
  configure(input: unknown, now: Date): Promise<PayrollGrant | null>;
  disable(now: Date): Promise<void>;
  importRevision(input: unknown, now: Date): Promise<PayrollImportResult>;
  read(recordId: string): Promise<ReturnType<typeof payrollRecordView> | null>;
  publish(taskId: string, now: Date, timeZone: string): Promise<number>;
}
