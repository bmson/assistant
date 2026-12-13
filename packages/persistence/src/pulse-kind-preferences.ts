export const pulseMomentKinds = {
  'event-lead': 'Upcoming events',
  'mail-action': 'Ordinary mail follow-ups',
  'practice-change': 'Practice changes',
  'bill-due': 'Bills due',
  'commitment-due': 'Commitments due',
  'commitment-closed': 'Completed email follow-ups',
  'situation-change': 'Situation updates',
  'calendar-unverified': 'Unverified calendar changes',
  'calendar-cancelled': 'Calendar cancellations',
  'calendar-moved': 'Calendar moves',
  'calendar-declined': 'Calendar declines',
} as const;

export type PulseMomentKind = keyof typeof pulseMomentKinds;
export type PulseKindChanges = Partial<Record<PulseMomentKind, boolean>>;

export function isPulseMomentKind(value: string): value is PulseMomentKind {
  return Object.hasOwn(pulseMomentKinds, value);
}

export function readDisabledPulseKinds(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((kind) => typeof kind !== 'string'))
    throw new Error('Saved Pulse kind preferences are invalid');
  return value;
}

export function mergePulseKindChanges(saved: string[], changes: PulseKindChanges): string[] {
  const disabled = new Set(saved);
  for (const [kind, enabled] of Object.entries(changes)) {
    if (!isPulseMomentKind(kind) || typeof enabled !== 'boolean')
      throw new Error('Invalid Pulse kind preference');
    if (enabled) disabled.delete(kind);
    else disabled.add(kind);
  }
  return [...disabled];
}

export function isPulseKindDisabled(
  kind: string,
  hasSecurityIncident: boolean,
  saved: unknown,
): boolean {
  const preferenceKind = kind === 'conflict-proposal' ? 'event-lead' : kind;
  return (
    isPulseMomentKind(preferenceKind) &&
    !hasSecurityIncident &&
    readDisabledPulseKinds(saved).includes(preferenceKind)
  );
}
