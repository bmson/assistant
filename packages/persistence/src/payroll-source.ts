import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { z } from 'zod';

const MAX_PAYLOAD_BYTES = 4096;
const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u);
const instant = z.iso.datetime({ precision: 3 });
const token = /^[A-Za-z0-9_-]+$/u;

export const payrollGrantInput = z.strictObject({
  sourceId: id,
  accountId: id,
  originatorId: id,
  publicKey: z.string().min(1).max(512),
  enabled: z.boolean(),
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
  classification: z.enum(['payroll', 'transfer', 'other']),
  direction: z.enum(['credit', 'debit']),
  status: z.enum(['pending', 'settled', 'reversed']),
  amountMinor: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/u),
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
    current.publicKey === publicKey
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
    (row.status === 'pending' && row.postedAt !== null)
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
export function payrollEligible(
  grant: PayrollGrant | null,
  row: PayrollObservation,
  now: Date,
): boolean {
  const posted = row.postedAt === null ? NaN : Date.parse(row.postedAt);
  const timestamp = now.getTime();
  return Boolean(
    grant?.enabled &&
      grant.enabledAt &&
      row.audience === grant.audience &&
      row.payrollCredit &&
      row.status === 'settled' &&
      posted >= Date.parse(grant.enabledAt) &&
      posted >= timestamp - 7 * 86_400_000 &&
      posted <= timestamp,
  );
}
