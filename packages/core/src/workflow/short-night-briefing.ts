import { deviceWakeRevision } from './wake-brief-authorization.js';

interface ShortNightObservation {
  ownerId: string;
  day: string;
  timezone: string;
  receivedAt: Date;
  shortNight: boolean;
  consentRevision: string;
}

/** The optional provider supplies a completed observation and its separate consent. */
export interface ShortNightBriefingSource {
  read(ownerId: string, day: string): Promise<ShortNightObservation | null>;
  isAuthorized(ownerId: string, consentRevision: string): Promise<boolean>;
}

export async function shouldOfferLighterDay(
  source: ShortNightBriefingSource,
  owner: { id: string; timezone: string },
  day: string,
  briefingStartedAt: Date,
  isEnabled: () => Promise<boolean>,
): Promise<boolean> {
  try {
    if (!(await isEnabled())) return false;
    const observation = await source.read(owner.id, day);
    return (
      observation?.shortNight === true &&
      observation.ownerId === owner.id &&
      observation.day === day &&
      observation.timezone === owner.timezone &&
      Number.isFinite(observation.receivedAt.getTime()) &&
      observation.receivedAt <= briefingStartedAt &&
      deviceWakeRevision.safeParse(observation.consentRevision).success &&
      (await isEnabled()) &&
      (await source.isAuthorized(owner.id, observation.consentRevision))
    );
  } catch {
    return false;
  }
}
