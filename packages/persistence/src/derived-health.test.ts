import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  changeDerivedHealthConsent,
  type DerivedHealthRecord,
  derivedHealthScope,
  type HealthContext,
  type HealthSummaryCommand,
  pruneDerivedHealth,
  readDerivedHealth,
  writeDerivedHealthSummary,
} from './derived-health.js';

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
