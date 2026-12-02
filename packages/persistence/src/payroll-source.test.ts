import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  nextPayrollGrant,
  type PayrollGrant,
  type PayrollTransaction,
  payrollEligible,
  payrollPublicKey,
  payrollRevisionDecision,
  verifyPayrollEnvelope,
} from './payroll-source.js';

const key = generateKeyPairSync('ed25519');
const otherKey = generateKeyPairSync('ed25519');
const grant: PayrollGrant = {
  audience: 'fixture-owner-grant',
  enabled: true,
  enabledAt: '2026-12-01T14:00:00.000Z',
  sourceId: 'fictional-bank-gateway',
  accountId: 'fictional-checking',
  originatorId: 'fictional-payroll-originator',
  publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
};
const now = new Date('2026-12-01T17:00:00.000Z');
const row: PayrollTransaction = {
  version: 1,
  audience: grant.audience,
  sourceId: grant.sourceId,
  accountId: grant.accountId,
  transactionId: 'fictional-deposit-001',
  revision: 2,
  originatorId: grant.originatorId,
  classification: 'payroll',
  direction: 'credit',
  status: 'settled',
  amountMinor: 185000,
  currency: 'USD',
  observedAt: '2026-12-01T16:00:00.000Z',
  postedAt: '2026-12-01T15:00:00.000Z',
};

function envelope(value: unknown, signer = key.privateKey) {
  const payload = Buffer.from(JSON.stringify(value));
  return {
    payload: payload.toString('base64url'),
    signature: sign(null, payload, signer).toString('base64url'),
  };
}

function read(input: PayrollTransaction) {
  const value = verifyPayrollEnvelope(envelope(input), grant, now);
  if (!value) throw new Error('Invalid signed payroll fixture');
  return value;
}

describe('signed payroll source', () => {
  it('binds the signing key, installation grant, source and exact account', () => {
    const signed = envelope(row);
    expect(verifyPayrollEnvelope(signed, grant, now)).toMatchObject({
      audience: grant.audience,
      revision: 2,
      status: 'settled',
      payrollCredit: true,
      postedAt: row.postedAt,
    });
    expect(verifyPayrollEnvelope(signed, { ...grant, enabled: false }, now)).toBeNull();
    expect(
      verifyPayrollEnvelope(signed, { ...grant, audience: 'another-installation' }, now),
    ).toBeNull();
    expect(
      verifyPayrollEnvelope(envelope({ ...row, accountId: 'another-account' }), grant, now),
    ).toBeNull();
    expect(
      verifyPayrollEnvelope(envelope({ ...row, sourceId: 'another-source' }), grant, now),
    ).toBeNull();
    expect(verifyPayrollEnvelope(envelope(row, otherKey.privateKey), grant, now)).toBeNull();
    expect(
      verifyPayrollEnvelope(
        { ...signed, payload: envelope({ ...row, amountMinor: 1 }).payload },
        grant,
        now,
      ),
    ).toBeNull();
    expect(
      payrollPublicKey(key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    ).toBeNull();
  });

  it('requires a posted timestamp for settled rows and rejects future evidence', () => {
    expect(verifyPayrollEnvelope(envelope({ ...row, postedAt: null }), grant, now)).toBeNull();
    expect(
      verifyPayrollEnvelope(
        envelope({ ...row, observedAt: '2026-12-01T17:01:01.000Z' }),
        grant,
        now,
      ),
    ).toBeNull();
    expect(
      verifyPayrollEnvelope(envelope({ ...row, postedAt: '2026-12-01T16:01:00.000Z' }), grant, now),
    ).toBeNull();
  });

  it('does not classify transfers, unrelated credits, debits or conflicting payroll originators as payroll credits', () => {
    for (const patch of [
      { classification: 'transfer' },
      { classification: 'other' },
      { direction: 'debit' },
      { originatorId: 'another-originator' },
    ] as const)
      expect(read({ ...row, ...patch }).payrollCredit).toBe(false);
  });

  it('uses an explicit grant, rotates it on opt-out, and limits notice discovery', () => {
    const { audience: _audience, enabledAt: _enabledAt, ...input } = grant;
    const unchanged = nextPayrollGrant(input, grant, now);
    expect(unchanged).toBe(grant);
    expect(payrollEligible(unchanged, read(row), now)).toBe(true);
    const disabled = nextPayrollGrant({ ...input, enabled: false }, grant, now);
    expect(disabled).toMatchObject({ enabled: false, enabledAt: null });
    expect(disabled?.audience).not.toBe(grant.audience);
    expect(payrollEligible(disabled, read(row), now)).toBe(false);
    expect(payrollEligible(grant, read(row), new Date('2026-12-09T17:00:00Z'))).toBe(false);
    expect(payrollEligible(grant, read({ ...row, status: 'reversed' }), now)).toBe(false);
    expect(payrollEligible(grant, read({ ...row, status: 'pending', postedAt: null }), now)).toBe(
      false,
    );
  });

  it('preserves transaction identity across lifecycle changes and separates identical amounts', () => {
    const pending = read({ ...row, revision: 1, status: 'pending', postedAt: null });
    const settled = read(row);
    const reversed = read({ ...row, revision: 3, status: 'reversed', postedAt: null });
    expect(pending.id).toBe(settled.id);
    expect(reversed.id).toBe(settled.id);
    expect(payrollRevisionDecision(pending, settled)).toBe('save');
    expect(payrollRevisionDecision(settled, reversed)).toBe('save');
    expect(payrollRevisionDecision(reversed, settled)).toBe('stale');
    expect(payrollRevisionDecision(reversed, read({ ...row, revision: 4 }))).toBe('conflict');
    expect(
      payrollRevisionDecision(
        settled,
        read({ ...row, revision: 3, status: 'pending', postedAt: null }),
      ),
    ).toBe('conflict');
    expect(
      payrollRevisionDecision(settled, read({ ...row, observedAt: '2026-12-01T16:30:00.000Z' })),
    ).toBe('replay');
    expect(payrollRevisionDecision(settled, read({ ...row, amountMinor: 100 }))).toBe('conflict');
    expect(read({ ...row, transactionId: 'fictional-deposit-002' }).id).not.toBe(settled.id);
  });
});
