import { createHash } from 'node:crypto';

/** A source producer supplies these values only after establishing its own authority. */
export interface MomentFactors {
  consequence: 0 | 1 | 2 | 3;
  urgency: number;
  confidence: number;
  novelty: number;
  preference: number;
}

export function scoreMoment(factors: MomentFactors): number {
  const { consequence, urgency, confidence, novelty, preference } = factors;
  return consequence * urgency * confidence * novelty * preference;
}

export type MomentHorizon = 'digest' | 'interrupt';

export const MOMENT_HORIZON_HOURS = { interrupt: 6, digest: 14 * 24 } as const;

export function momentReceiptId(agentId: string, momentKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([agentId, momentKey]))
    .digest('hex');
}

export function momentHorizonEnd(now: Date, horizon: MomentHorizon): Date {
  const hours = MOMENT_HORIZON_HOURS[horizon];
  return new Date(now.getTime() + hours * 3_600_000);
}

export function inMomentHorizon(at: Date, now: Date, horizon: MomentHorizon): boolean {
  return at >= now && at <= momentHorizonEnd(now, horizon);
}
