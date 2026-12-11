import { generateKeyPairSync } from 'node:crypto';
import { verifyPayrollEnvelope } from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import { ofxGrant, ofxImportRequests } from './ofx-receipts.js';
import {
  fictionalOfxPending,
  fictionalOfxRow as row,
  fictionalOfxSelection as selected,
  fictionalOfxStatement as statement,
} from './ofx-receipts.test-fixture.js';

const { privateKey } = generateKeyPairSync('ed25519');
const now = new Date('2026-12-03T07:45:00.000Z');
const audience = 'ofx-fixture-audience';
const grant = {
  ...ofxGrant(selected, privateKey),
  audience,
  enabledAt: '2026-12-01T00:00:00.000Z',
};
const requests = (files: string[]) => ofxImportRequests(files, selected, privateKey, audience, now);

describe('OFX bank export gateway', () => {
  it('requires a posted bank FITID and an exact originator for payroll', () => {
    expect(
      requests([
        statement(
          [row('credit', { type: 'CREDIT' }), row('another-employer', { payeeId: 'ANOTHER' })],
          fictionalOfxPending,
        ),
      ]),
    ).toEqual([]);
    const [a, b] = requests([statement([row('fit-a'), row('fit-b')])]);
    const first = verifyPayrollEnvelope(a?.transaction, grant, now);
    expect(first).toMatchObject({
      revision: 1,
      status: 'settled',
      postedAt: '2026-12-03T06:30:00.000Z',
      payrollCredit: true,
    });
    expect(verifyPayrollEnvelope(b?.transaction, grant, now)?.id).not.toBe(first?.id);
    expect(requests([statement([row('fit-a')]), statement([row('fit-a')])])).toEqual([a]);
  });

  it('retains the original identity through explicit bank corrections and withdrawals', () => {
    const original = statement([row('fit-a')]);
    const revised = statement([
      row('fit-correction', {
        amount: '1300.02',
        date: '20261203003000[-6:CST]',
        extra: '<CORRECTFITID>fit-a</CORRECTFITID><CORRECTACTION>REPLACE</CORRECTACTION>',
      }),
    ]);
    const removal = statement([
      row('fit-removal', {
        amount: '0',
        extra: '<CORRECTFITID>fit-correction</CORRECTFITID><CORRECTACTION>DELETE</CORRECTACTION>',
      }),
    ]);
    const read = (files: string[]) =>
      verifyPayrollEnvelope(requests(files)[0]?.transaction, grant, now);
    const base = read([original]);
    expect(read([revised, original])).toMatchObject({
      id: base?.id,
      revision: 2,
      status: 'settled',
      postedAt: base?.postedAt,
    });
    expect(read([removal, original, revised])).toMatchObject({
      id: base?.id,
      revision: 3,
      status: 'reversed',
    });
    expect(() => requests([original, removal])).toThrow('correction history');
    expect(() => requests([original, statement([row('fit-a', { amount: '2.00' })])])).toThrow(
      'Conflicting observations',
    );
  });

  it('rejects the wrong institution or account, mixed identities and XML declarations with entities', () => {
    const good = statement([row('fit-a')]);
    for (const mismatch of [
      good.replace('<FID>4456', '<FID>0000'),
      good.replace('<ACCTID>4409-fictional', '<ACCTID>other'),
      good.replace(
        '<ACCTID>4409-fictional</ACCTID>',
        '<ACCTID>other</ACCTID><ACCTID>4409-fictional</ACCTID>',
      ),
      good.replace('<OFX>', '<!DOCTYPE OFX [<!ENTITY sample "fictional">]><OFX>'),
    ]) {
      expect(() => requests([mismatch])).toThrow();
    }
  });
});
