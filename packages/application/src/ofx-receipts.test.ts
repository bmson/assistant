import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPayrollEnvelope } from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import { diagnoseOfxPayrollFields, ofxGrant, ofxImportRequests } from './ofx-receipts.js';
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

describe('local OFX payroll field diagnosis', () => {
  it('reports only allowlisted missing fields for positive direct deposits', () => {
    const input = statement([
      row('private-fixture')
        .replace(/<PAYEEID>.*?<\/PAYEEID>/, '')
        .replace(/<NAME>.*?<\/NAME>/, ''),
      row('private-credit', { type: 'CREDIT' }).replace(/<FITID>.*?<\/FITID>/, ''),
    ]);
    expect(diagnoseOfxPayrollFields(input)).toEqual({
      status: 'missing-fields',
      fields: ['NAME', 'PAYEEID'],
    });
    expect(
      requests([statement([row('private-fixture').replace(/<PAYEEID>.*?<\/PAYEEID>/, '')])]),
    ).toEqual([]);
  });

  it('distinguishes fields present from pending, unrelated, and negative observations', () => {
    expect(diagnoseOfxPayrollFields(statement([row('private-fixture')]))).toEqual({
      status: 'fields-present',
    });
    expect(
      diagnoseOfxPayrollFields(
        statement(
          [
            row('private-credit', { type: 'CREDIT' }),
            row('private-negative', { amount: '-30.00' }),
          ],
          fictionalOfxPending,
        ),
      ),
    ).toEqual({ status: 'no-posted-direct-deposit' });
  });

  it('suppresses raw parser errors and arbitrary element names', () => {
    expect(diagnoseOfxPayrollFields('<OFX><private-fixture>')).toEqual({
      status: 'unsupported-statement',
    });
    expect(
      diagnoseOfxPayrollFields(statement([]).replace('<CURDEF>USD</CURDEF>', '<PRIVATE/>')),
    ).toEqual({
      status: 'missing-fields',
      fields: ['CURDEF'],
    });
  });
  it('runs the opt-in CLI without a key, token, or network destination', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofx-diagnosis-test-'));
    const path = join(dir, 'private-fictional-path.ofx');
    const cli = fileURLToPath(new URL('../scripts/ofx-gateway.ts', import.meta.url));
    const diagnose = (file: string) =>
      execFileSync(process.execPath, ['--import', 'tsx', cli, 'diagnose', file], {
        encoding: 'utf8',
        env: { ...process.env, ASSISTANT_OFX_ORIGIN: '', ASSISTANT_OFX_OWNER_TOKEN: '' },
      });
    try {
      writeFileSync(
        path,
        statement([row('private-fixture').replace(/<PAYEEID>.*?<\/PAYEEID>/, '')]),
      );
      expect(JSON.parse(diagnose(path))).toEqual({ status: 'missing-fields', fields: ['PAYEEID'] });
      expect(JSON.parse(diagnose(join(dir, 'unreadable-private-path')))).toEqual({
        status: 'unreadable-file',
      });
    } finally {
      for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
      rmdirSync(dir);
    }
  });
});
