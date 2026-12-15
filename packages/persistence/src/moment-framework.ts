/** A source producer supplies these values only after establishing its own authority. */
export interface MomentFactors {
  consequence: 0 | 1 | 2 | 3;
  urgency: number;
  confidence: number;
  novelty: number;
  preference: number;
}

const isUnitFactor = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;

/** Apply a preference to a base score without reviving an ineligible candidate. */
export function weightMomentScore(score: number, preference: number): number {
  return Number.isFinite(score) && score > 0 && score <= 3 && isUnitFactor(preference)
    ? score * preference
    : 0;
}

export function scoreMoment(factors: MomentFactors): number {
  return evaluateMomentScore(factors) ?? 0;
}

function evaluateMomentScore(factors: MomentFactors): number | null {
  const { consequence, urgency, confidence, novelty, preference } = factors;
  if (
    !Number.isInteger(consequence) ||
    consequence < 0 ||
    consequence > 3 ||
    ![urgency, confidence, novelty, preference].every(isUnitFactor)
  )
    return null;
  return weightMomentScore(consequence * urgency * confidence * novelty, preference);
}

export type MomentHorizon = 'digest' | 'interrupt';

export const MOMENT_HORIZON_HOURS = { interrupt: 6, digest: 14 * 24 } as const;

export function momentHorizonEnd(now: Date, horizon: MomentHorizon): Date {
  const hours = MOMENT_HORIZON_HOURS[horizon];
  return new Date(now.getTime() + hours * 3_600_000);
}

export function inMomentHorizon(at: Date, now: Date, horizon: MomentHorizon): boolean {
  return at >= now && at <= momentHorizonEnd(now, horizon);
}

/** Baseline consequence for each original kind. The source producer establishes eligibility
 * and its civil lead (for example school time, or the due day) before submitting a candidate.
 * A stage is its own occurrence; sharing a channel never merges two source identities.
 */
export const momentConsequences = {
  'leave-by': 3,
  'conflict-proposal': 3,
  'change-digest': 2,
  'weather-impact': 2,
  'occasion-lead': 1,
  'gift-ship-by': 2,
  'thank-you': 1,
  'bill-due': 3,
  renewal: 2,
  'delivery-today': 2,
  'rsvp-pending': 2,
  'school-day-change': 3,
  'break-coverage': 3,
  reconnect: 1,
  'news-digest': 1,
  'sleep-aware-nudge': 1,
  'commitment-closed': 1,
  'catch-up': 2,
  'event-lead': 2,
  'commitment-due': 2,
  'mail-action': 1,
  'practice-change': 2,
  'calendar-cancelled': 3,
  'calendar-moved': 3,
  'calendar-declined': 2,
  'calendar-unverified': 1,
  'situation-change': 1,
  'thanksgiving-pack': 1,
  'trip-pack': 2,
} as const satisfies Record<string, MomentFactors['consequence']>;

export type ScoredMomentKind = keyof typeof momentConsequences;

/** Positive at the inclusive boundary. A producer awaiting a future fact, or already too late
 * for its own lead, returns no candidate instead of stretching a due time into either horizon.
 */
export function horizonUrgency(at: Date, now: Date, horizon: MomentHorizon): number {
  if (!inMomentHorizon(at, now, horizon)) return 0;
  const remaining = (at.getTime() - now.getTime()) / 3_600_000;
  return 1 / (1 + remaining / MOMENT_HORIZON_HOURS[horizon]);
}

export function scoreEligibleMoment(
  kind: ScoredMomentKind,
  evidence: Omit<MomentFactors, 'consequence'> & { consequence?: MomentFactors['consequence'] },
) {
  return evaluateEligibleMomentScore(kind, evidence) ?? 0;
}

/** Null identifies malformed factors. Zero is a valid decision to withhold. */
export function evaluateEligibleMomentScore(
  kind: ScoredMomentKind,
  evidence: Omit<MomentFactors, 'consequence'> & { consequence?: MomentFactors['consequence'] },
): number | null {
  return evaluateMomentScore({
    ...evidence,
    consequence: evidence.consequence ?? momentConsequences[kind],
  });
}
