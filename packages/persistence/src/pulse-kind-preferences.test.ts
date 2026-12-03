import { expect, it } from 'vitest';
import { type PulseMail, pulseMailCandidatePool } from './pulse.js';
import {
  isPulseKindDisabled,
  mergePulseKindChanges,
  readDisabledPulseKinds,
} from './pulse-kind-preferences.js';

it('preserves opaque future keys and gives linked incidents their existing scope', () => {
  expect(readDisabledPulseKinds(undefined)).toEqual([]);
  expect(readDisabledPulseKinds(null)).toEqual([]);
  const disabled = mergePulseKindChanges(['future-kind', 'event-lead'], {
    'mail-action': false,
    'event-lead': true,
  });
  expect(disabled).toEqual(['future-kind', 'mail-action']);
  expect(isPulseKindDisabled('mail-action', false, disabled)).toBe(true);
  expect(isPulseKindDisabled('mail-action', true, disabled)).toBe(false);
  expect(isPulseKindDisabled('sweep-recovery', false, disabled)).toBe(false);
});

it('fills the mail discovery allowance past muted ordinary follow-ups', () => {
  const candidate: PulseMail = {
    channelMessageId: 'synthetic',
    fromEmail: 'sender@example.test',
    fromName: null,
    subject: 'Synthetic subject',
    category: 'personal',
    importance: 9,
  };
  const pool = pulseMailCandidatePool(2, ['mail-action']);
  expect(pool.add({ ...candidate, channelMessageId: 'ordinary-1' })).toBe(false);
  expect(pool.add({ ...candidate, channelMessageId: 'ordinary-2' })).toBe(false);
  expect(pool.add({ ...candidate, channelMessageId: 'ordinary-3' })).toBe(false);
  for (const revision of [1, 2]) {
    expect(
      pool.add({
        ...candidate,
        channelMessageId: `incident-${revision}`,
        securityIncidentId: 'linked-incident',
        securityRevision: revision,
      }),
    ).toBe(revision === 2);
  }
  expect(pool.rows.map(({ channelMessageId }) => channelMessageId)).toEqual([
    'ordinary-1',
    'ordinary-2',
    'incident-1',
    'incident-2',
  ]);
});
