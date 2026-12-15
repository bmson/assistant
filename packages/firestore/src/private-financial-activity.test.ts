import { generateKeyPairSync, sign } from 'node:crypto';
import {
  DAILY_BRIEFING,
  type PayrollSourceState,
  type PayrollTransaction,
} from '@assistant/persistence';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFirestorePayrollSourceRepository } from './payroll-source.js';
import { readFirestorePrivateFinancialActivity } from './private-financial-activity.js';
import type { InstallationStore } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

const owner = 'fictional-owner';
const grantAt = new Date('2026-12-11T06:00:00Z');
const savedAt = new Date('2026-12-11T08:00:00Z');
const asOf = new Date('2026-12-11T09:00:00Z');
const taskId = 'fictional-briefing';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const settings = {
  enabled: true,
  sourceId: 'fictional-source',
  accountId: 'fictional-account',
  originatorId: 'fictional-employer',
  publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  chargeReview: { currency: 'USD', thresholdMinor: 50000 },
};

function envelope(row: PayrollTransaction) {
  const bytes = Buffer.from(JSON.stringify(row));
  return {
    payload: bytes.toString('base64url'),
    signature: sign(null, bytes, privateKey).toString('base64url'),
  };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('private financial Activity', () => {
  let store: InstallationStore;
  beforeEach(async () => {
    store = emulatorStore(() => savedAt);
    await store.doc('agents', owner).set({ id: owner });
  });
  afterEach(async () => disposeStore(store));

  const read = (at = asOf, agentId = owner) =>
    readFirestorePrivateFinancialActivity(store, agentId, at);

  async function publishFixture() {
    const source = createFirestorePayrollSourceRepository(store, owner);
    const grant = await source.configure(settings, grantAt);
    if (!grant) throw new Error('Expected fictional grant');
    const row: PayrollTransaction = {
      version: 1,
      audience: grant.audience,
      sourceId: settings.sourceId,
      accountId: settings.accountId,
      originatorId: settings.originatorId,
      classification: 'payroll',
      direction: 'credit',
      status: 'settled',
      amountMinor: 145557,
      currency: 'USD',
      transactionId: 'fictional-paycheck',
      revision: 1,
      observedAt: savedAt.toISOString(),
      postedAt: '2026-12-11T07:00:00.000Z',
    };
    const chargeRow: PayrollTransaction = {
      ...row,
      transactionId: 'fictional-charge',
      classification: 'purchase',
      direction: 'debit',
    };
    const pay = await source.importRevision(envelope(row), savedAt);
    const charge = await source.importRevision(envelope(chargeRow), savedAt);
    await source.importRevision(
      envelope({
        ...row,
        transactionId: 'fictional-pending',
        status: 'pending',
        postedAt: null,
      }),
      savedAt,
    );

    const occurrence = 'schedule:fictional-schedule:2026-12-11';
    await store.doc('tasks', taskId).set({
      id: taskId,
      agentId: owner,
      type: 'scheduled',
      trust: 'assistant',
      externalEventId: occurrence,
      trigger: {
        source: 'schedule',
        externalEventId: occurrence,
        payload: {
          schedule: DAILY_BRIEFING,
          job: 'briefing.compose',
          scheduleId: 'fictional-schedule',
          occurrenceId: occurrence,
        },
      },
    });
    expect(await source.publish(taskId, savedAt, 'UTC')).toBe(2);
    expect(await source.publish(taskId, savedAt, 'UTC')).toBe(0);

    if (!('record' in pay) || !('record' in charge)) throw new Error('Expected source records');
    const receipt = (await source.read(pay.record.id))?.receipt;
    if (!receipt) throw new Error('Expected saved briefing receipt');
    return {
      source,
      row,
      chargeRow,
      payId: pay.record.id,
      chargeId: charge.record.id,
      receipt,
      message: store.doc('messages', receipt.messageId),
    };
  }

  it('counts two separately verified receipts in one message with totals only', async () => {
    const fixture = await publishFixture();
    const before = await fixture.message.get();
    expect(await read()).toEqual({ status: 'complete', paychecks: 1, charges: 1 });
    expect(before.updateTime).toBeDefined();
    expect((await fixture.message.get()).updateTime).toEqual(before.updateTime);
    expect(await read(new Date('2026-12-12T08:01:00Z'))).toEqual({
      status: 'complete',
      paychecks: 0,
      charges: 0,
    });
    await fixture.source.importRevision(
      envelope({ ...fixture.row, revision: 2, status: 'reversed', observedAt: asOf.toISOString() }),
      asOf,
    );
    expect(await read()).toEqual({ status: 'complete', paychecks: 1, charges: 1 });
  });

  it('rejects a mismatched notice without losing its verified sibling in the same message', async () => {
    const { payId, chargeId } = await publishFixture();
    const ref = store.doc('payrollSources', owner);
    const { records } = (await ref.get()).get('state') as PayrollSourceState;
    const charge = records[chargeId];
    const pay = records[payId];
    const receipt = charge?.receipt;
    if (!charge || !receipt?.purchase || !pay?.receipt)
      throw new Error('Expected both saved notices');
    const chargePath = `state.records.${chargeId}`;
    for (const patch of [
      { receipt: { ...receipt, fingerprint: pay.receipt.fingerprint } },
      { receipt: { ...receipt, postedAt: '2026-12-11T07:01:00.000Z' } },
      {
        receipt: {
          ...receipt,
          purchase: { ...receipt.purchase, amountMinor: receipt.purchase.amountMinor + 1 },
        },
      },
      { payrollCredit: true },
      { status: 'pending' },
      { revision: 1.5 },
      { purchase: null },
    ]) {
      await ref.update({ [chargePath]: { ...charge, ...patch } });
      expect(await read()).toEqual({ status: 'incomplete', paychecks: 1, charges: 0 });
    }
    const payPath = `state.records.${payId}`;
    await ref.update({ [chargePath]: charge, [payPath]: { ...pay, payrollCredit: false } });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 0, charges: 1 });
    await ref.update({ [payPath]: pay });
    expect(await read()).toEqual({ status: 'complete', paychecks: 1, charges: 1 });
  });

  it('retains a valid original charge notice after a signed correction below the threshold', async () => {
    const { source, chargeRow, chargeId } = await publishFixture();
    const correction = await source.importRevision(
      envelope({
        ...chargeRow,
        revision: 2,
        amountMinor: 100,
        postedAt: '2026-12-11T07:01:00.000Z',
        observedAt: asOf.toISOString(),
      }),
      asOf,
    );
    expect(correction.status).toBe('saved');
    expect(await read()).toEqual({ status: 'complete', paychecks: 1, charges: 1 });
    await store.doc('payrollSources', owner).update({
      [`state.records.${chargeId}.receipt.fingerprint`]: 'invalid',
    });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 1, charges: 0 });
  });

  it('reports incomplete coverage for wrong revisions, wrong kinds, and hidden or missing messages', async () => {
    const { message, receipt, chargeId } = await publishFixture();
    const { parts } = (await message.get()).data() ?? {};
    await message.update({
      parts: parts.map((part: { data?: { recordId?: string } }) =>
        part.data?.recordId === chargeId
          ? { ...part, data: { recordId: chargeId, revision: 1 } }
          : part,
      ),
    });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 1, charges: 0 });
    await message.update({
      parts: parts.map((part: { data?: { recordId?: string } }) =>
        part.data?.recordId === chargeId
          ? { ...part, data: { recordId: chargeId, revision: 2, kind: 'charge' } }
          : part,
      ),
    });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 1, charges: 0 });
    await message.update({ parts, taskId: 'other-task' });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 0, charges: 0 });
    await message.update({ taskId: receipt.taskId, hiddenAt: asOf });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 0, charges: 0 });
    await message.delete();
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 0, charges: 0 });
  });

  it('keeps old receipts private on opt-out, grant rotation and re-import under the new grant', async () => {
    const { source, row, payId } = await publishFixture();
    const replacedAt = new Date('2026-12-11T08:30:00Z');
    await source.disable(replacedAt);
    expect(await read()).toEqual({ status: 'off' });
    const reconnected = await source.configure(settings, replacedAt);
    if (!reconnected) throw new Error('Expected a new grant');
    expect(await read()).toEqual({ status: 'complete', paychecks: 0, charges: 0 });
    const rebound = await source.importRevision(
      envelope({ ...row, audience: reconnected.audience, observedAt: asOf.toISOString() }),
      asOf,
    );
    expect(rebound.status).toBe('saved');
    expect((await source.read(payId))?.receipt).toBeTruthy();
    expect(await read()).toEqual({ status: 'complete', paychecks: 0, charges: 0 });
  });

  it('fails closed for wrong owners and erasure, while absent consent hides the section', async () => {
    expect(await read()).toEqual({ status: 'off' });
    const { receipt } = await publishFixture();
    expect(await read(asOf, 'other-owner')).toEqual({ status: 'unavailable' });
    const otherOwner = store.doc('agents', 'other-owner');
    await otherOwner.set({ id: 'other-owner' });
    expect(await read()).toEqual({ status: 'unavailable' });
    await otherOwner.delete();
    const conversation = store.doc('conversations', receipt.conversationId);
    await conversation.update({ agentId: 'other-owner' });
    expect(await read()).toEqual({ status: 'incomplete', paychecks: 0, charges: 0 });
    await store.doc('privacyErasureJobs', owner).set({ agentId: owner, status: 'running' });
    expect(await read()).toEqual({ status: 'unavailable' });
  });
});
