import {
  PULSE_COMMITMENT_HORIZON_HOURS,
  recordWeeklyAuditMisses,
  type WeeklyAuditReport,
  weeklyAuditReport,
} from '@assistant/persistence';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { WeeklyMissedSignalReports } from './weekly-missed-signal-reports';

type Miss = WeeklyAuditReport['top'][number];

function miss(key: string, deadline: string, stage: Miss['stage']): Miss {
  return { key, deadline, stage, sourceRef: 'a'.repeat(64) };
}

function report(id: string, family: WeeklyAuditReport['family'], top: Miss[]): WeeklyAuditReport {
  return {
    scheduleId: id,
    family,
    grantRevision: 'grant',
    scopeKey: 'b'.repeat(64),
    timeZone: 'America/Los_Angeles',
    startDate: '2026-10-26',
    endDate: '2026-11-02',
    coverage: 'partial',
    eligible: top.length + 1,
    delivered: 0,
    quiet: 0,
    misses: top.length,
    unresolved: 1,
    top,
  };
}

it('shows the five earliest confirmed misses across all enrolled sources', () => {
  const markup = renderToStaticMarkup(
    <WeeklyMissedSignalReports
      reports={[
        report('calendar', undefined, [
          miss('one', '2026-11-01T09:30:00+01:00', 'source-read'),
          miss('six', '2026-11-01T02:15:00-08:00', 'scheduling'),
        ]),
        report('commitment', 'commitment', [
          miss('three', '2026-11-01T01:00:00-08:00', 'selection'),
          miss('five', '2026-11-01T02:00:00-08:00', 'timing'),
        ]),
        report('shipment', 'shipment', [
          miss('four', '2026-11-01T09:30:00Z', 'delivery'),
          miss('two', '2026-11-01T02:00:00-07:00', 'delivery'),
        ]),
      ]}
    />,
  );

  expect(
    Array.from(markup.matchAll(/data-ranked-occurrence-key="([^"]+)"/g), ([, key]) => key),
  ).toEqual(['one', 'three', 'two', 'four', 'five']);
  expect(markup).not.toContain('data-occurrence-key');
  expect(markup).toContain('6 confirmed misses across audited sources');
  expect(markup).toContain('Calendar read failed');
  expect(markup).toContain('Commitment alert was not selected');
  expect(markup).toContain('Shipment notice could not be saved');
});

it('describes the same commitment lead window that Pulse audits', () => {
  const markup = renderToStaticMarkup(
    <WeeklyMissedSignalReports reports={[report('commitment', 'commitment', [])]} />,
  );

  expect(markup).toContain(
    `Commitment alerts in the ${PULSE_COMMITMENT_HORIZON_HOURS} hours before their deadlines.`,
  );
});

it('ranks all confirmed misses by stage and leaves older missing detail unattributed', () => {
  const shipment = report('shipment', 'shipment', []);
  shipment.eligible = 8;
  recordWeeklyAuditMisses(shipment, [
    miss('one', '2026-10-26T09:00:00Z', 'selection'),
    miss('two', '2026-10-27T09:00:00Z', 'selection'),
    miss('three', '2026-10-28T09:00:00Z', 'source-read'),
    miss('four', '2026-10-29T09:00:00Z', 'source-read'),
    miss('five', '2026-10-30T09:00:00Z', 'delivery'),
    miss('six', '2026-10-31T09:00:00Z', 'delivery'),
    miss('seven', '2026-11-01T09:00:00Z', 'delivery'),
  ]);
  const calendar = report('calendar', undefined, [
    miss('older', '2026-11-01T09:00:00Z', 'scheduling'),
  ]);
  calendar.misses = 2;
  calendar.eligible = 3;

  const markup = renderToStaticMarkup(<WeeklyMissedSignalReports reports={[shipment, calendar]} />);

  expect(
    Array.from(markup.matchAll(/data-miss-stage="([^"]+)">[^<]+ · (\d+)/g), ([, stage, count]) => [
      stage,
      count,
    ]),
  ).toEqual([
    ['delivery', '3'],
    ['source-read', '2'],
    ['selection', '2'],
    ['scheduling', '1'],
  ]);
  expect(markup).toContain('9 confirmed misses across audited sources');
  expect(markup).toContain('Earlier reports lack stage details for 1');
  expect(
    Array.from(markup.matchAll(/data-ranked-occurrence-key="([^"]+)"/g), ([, key]) => key),
  ).toEqual(['one', 'two', 'three', 'four', 'five']);
  const single = renderToStaticMarkup(<WeeklyMissedSignalReports reports={[shipment]} />);
  expect(single).toContain('Saving the notice · 3');
  expect(single).toContain('Showing 5 of 7');
});

it('decodes older reports and rejects stage counts that contradict saved misses', () => {
  const input = {
    ...report('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', undefined, [
      miss('b'.repeat(64), '2026-11-01T09:00:00Z', 'scheduling'),
    ]),
    grantRevision: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  };
  expect(weeklyAuditReport({ weeklyMissedSignalAudit: input })).toEqual(input);
  const breakdown = { scheduling: 1, 'source-read': 0, selection: 0, delivery: 0, timing: 0 };
  const saved = { ...input, missesByStage: breakdown };
  expect(weeklyAuditReport({ weeklyMissedSignalAudit: saved })).toEqual(saved);
  expect(
    weeklyAuditReport({
      weeklyMissedSignalAudit: { ...input, missesByStage: { ...breakdown, selection: 1 } },
    }),
  ).toBeNull();
  expect(
    weeklyAuditReport({
      weeklyMissedSignalAudit: {
        ...input,
        missesByStage: { ...breakdown, scheduling: 0, selection: 1 },
      },
    }),
  ).toBeNull();
});

it('ranks school and renewal publication misses with the other families and keeps their totals', () => {
  const calendar = report('calendar', undefined, [
    miss('cal', '2026-10-28T09:00:00Z', 'source-read'),
  ]);
  const shipment = report('shipment', 'shipment', [
    miss('ship', '2026-10-28T11:00:00Z', 'delivery'),
  ]);
  const commitment = report('commitment', 'commitment', [
    miss('commit', '2026-10-30T09:00:00Z', 'selection'),
  ]);
  const school = report('school', 'school', [
    miss('school-earlier', '2026-10-28T08:00:00Z', 'delivery'),
    miss('school-later', '2026-10-30T09:00:00Z', 'delivery'),
    miss('school-sixth', '2026-10-31T09:00:00Z', 'delivery'),
  ]);
  const renewal = report('renewal', 'renewal', [
    miss('renewal-first', '2026-10-28T08:00:00Z', 'delivery'),
  ]);
  const markup = renderToStaticMarkup(
    <WeeklyMissedSignalReports reports={[calendar, shipment, commitment, school, renewal]} />,
  );
  expect(
    Array.from(markup.matchAll(/data-ranked-occurrence-key="([^"]+)"/g), ([, key]) => key),
  ).toEqual(['renewal-first', 'school-earlier', 'cal', 'ship', 'commit']);
  expect(markup).toContain('7 confirmed misses across audited sources');
  expect(markup).toContain('Renewal reminder could not be saved');
  expect(markup).toContain('School-form reminder could not be saved');
  for (const family of [calendar, shipment, commitment])
    expect([family.misses, family.unresolved]).toEqual([1, 1]);
});
