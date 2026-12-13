import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  changeDerivedHealthConsent,
  type DailyHealthSummary,
  type DerivedHealthRecord,
  derivedHealthScope,
  type HealthContext,
  type HealthSummaryCommand,
  pruneDerivedHealth,
  readDerivedHealth,
  timelySleepSummary,
  writeDerivedHealthSummary,
} from './derived-health.js';

type SleepSummary = Extract<DailyHealthSummary, { kind: 'sleepWake' }>;
const overnight: SleepSummary = {
  kind: 'sleepWake',
  sleepStartMinute: 1390,
  sleepEndMinute: 402,
  asleepMinutes: 325,
  wakeMinute: 402,
};

function storedSleep(
  summary: SleepSummary,
  day = '2026-11-03',
  receivedAt = '2026-11-03T14:55:00Z',
) {
  const context: HealthContext = {
    ownerId: randomUUID(),
    scope: derivedHealthScope('synthetic-installation', randomUUID(), null),
    timeZone: 'America/Los_Angeles',
    publisher: 'device:fixture',
    now: new Date(receivedAt),
  };
  const identity = { ownerId: context.ownerId, scope: context.scope };
  const enabled = changeDerivedHealthConsent(null, context, {
    ...identity,
    kind: 'sleepWake',
    enabled: true,
    briefingEnabled: true,
    operationId: randomUUID(),
    revision: null,
  });
  if (!enabled.result) throw new Error('Missing synthetic sleep grant');
  const saved = writeDerivedHealthSummary(enabled.next ?? null, context, {
    ...identity,
    revision: enabled.result.revision,
    date: day,
    summary,
  });
  if (!saved.next) throw new Error('Missing synthetic sleep summary');
  return { state: saved.next, context };
}

describe('private short-night suggestion', () => {
  it('uses the existing exact saved episode only with the current preference and owner-local day', () => {
    const { state, context } = storedSleep(overnight);
    const original = structuredClone(state);
    expect(readDerivedHealth(state, context)).not.toHaveProperty('suggestLighterDay');
    const allowed = readDerivedHealth(state, context, true);
    expect(allowed.suggestLighterDay).toBe(true);
    expect(allowed.kinds[0]?.latest?.summary).toEqual(overnight);
    expect(allowed).not.toHaveProperty('score');
    expect(state).toEqual(original);
    expect(
      readDerivedHealth(state, { ...context, publisher: 'device:other' }, true),
    ).not.toHaveProperty('suggestLighterDay');
    expect(
      readDerivedHealth(state, { ...context, scope: 'a'.repeat(64) }, true),
    ).not.toHaveProperty('suggestLighterDay');
    expect(
      readDerivedHealth(state, { ...context, now: new Date('2026-11-04T07:59:59.999Z') }, true)
        .suggestLighterDay,
    ).toBe(true);
    const nextDay = readDerivedHealth(
      state,
      { ...context, now: new Date('2026-11-04T08:00:00Z') },
      true,
    );
    expect(nextDay).not.toHaveProperty('suggestLighterDay');
    expect(nextDay.kinds[0]?.latest?.summary).toEqual(overnight);
    const laterReceipt = storedSleep(overnight, '2026-11-03', '2026-11-03T14:58:00Z');
    expect(readDerivedHealth(laterReceipt.state, laterReceipt.context, true)).not.toHaveProperty(
      'suggestLighterDay',
    );
    const exactlySixHours = storedSleep({ ...overnight, asleepMinutes: 360 });
    expect(
      readDerivedHealth(exactlySixHours.state, exactlySixHours.context, true),
    ).not.toHaveProperty('suggestLighterDay');
  });

  it.each([
    { sleepStartMinute: null },
    { sleepEndMinute: null },
    { sleepEndMinute: 400 },
    { sleepStartMinute: 398 },
  ])(
    'withholds an incomplete or contradictory episode without changing wake or summary data (%j)',
    (patch) => {
      const summary = { ...overnight, ...patch };
      const { state, context } = storedSleep(summary);
      const result = readDerivedHealth(state, context, true);
      expect(result).not.toHaveProperty('suggestLighterDay');
      expect(result.kinds[0]?.latest?.summary).toEqual(summary);
      expect(timelySleepSummary(state, context.timeZone, context.now)).toMatchObject({
        estimatedWakeAt: new Date('2026-11-03T14:42:00Z'),
        asleepMinutes: summary.asleepMinutes,
      });
    },
  );

  it('uses elapsed sleep across daylight saving and leaves an ambiguous start quiet', () => {
    const spring = {
      ...overnight,
      sleepStartMinute: 0,
      sleepEndMinute: 300,
      wakeMinute: 300,
      asleepMinutes: 240,
    };
    const kept = storedSleep(spring, '2027-03-14', '2027-03-14T12:12:00Z');
    expect(readDerivedHealth(kept.state, kept.context, true).suggestLighterDay).toBe(true);
    const excessive = storedSleep(
      { ...spring, asleepMinutes: 245 },
      '2027-03-14',
      '2027-03-14T12:12:00Z',
    );
    expect(readDerivedHealth(excessive.state, excessive.context, true)).not.toHaveProperty(
      'suggestLighterDay',
    );

    const repeatedStart = storedSleep(
      {
        ...overnight,
        sleepStartMinute: 90,
        sleepEndMinute: 270,
        wakeMinute: 270,
        asleepMinutes: 125,
      },
      '2026-11-01',
      '2026-11-01T12:43:00Z',
    );
    expect(readDerivedHealth(repeatedStart.state, repeatedStart.context, true)).not.toHaveProperty(
      'suggestLighterDay',
    );
    expect(
      timelySleepSummary(
        repeatedStart.state,
        repeatedStart.context.timeZone,
        repeatedStart.context.now,
      ),
    ).toMatchObject({ estimatedWakeAt: new Date('2026-11-01T12:30:00Z') });
  });
});

describe('G2 derived summary contract', () => {
  it('stores different bounded aggregates and distinguishes unavailable and observed zero', () => {
    const context: HealthContext = {
      ownerId: randomUUID(),
      scope: derivedHealthScope('synthetic-installation', randomUUID(), null),
      timeZone: 'UTC',
      publisher: 'device:fixture',
      now: new Date('2026-11-03T00:00:00Z'),
    };
    const identity = { ownerId: context.ownerId, scope: context.scope };
    const enabled = changeDerivedHealthConsent(null, context, {
      ...identity,
      kind: 'steps',
      operationId: randomUUID(),
      enabled: true,
      revision: null,
    });
    const grant = enabled.result;
    if (!grant || !enabled.next) throw new Error('Missing synthetic grant');
    const control = (state: DerivedHealthRecord | undefined, clock = context) =>
      readDerivedHealth(state ?? null, clock).kinds.find(({ kind }) => kind === 'steps');
    expect(control(undefined)).toMatchObject({ enabled: false, latest: null });
    expect(control(enabled.next)).toMatchObject({ enabled: true, latest: null });
    const daily = (date: string, count: number): HealthSummaryCommand => ({
      ...identity,
      revision: grant.revision,
      date,
      summary: { kind: 'steps', count },
    });
    let state = enabled.next;
    for (const [date, count] of [
      ['2026-11-01', 127],
      ['2026-11-02', 284],
      ['2026-11-03', 0],
    ] as const) {
      const command = daily(date, count);
      const outcome = writeDerivedHealthSummary(state, context, command);
      expect(outcome.result).toBe(true);
      if (!outcome.next) throw new Error('Missing synthetic summary');
      state = outcome.next;
      expect(control(state)?.latest?.summary).toEqual(command.summary);
    }
    expect(writeDerivedHealthSummary(state, context, daily('2026-11-04', 24)).result).toBe(false);
    expect(writeDerivedHealthSummary(state, context, daily('2026-11-03', 100_001)).result).toBe(
      false,
    );
    const expiry = control(state)?.latest?.expiresAt;
    const corrected = writeDerivedHealthSummary(
      state,
      { ...context, now: new Date('2026-11-10T12:00:00Z') },
      daily('2026-11-03', 31),
    );
    expect(control(corrected.next)?.latest).toMatchObject({
      expiresAt: expiry,
      summary: { count: 31 },
    });
    const atBoundary = { ...context, now: new Date('2026-12-03T00:00:00Z') };
    expect(control(corrected.next, atBoundary)?.latest).toBeNull();
    expect(pruneDerivedHealth(corrected.next ?? null, atBoundary.now)?.summaries).toEqual([]);
    expect(writeDerivedHealthSummary(state, atBoundary, daily('2026-11-03', 12)).result).toBe(
      false,
    );
  });
});
