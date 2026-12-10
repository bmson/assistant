import type { BriefingCostPublication } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { proactivePublishingCostsView } from './proactive-publishing-costs.js';

const publication: BriefingCostPublication = {
  messageId: 'briefing',
  taskId: 'task',
  cardKeys: ['delivery-today:fixture'],
  noModelDispatch: false,
  canonicalPublication: true,
  taskDone: true,
  events: [],
  attempts: [],
};

it('counts one saved briefing and keeps shared cards outside the cost denominator', () => {
  const event = {
    id: 'settled',
    reservationId: 'attempt',
    usd: '0.017000',
    evidence: { basis: 'provider_reported' as const },
  };
  const saved = {
    ...publication,
    events: [event, event],
    attempts: [{ id: 'attempt', status: 'reconciled', attemptStartedAt: new Date() }],
  };
  const shipment = {
    kind: 'delivery-today',
    momentKey: 'delivery-today:fixture',
    hasSavedNotice: true,
  };
  expect(proactivePublishingCostsView([shipment, shipment], [saved, saved])).toMatchObject({
    briefing: { saved: 1, known: 1, reportedMicros: 17_000 },
    byKind: [{ label: 'Delivery expected today', saved: 1, shared: 1, unknown: 0 }],
  });
});

it('distinguishes documented zero, absent evidence and incomplete attempts', () => {
  expect(proactivePublishingCostsView([], [publication]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
  });
  const withoutDispatch = { ...publication, noModelDispatch: true };
  expect(proactivePublishingCostsView([], [withoutDispatch]).briefing).toMatchObject({
    saved: 1,
    known: 1,
    unknown: 0,
    provenZero: 1,
  });
  const open = {
    ...withoutDispatch,
    attempts: [{ id: 'attempt', status: 'unknown', attemptStartedAt: new Date() }],
    events: [
      {
        id: 'settled',
        reservationId: null,
        usd: '0.003000',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([], [open]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
    hasPartialAmount: true,
    partialEstimatedMicros: 3_000,
  });
});

it('withholds costs on ambiguous or unbound publications and reservations', () => {
  const event = {
    id: 'stray-event',
    reservationId: 'foreign-reservation',
    usd: '0.010000',
    evidence: { basis: 'provider_reported' as const },
  };
  const orphan = { ...publication, events: [event] };
  const legacy = { ...orphan, canonicalPublication: false };
  const duplicate = { ...orphan, messageId: 'another-copy' };
  for (const rows of [[orphan], [legacy], [orphan, duplicate]]) {
    expect(proactivePublishingCostsView([], rows).briefing).toMatchObject({
      saved: 1,
      known: 0,
      unknown: 1,
      hasPartialAmount: false,
    });
  }
});
