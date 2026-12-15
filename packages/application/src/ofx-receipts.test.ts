import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPayrollEnvelope } from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import {
  diagnoseOfxPayrollFields,
  diagnoseOfxPayrollSelection,
  ofxGrant,
  ofxImportRequests,
} from './ofx-receipts.js';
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

function runDiagnosis(...args: string[]) {
  const cli = fileURLToPath(new URL('../scripts/ofx-gateway.ts', import.meta.url));
  const guard = fileURLToPath(new URL('../../../scripts/deny-test-egress.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', guard, '--import', 'tsx', cli, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS: '1' },
    timeout: 10_000,
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout);
}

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
    try {
      writeFileSync(
        path,
        statement([row('private-fixture').replace(/<PAYEEID>.*?<\/PAYEEID>/, '')]),
      );
      expect(runDiagnosis('diagnose', path)).toEqual({
        status: 'missing-fields',
        fields: ['PAYEEID'],
      });
      expect(runDiagnosis('diagnose', join(dir, 'unreadable-private-path'))).toEqual({
        status: 'unreadable-file',
      });
    } finally {
      for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
      rmdirSync(dir);
    }
  });
});

describe('local OFX payroll selection diagnosis', () => {
  const original = statement([row('private-payroll')]);
  const diagnose = (...files: string[]) => diagnoseOfxPayrollSelection(files, selected, now);

  it('requires both selected originator fields on a current positive posted direct deposit', () => {
    expect(diagnose(original)).toEqual({ status: 'payroll-match' });
    const unrelated = statement(
      [
        row('other-id', { payeeId: 'OTHER' }),
        row('other-name').replace(selected.payrollName, 'Other payroll'),
        row('transfer', { type: 'CREDIT' }),
        row('negative', { amount: '-12.00' }),
        row('above-threshold', { type: 'POS', amount: '-710.20' }),
      ],
      fictionalOfxPending,
    );
    expect(diagnose(unrelated)).toEqual({ status: 'no-current-match' });
    expect(diagnose(unrelated, original, original)).toEqual({ status: 'payroll-match' });
  });

  it('includes the seven-day boundary and rejects future postings', () => {
    const check = (date: string) => diagnose(statement([row('dated', { date })]));
    expect(check('20261126074500[0:GMT]')).toEqual({ status: 'payroll-match' });
    expect(check('20261126074459.999[0:GMT]')).toEqual({ status: 'no-current-match' });
    expect(check('20261203074500.001[0:GMT]')).toEqual({ status: 'unsupported-statement' });
  });

  it('follows the final correction and withdrawal across unordered exports', () => {
    const changed = statement([
      row('changed', {
        payeeId: 'OTHER',
        extra: '<CORRECTFITID>private-payroll</CORRECTFITID><CORRECTACTION>REPLACE</CORRECTACTION>',
      }),
    ]);
    const restored = statement([
      row('restored', {
        extra: '<CORRECTFITID>changed</CORRECTFITID><CORRECTACTION>REPLACE</CORRECTACTION>',
      }),
    ]);
    const withdrawn = statement([
      row('withdrawn', {
        amount: '0',
        extra: '<CORRECTFITID>restored</CORRECTFITID><CORRECTACTION>DELETE</CORRECTACTION>',
      }),
    ]);
    expect(diagnose(changed, original)).toEqual({ status: 'no-current-match' });
    expect(diagnose(restored, original, changed)).toEqual({ status: 'payroll-match' });
    const backdated = restored.replace('20261203063000', '20261125063000');
    expect(diagnose(backdated, original, changed)).toEqual({ status: 'no-current-match' });
    expect(diagnose(original, withdrawn, changed, restored)).toEqual({
      status: 'no-current-match',
    });
    expect(diagnose(original, restored)).toEqual({ status: 'unsupported-statement' });
  });

  it('refuses a mixed or malformed batch even after a match, without returning source details', () => {
    for (const invalid of [
      original.replace(selected.institutionOrg, 'Other institution'),
      original.replace(selected.accountNumber, 'other-account'),
      statement([row('private-payroll', { amount: '2.00' })]),
      '<OFX><private-fixture>',
    ]) {
      expect(diagnose(original, invalid)).toEqual({ status: 'unsupported-statement' });
    }
  });

  it('prints only a diagnosis for local selection and statement files without credentials or a key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofx-selection-test-'));
    const selection = join(dir, 'private-selection.json');
    const exportPath = join(dir, 'private-statement.ofx');
    const updatePath = join(dir, 'private-update.ofx');
    const check = (...files: string[]) => runDiagnosis('diagnose-selection', selection, ...files);
    const date = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19).replace(/\D/g, '');
    try {
      writeFileSync(selection, JSON.stringify(selected));
      writeFileSync(exportPath, statement([row('private-fitid', { date })]));
      expect(check(exportPath)).toEqual({ status: 'payroll-match' });
      expect(check(exportPath, updatePath)).toEqual({ status: 'unreadable-file' });
      writeFileSync(
        updatePath,
        statement([
          row('private-return', {
            date,
            amount: '0',
            extra:
              '<CORRECTFITID>private-fitid</CORRECTFITID><CORRECTACTION>DELETE</CORRECTACTION>',
          }),
        ]),
      );
      expect(check(exportPath, updatePath)).toEqual({ status: 'no-current-match' });
      writeFileSync(updatePath, '<OFX><private-parser-detail>');
      expect(check(updatePath)).toEqual({ status: 'unsupported-statement' });
      writeFileSync(selection, JSON.stringify({ ...selected, payrollPayeeId: '' }));
      expect(check(exportPath)).toEqual({ status: 'invalid-selection' });
      writeFileSync(selection, '{"private-selection-detail":');
      expect(check(exportPath)).toEqual({ status: 'invalid-selection' });
    } finally {
      for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
      rmdirSync(dir);
    }
  }, 20_000);
});
