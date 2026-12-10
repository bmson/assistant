import {
  rankWeeklyAuditMisses,
  type WeeklyAuditReport,
  type WeeklyShipmentFact,
  type WeeklySignalAuditRepository,
  type WeeklySignalEvidence,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import { reduceShipmentWeek } from './weekly-shipment-audit.js';
import { weeklyAuditWindow } from './weekly-signal-audit.js';

const zone = 'America/Los_Angeles';
const at = (iso: string) => Date.parse(`2026-10-${iso}Z`);
const fact = (key: string, fields: Partial<WeeklyShipmentFact> = {}): WeeklyShipmentFact => ({
  key,
  shipment: key,
  revision: 'first',
  ingestId: key,
  dueDay: '2026-10-27',
  ...fields,
});

it('uses prior exact-source evidence for a failure, and lets a durable retry win', async () => {
  const source = fact('delivery');
  const missing = fact('no-briefing');
  const rolledBack = fact('rollback');
  const conflicting = fact('ambiguous');
  const retired = fact('retired', { shipment: 'moved', dueDay: '2026-10-26' });
  const replacement = fact('revised', { shipment: 'moved', previousDueDay: retired.dueDay });
  const decision = (
    verdict: 'eligible' | 'rollback' | 'posted',
    taskId: string,
    time: string,
    facts: WeeklyShipmentFact[],
  ): WeeklySignalEvidence => ({
    kind: 'shipment-decision',
    verdict,
    taskId,
    at: at(time),
    facts,
  });
  const evidence: WeeklySignalEvidence[] = [
    { kind: 'shipment-source', at: at('25T21:00:00'), facts: [retired] },
    { kind: 'shipment-source', at: at('26T10:00:00'), facts: [replacement] },
    {
      kind: 'shipment-source',
      at: at('26T21:00:00'),
      facts: [source, missing, rolledBack, conflicting],
    },
    decision('eligible', 'morning', '27T14:45:00', [source, rolledBack, conflicting]),
    decision('rollback', 'morning', '27T14:46:00', [source, rolledBack, conflicting]),
    decision('eligible', 'retry', '27T14:47:00', [source]),
  ];
  const store = {
    shipmentReceipt: async (_agent: string, task: string, id: string) =>
      task === 'retry' && id === source.ingestId
        ? ('delivered' as const)
        : id === conflicting.ingestId
          ? ('unknown' as const)
          : ('absent' as const),
  } as WeeklySignalAuditRepository;
  const window = weeklyAuditWindow(new Date('2026-11-02T17:00:00Z'), zone);
  if (!window) throw new Error('Missing Monday window');
  const report: WeeklyAuditReport = {
    family: 'shipment',
    scheduleId: 'schedule',
    grantRevision: 'grant',
    scopeKey: 'scope',
    startDate: window.startDate,
    endDate: window.endDate,
    timeZone: zone,
    coverage: 'unavailable',
    eligible: 0,
    delivered: 0,
    quiet: 0,
    unresolved: 0,
    misses: 0,
    top: [],
  };
  await reduceShipmentWeek(store, 'agent', report, window, evidence);
  expect(report).toMatchObject({
    coverage: 'partial',
    eligible: 6,
    delivered: 1,
    quiet: 1,
    unresolved: 3,
    misses: 1,
    top: [{ key: 'rollback', stage: 'delivery', deadline: '2026-10-27T19:00:00.000Z' }],
  });
  const additional = ['z', 'b', 'a', 'y', 'c', 'd'].map((key) => ({
    ...report.top[0],
    key,
    deadline: '2026-10-27T19:00:00.000Z',
  }));
  expect(
    rankWeeklyAuditMisses([
      report,
      {
        ...report,
        family: 'commitment',
        misses: 6,
        top: additional.slice(0, 4) as typeof report.top,
      },
      { ...report, family: 'calendar', misses: 2, top: additional.slice(4) as typeof report.top },
    ]).map(({ key }) => key),
  ).toEqual(['a', 'b', 'c', 'd', 'rollback']);
});
