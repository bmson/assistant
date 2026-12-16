import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allowedAmbientDispatch,
  type NudgePolicyRepository,
  watchdogOutageNudgeChannel,
} from './nudge-policy.js';

export interface NudgePolicyFixture {
  agentId: string;
  repository: NudgePolicyRepository;
  /** Replace the owner's notification preferences; null removes the row. */
  setPrefs(
    prefs: {
      quietStartMin?: number | null;
      quietEndMin?: number | null;
      sleepStartMin?: number | null;
      sleepEndMin?: number | null;
      windDownEnabled?: boolean;
      ambientDailyCap?: number | null;
    } | null,
  ): Promise<void>;
  /** This owner's ledger rows, in any order. */
  pings(): Promise<
    Array<{
      urgency: string;
      channel: string;
      delivered: boolean;
      reason: string | null;
      createdAt: Date;
    }>
  >;
  dispose(): Promise<void>;
}

/**
 * One behavioral suite for the nudge policy, run against both adapters. The
 * cases pin the owner's time zone per test, so quiet hours and the owner-local
 * day are judged by the same clock on PostgreSQL and Firestore.
 */
export function nudgePolicyContract(
  name: string,
  fixture: () => Promise<NudgePolicyFixture>,
  skip = false,
) {
  describe.skipIf(skip)(name, () => {
    let f: NudgePolicyFixture;
    // Reykjavik is UTC year-round, so a fixed UTC clock is also the owner's.
    const utcOwner = () => ({ id: f.agentId, timezone: 'Atlantic/Reykjavik' });
    const MIDDAY = new Date('2026-08-25T12:00:00Z');
    const LATE_NIGHT = new Date('2026-08-25T23:30:00Z');
    const minutesAfter = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000);

    beforeEach(async () => {
      f = await fixture();
    });
    afterEach(async () => {
      await f?.dispose();
    });

    it('delivers everything when no prefs row exists and records the evaluation', async () => {
      await f.setPrefs(null);
      expect(
        await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: LATE_NIGHT }),
      ).toEqual({ deliver: true });
      expect(await f.pings()).toEqual([
        {
          urgency: 'ambient',
          channel: 'out-of-band',
          delivered: true,
          reason: null,
          createdAt: LATE_NIGHT,
        },
      ]);
    });

    it('never gates an interrupt, even inside quiet hours', async () => {
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60, ambientDailyCap: 1 });
      expect(
        await f.repository.evaluate(utcOwner(), {
          urgency: 'interrupt',
          channel: 'sms',
          now: LATE_NIGHT,
        }),
      ).toEqual({ deliver: true });
      expect(await f.pings()).toEqual([
        expect.objectContaining({ urgency: 'interrupt', channel: 'sms', delivered: true }),
      ]);
    });

    it('holds ambient pings from the owner-local overnight start up to the exclusive end', async () => {
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60 });
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      const evaluate = (iso: string) =>
        f.repository.evaluate(owner, { urgency: 'ambient', now: new Date(iso) });
      // In PDT these are 21:59, 22:00, 00:30, 06:59, and 07:00.
      expect(await evaluate('2026-08-26T04:59:00Z')).toEqual({ deliver: true });
      const held = { deliver: false, reason: 'quiet-hours' };
      expect(await evaluate('2026-08-26T05:00:00Z')).toEqual(held);
      expect(await evaluate('2026-08-26T07:30:00Z')).toEqual(held);
      expect(await evaluate('2026-08-26T13:59:00Z')).toEqual(held);
      expect(await evaluate('2026-08-26T14:00:00Z')).toEqual({ deliver: true });
    });

    it('holds an overnight sleep window across a clock change without spending quota', async () => {
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 7 * 60, ambientDailyCap: 1 });
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      const evaluate = (iso: string) =>
        f.repository.evaluate(owner, { urgency: 'ambient', now: new Date(iso) });
      // Both occurrences of 01:30 on the fall-back morning are inside the window.
      expect(await evaluate('2026-11-01T08:30:00Z')).toEqual({
        deliver: false,
        reason: 'sleep-window',
      });
      expect(await evaluate('2026-11-01T09:30:00Z')).toEqual({
        deliver: false,
        reason: 'sleep-window',
      });
      expect(await evaluate('2026-11-01T15:00:00Z')).toEqual({ deliver: true });
      expect(await evaluate('2026-11-01T15:01:00Z')).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
    });

    it('holds both dispatch and retry until the second occurrence of a repeated wake cutoff', async () => {
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 90, ambientDailyCap: 1 });
      const held = { deliver: false, reason: 'sleep-window' };
      const evaluate = (time: string, sleepWindowOnly = false) =>
        f.repository.evaluate(owner, {
          urgency: 'ambient',
          sleepWindowOnly,
          now: new Date(`2026-11-01T${time}Z`),
        });

      // 01:30 occurs at both 08:30 UTC and 09:30 UTC. The first is still protected.
      expect(await evaluate('08:30:00')).toEqual(held);
      expect(await evaluate('08:59:59.999', true)).toEqual(held);
      expect(await evaluate('09:00:00')).toEqual(held);
      expect(await evaluate('09:29:59.999')).toEqual(held);
      expect(await evaluate('09:30:00', true)).toEqual({
        deliver: true,
        avoidProviderStorage: true,
      });
      expect(await evaluate('09:30:00')).toEqual({ deliver: true });
      expect(await evaluate('09:31:00')).toEqual({ deliver: false, reason: 'daily-cap' });
      const pings = await f.pings();
      expect(pings).toHaveLength(5);
      expect(pings.filter(({ reason }) => reason === 'sleep-window')).toHaveLength(3);
    });

    it.each([
      { sleepStartMin: 90, windDownEnabled: false },
      { sleepStartMin: 120, windDownEnabled: true },
    ])(
      'keeps a repeated bedtime or wind-down continuous from the first start at $sleepStartMin',
      async (prefs) => {
        const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
        await f.setPrefs({ ...prefs, sleepEndMin: 30 });
        const evaluate = (time: string, urgency: 'ambient' | 'interrupt' = 'ambient') =>
          f.repository.evaluate(owner, { urgency, now: new Date(`2026-11-01T${time}Z`) });
        const held = { deliver: false, reason: 'sleep-window' };
        expect(await evaluate('08:29:59.999')).toEqual({ deliver: true });
        expect(await evaluate('08:30:00')).toEqual(held);
        expect(await evaluate('09:00:00')).toEqual(held);
        expect(await evaluate('09:00:00', 'interrupt')).toEqual({ deliver: true });
        expect(await evaluate('09:30:00')).toEqual(held);
      },
    );

    it('respects a half-hour rollback and releases a skipped spring cutoff at the clock jump', async () => {
      const evaluate = (timezone: string, utc: string) =>
        f.repository.evaluate(
          { id: f.agentId, timezone },
          { urgency: 'ambient', now: new Date(utc) },
        );
      const held = { deliver: false, reason: 'sleep-window' };
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 105 });
      // Lord Howe repeats only 01:30 through 01:59. Both cutoffs are at 01:45.
      expect(await evaluate('Australia/Lord_Howe', '2026-04-04T14:45:00Z')).toEqual(held);
      expect(await evaluate('Australia/Lord_Howe', '2026-04-04T15:15:00Z')).toEqual({
        deliver: true,
      });
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 150 });
      expect(await evaluate('America/Los_Angeles', '2026-03-08T09:59:59.999Z')).toEqual(held);
      expect(await evaluate('America/Los_Angeles', '2026-03-08T10:00:00Z')).toEqual({
        deliver: true,
      });
    });

    it('starts optional wind-down thirty minutes before the overnight window', async () => {
      const prefs = { sleepStartMin: 22 * 60, sleepEndMin: 7 * 60 };
      const evaluate = (time: string, urgency: 'ambient' | 'interrupt' = 'ambient') =>
        f.repository.evaluate(utcOwner(), { urgency, now: new Date(`2026-08-25T${time}:00Z`) });
      await f.setPrefs(prefs);
      expect(await evaluate('21:30')).toEqual({ deliver: true });
      await f.setPrefs({ ...prefs, windDownEnabled: true });
      expect(await evaluate('21:29')).toEqual({ deliver: true });
      expect(await evaluate('21:30')).toEqual({ deliver: false, reason: 'sleep-window' });
      expect(await evaluate('21:31', 'interrupt')).toEqual({ deliver: true });
      expect(
        await f.repository.evaluate(utcOwner(), {
          urgency: 'ambient',
          sleepWindowOnly: true,
          now: new Date('2026-08-25T21:45:00Z'),
        }),
      ).toEqual({ deliver: false, reason: 'sleep-window' });
      await f.setPrefs({ windDownEnabled: true });
      expect(await evaluate('21:45')).toEqual({ deliver: true });
    });

    it('prevents provider storage only for allowed ambient dispatches with a live sleep window', async () => {
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      // 21:59:59 and 22:00:00 in the owner's zone.
      const before = new Date('2026-08-26T04:59:59Z');
      const bedtime = new Date('2026-08-26T05:00:00Z');
      const answer = (now: Date) =>
        f.repository.evaluate(owner, { urgency: 'ambient', channel: 'answer-ready:bedtime', now });
      const outbox = (now: Date) =>
        f.repository.evaluate(owner, { urgency: 'ambient', sleepWindowOnly: true, now });
      const prefs = { sleepStartMin: 22 * 60, sleepEndMin: 7 * 60 };
      const protectedSend = { deliver: true, avoidProviderStorage: true };
      await f.setPrefs(prefs);
      expect(await answer(before)).toEqual(protectedSend);
      expect(await answer(before)).toEqual(protectedSend);
      expect(await outbox(before)).toEqual(protectedSend);
      const held = { deliver: false, reason: 'sleep-window' };
      expect(await answer(bedtime)).toEqual(held);
      expect(await outbox(bedtime)).toEqual(held);
      await f.setPrefs({ ...prefs, windDownEnabled: true });
      expect(await answer(before)).toEqual(held);
      expect(await outbox(before)).toEqual(held);
      // The first answer consumed the only slot. Its retry keeps that reservation.
      await f.setPrefs({ ...prefs, ambientDailyCap: 1 });
      expect(await answer(before)).toEqual(protectedSend);
      expect(await f.pings()).toHaveLength(1);
      expect(
        await f.repository.evaluate(owner, {
          urgency: 'ambient',
          channel: 'answer-ready:second',
          now: before,
        }),
      ).toEqual({ deliver: false, reason: 'daily-cap' });
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60 });
      expect(await answer(before)).toEqual({ deliver: true });
      expect(await outbox(before)).toEqual({ deliver: true });
      await f.setPrefs(null);
      expect(await answer(bedtime)).toEqual({ deliver: true });
      expect(await outbox(bedtime)).toEqual({ deliver: true });
      expect(await f.pings()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ channel: 'answer-ready:bedtime', delivered: true }),
          expect.objectContaining({
            channel: 'answer-ready:second',
            delivered: false,
            reason: 'daily-cap',
          }),
        ]),
      );
      expect(await f.pings()).toHaveLength(2);
    });

    it('leaves ordinary admission and interrupt delivery unchanged under sleep protection', async () => {
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 7 * 60 });
      expect(await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: MIDDAY })).toEqual({
        deliver: true,
      });
      expect(
        await f.repository.evaluate(utcOwner(), {
          urgency: 'interrupt',
          channel: 'answer-ready:urgent',
          now: LATE_NIGHT,
        }),
      ).toEqual({ deliver: true });
    });

    it('requires complete, valid overnight minutes for provider storage protection', () => {
      for (const prefs of [
        { sleepStartMin: 1320 },
        { sleepStartMin: 420, sleepEndMin: 1320 },
        { sleepStartMin: 420, sleepEndMin: 420 },
        { sleepStartMin: 1440, sleepEndMin: 420 },
        { sleepStartMin: 1320, sleepEndMin: -1 },
        { sleepStartMin: 1320.5, sleepEndMin: 420 },
      ]) {
        expect(allowedAmbientDispatch(prefs)).toEqual({ deliver: true });
      }
      expect(allowedAmbientDispatch({ sleepStartMin: 1439, sleepEndMin: 0 })).toEqual({
        deliver: true,
        avoidProviderStorage: true,
      });
    });

    it('rechecks the sleep window on an existing reservation and before an outbox send', async () => {
      const opts = { urgency: 'ambient' as const, channel: 'answer-ready:sleep-retry' };
      expect(await f.repository.evaluate(utcOwner(), { ...opts, now: MIDDAY })).toEqual({
        deliver: true,
      });
      await f.setPrefs({ sleepStartMin: 22 * 60, sleepEndMin: 7 * 60 });
      expect(await f.repository.evaluate(utcOwner(), { ...opts, now: LATE_NIGHT })).toEqual({
        deliver: false,
        reason: 'sleep-window',
      });
      expect(
        await f.repository.evaluate(utcOwner(), {
          urgency: 'ambient',
          sleepWindowOnly: true,
          now: LATE_NIGHT,
        }),
      ).toEqual({ deliver: false, reason: 'sleep-window' });
      expect(await f.pings()).toHaveLength(1);
    });

    it('applies a same-day window in the owner’s own zone', async () => {
      await f.setPrefs({ quietStartMin: 13 * 60, quietEndMin: 15 * 60 });
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      // 20:30Z is 13:30 in Los Angeles (PDT), 22:00Z is 15:00.
      expect(
        await f.repository.evaluate(owner, {
          urgency: 'ambient',
          now: new Date('2026-08-25T20:30:00Z'),
        }),
      ).toEqual({ deliver: false, reason: 'quiet-hours' });
      expect(
        await f.repository.evaluate(owner, {
          urgency: 'ambient',
          now: new Date('2026-08-25T22:00:00Z'),
        }),
      ).toEqual({ deliver: true });
    });

    it('treats a zero-width or half-set window as off', async () => {
      await f.setPrefs({ quietStartMin: 12 * 60, quietEndMin: 12 * 60 });
      expect(
        (await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: MIDDAY })).deliver,
      ).toBe(true);
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: null });
      expect(
        (await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: LATE_NIGHT })).deliver,
      ).toBe(true);
    });

    it('reports quiet hours before the daily cap', async () => {
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60, ambientDailyCap: 1 });
      const evaluate = (now: Date) =>
        f.repository.evaluate(utcOwner(), { urgency: 'ambient', now });
      expect(await evaluate(MIDDAY)).toEqual({ deliver: true });
      expect(await evaluate(LATE_NIGHT)).toEqual({ deliver: false, reason: 'quiet-hours' });
      expect(await evaluate(minutesAfter(MIDDAY, 1))).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
    });

    it('caps ambient pings per day; held pings and interrupts do not spend the budget', async () => {
      await f.setPrefs({ ambientDailyCap: 2 });
      const evaluate = (urgency: 'ambient' | 'interrupt', minutes: number) =>
        f.repository.evaluate(utcOwner(), { urgency, now: minutesAfter(MIDDAY, minutes) });
      expect((await evaluate('interrupt', 0)).deliver).toBe(true);
      expect((await evaluate('ambient', 1)).deliver).toBe(true);
      expect((await evaluate('ambient', 2)).deliver).toBe(true);
      expect(await evaluate('ambient', 3)).toEqual({ deliver: false, reason: 'daily-cap' });
      expect(await evaluate('ambient', 4)).toEqual({ deliver: false, reason: 'daily-cap' });
      expect((await evaluate('interrupt', 5)).deliver).toBe(true);

      const rows = await f.pings();
      expect(rows).toHaveLength(6);
      expect(rows.filter((row) => row.delivered)).toHaveLength(4);
      expect(rows.filter((row) => row.reason === 'daily-cap')).toHaveLength(2);
    });

    it('resets the cap at the owner’s local midnight, not UTC midnight', async () => {
      await f.setPrefs({ ambientDailyCap: 1 });
      const owner = { id: f.agentId, timezone: 'America/Los_Angeles' };
      const evaluate = (iso: string) =>
        f.repository.evaluate(owner, { urgency: 'ambient', now: new Date(iso) });
      // 06:30Z is 23:30 on the 24th in Los Angeles; 07:30Z is 00:30 on the 25th.
      expect((await evaluate('2026-08-25T06:30:00Z')).deliver).toBe(true);
      expect((await evaluate('2026-08-25T07:30:00Z')).deliver).toBe(true);
      expect(await evaluate('2026-08-25T23:59:00Z')).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
      // 08:00Z on the 26th is 01:00 on the 26th locally: a fresh day.
      expect((await evaluate('2026-08-26T08:00:00Z')).deliver).toBe(true);
    });

    it('reuses the answer-ready reservation and checks quiet hours again before retry', async () => {
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60, ambientDailyCap: 1 });
      const evaluate = (channel: string, now: Date) =>
        f.repository.evaluate(utcOwner(), { urgency: 'ambient', channel, now });
      expect(await evaluate('answer-ready:one', MIDDAY)).toEqual({ deliver: true });
      expect(await evaluate('answer-ready:one', minutesAfter(MIDDAY, 1))).toEqual({
        deliver: true,
      });
      expect(await evaluate('answer-ready:one', LATE_NIGHT)).toEqual({
        deliver: false,
        reason: 'quiet-hours',
      });
      expect(await evaluate('answer-ready:two', LATE_NIGHT)).toEqual({
        deliver: false,
        reason: 'quiet-hours',
      });
      expect(await evaluate('answer-ready:two', minutesAfter(LATE_NIGHT, 8 * 60))).toEqual({
        deliver: false,
        reason: 'quiet-hours',
      });
      expect(await f.pings()).toHaveLength(2);
    });

    it('applies the owner window to watchdog admission and retries', async () => {
      const evaluate = (episode: string, now: Date) =>
        f.repository.evaluate(utcOwner(), {
          urgency: 'ambient',
          channel: watchdogOutageNudgeChannel(episode, utcOwner().timezone, now),
          now,
        });
      await f.setPrefs({ quietStartMin: 22 * 60, quietEndMin: 7 * 60, ambientDailyCap: 1 });
      expect(await evaluate('watchdog-outage:1', MIDDAY)).toEqual({ deliver: true });
      expect(await evaluate('watchdog-outage:1', minutesAfter(MIDDAY, 1))).toEqual({
        deliver: true,
      });
      expect(await evaluate('watchdog-outage:2', MIDDAY)).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
      expect(await evaluate('watchdog-outage:1', LATE_NIGHT)).toEqual({
        deliver: false,
        reason: 'quiet-hours',
      });
      expect(await evaluate('watchdog-outage:3', LATE_NIGHT)).toEqual({
        deliver: false,
        reason: 'quiet-hours',
      });
      expect((await f.pings()).filter((row) => row.delivered)).toHaveLength(1);
      expect(
        await f.repository.evaluate(utcOwner(), { urgency: 'interrupt', now: LATE_NIGHT }),
      ).toEqual({ deliver: true });
    });

    it('checks a delayed watchdog against the current daily cap', async () => {
      const evaluate = (now: Date) =>
        f.repository.evaluate(utcOwner(), {
          urgency: 'ambient',
          channel: watchdogOutageNudgeChannel('watchdog-outage:4', utcOwner().timezone, now),
          now,
        });
      await f.setPrefs({ ambientDailyCap: 2 });
      expect(await evaluate(MIDDAY)).toEqual({ deliver: true });
      expect(await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: MIDDAY })).toEqual({
        deliver: true,
      });
      await f.setPrefs({ ambientDailyCap: 1 });
      expect(await evaluate(minutesAfter(MIDDAY, 1))).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
      const tomorrow = minutesAfter(MIDDAY, 24 * 60);
      expect(
        await f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: tomorrow }),
      ).toEqual({ deliver: true });
      expect(await evaluate(tomorrow)).toEqual({ deliver: false, reason: 'daily-cap' });
    });

    it('reserves an ambient-cap slot atomically across concurrent producers', async () => {
      await f.setPrefs({ ambientDailyCap: 1 });
      const decisions = await Promise.all(
        Array.from({ length: 4 }, () =>
          f.repository.evaluate(utcOwner(), { urgency: 'ambient', now: MIDDAY }),
        ),
      );
      expect(decisions.filter((decision) => decision.deliver)).toHaveLength(1);
      expect(decisions.filter((decision) => decision.reason === 'daily-cap')).toHaveLength(3);
      const rows = await f.pings();
      expect(rows).toHaveLength(4);
      expect(rows.filter((row) => row.delivered)).toHaveLength(1);
    });
  });
}
