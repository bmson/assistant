import {
  isPulseCardVerdict,
  isPulseRatingKind,
  type ReadPulseCardRatings,
  rankedMorningRatingKinds,
} from '@assistant/persistence';

/** Use feedback on at most 50 cards delivered in the preceding seven days. */
export async function readRatingPreferences(
  read: ReadPulseCardRatings | undefined,
  agentId: string,
  now: Date,
  source: 'pulse' | 'morning-stack',
): Promise<ReadonlyMap<string, number>> {
  const limit = 51;
  const votes =
    (await read?.({
      agentId,
      since: new Date(+now - 7 * 24 * 60 * 60_000),
      until: now,
      limit,
      source,
    }).catch(() => [])) ?? [];
  if (votes.length >= limit) return new Map();

  const counts = new Map<string, { useful: number; notUseful: number; snoozed: number }>();
  for (const { kind, verdict, snoozed } of votes) {
    const eligible =
      source === 'pulse' ? isPulseRatingKind(kind) : rankedMorningRatingKinds.has(kind);
    const isSnooze = source === 'pulse' && snoozed === true;
    if (!eligible || (!isPulseCardVerdict(verdict) && !isSnooze)) continue;
    const tally = counts.get(kind) ?? { useful: 0, notUseful: 0, snoozed: 0 };
    if (verdict === 'useful') tally.useful++;
    else if (verdict === 'not_useful') tally.notUseful++;
    else tally.snoozed++;
    counts.set(kind, tally);
  }
  // Snooze is a weaker timing signal than an explicit Not useful vote.
  // Two neutral votes soften a new signal and keep every eligible kind in contention.
  return new Map(
    [...counts].map(([kind, { useful, notUseful, snoozed }]) => [
      kind,
      1 - (0.5 * notUseful + 0.2 * snoozed) / (2 + useful + notUseful + snoozed),
    ]),
  );
}
