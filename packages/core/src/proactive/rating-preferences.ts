import {
  isPulseCardVerdict,
  isPulseRatingKind,
  type ReadPulseCardRatings,
  rankedMorningRatingKinds,
} from '@assistant/persistence';

/** Use at most 50 saved votes from the last seven days for this surface. */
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

  const counts = new Map<string, { useful: number; notUseful: number }>();
  for (const { kind, verdict } of votes) {
    const eligible =
      source === 'pulse' ? isPulseRatingKind(kind) : rankedMorningRatingKinds.has(kind);
    if (!eligible || !isPulseCardVerdict(verdict)) continue;
    const tally = counts.get(kind) ?? { useful: 0, notUseful: 0 };
    if (verdict === 'useful') tally.useful++;
    else tally.notUseful++;
    counts.set(kind, tally);
  }
  // Two neutral votes soften a new rating. Useful votes recover a reduced
  // weight, while even repeated negative votes leave a candidate eligible.
  return new Map(
    [...counts].map(([kind, { useful, notUseful }]) => [
      kind,
      1 - (0.5 * notUseful) / (2 + useful + notUseful),
    ]),
  );
}
