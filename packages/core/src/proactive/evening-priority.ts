import {
  EVENING_OPTIONAL_FINDINGS_LIMIT,
  horizonUrgency,
  scoreEligibleMoment,
} from '@assistant/persistence';

export interface EveningPriority {
  key: string;
  score: number;
}

export function eveningPriority(
  kind: 'weather-impact' | 'school-day-change',
  key: string,
  at: Date,
  now: Date,
): EveningPriority {
  // The producers admit only current authorized evidence. Rain probability
  // qualifies an impact separately from confidence in its source.
  return {
    key,
    score: scoreEligibleMoment(kind, {
      urgency: horizonUrgency(at, now, 'digest'),
      confidence: 1,
      novelty: 1,
      preference: 1,
    }),
  };
}

export function rankEveningPriorities(candidates: readonly EveningPriority[]) {
  const ranked = [...candidates]
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const distinct = [...new Set(ranked.map(({ key }) => key))];
  return {
    overflow: distinct.slice(EVENING_OPTIONAL_FINDINGS_LIMIT),
    selected: new Set(distinct.slice(0, EVENING_OPTIONAL_FINDINGS_LIMIT)),
  };
}

export function selectEveningPriorities(
  candidates: readonly EveningPriority[],
): ReadonlySet<string> {
  return rankEveningPriorities(candidates).selected;
}
