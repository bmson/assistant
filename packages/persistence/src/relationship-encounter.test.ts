import { describe, expect, it } from 'vitest';
import type { CadenceContact } from './relationship-cadence.js';
import {
  type AuthorizedEncounterEvent,
  confirmRelationshipEncounter,
  observedRelationshipEncounter,
  reviewRelationshipEncounter,
  withdrawRelationshipEncounter,
} from './relationship-encounter.js';

const now = new Date('2026-12-02T18:00:00Z');
const avery = {
  id: 'f6519b59-69f1-43a3-bbc4-6608c3c7d91a',
  name: 'Avery Quinn',
  identityAuthority: 'owner',
  trust: 'known',
  emails: ['avery@example.test'],
} satisfies CadenceContact;
const lookalike = {
  ...avery,
  id: 'bf51f5fc-aaa4-45a4-9556-65e752fa82e0',
  emails: ['other-avery@example.test'],
};
const event: AuthorizedEncounterEvent = {
  authority: 'fixture-own-calendar-connection',
  calendarId: 'fictional-calendar',
  eventId: 'fictional-instance',
  recurringEventId: 'fictional-series',
  originalStartTime: '2026-11-18T20:00:00Z',
  start: '2026-11-18T21:00:00Z',
  end: '2026-11-18T22:00:00Z',
  status: 'confirmed',
  attendeeEmails: avery.emails,
};
const review = (source = event, people: CadenceContact[] = [avery, lookalike]) =>
  reviewRelationshipEncounter(source, avery.id, people, now);

describe('confirming a past calendar encounter', () => {
  it('uses the actual event date and requires the same recurring occurrence at confirmation', () => {
    const shown = review();
    expect(shown?.occurredAt).toBe('2026-11-18T21:00:00.000Z');
    if (!shown) throw new Error('Missing review');
    const differentOccurrence = review({ ...event, originalStartTime: '2026-11-25T20:00:00Z' });
    expect(differentOccurrence?.occurrenceKey).not.toBe(shown.occurrenceKey);
    expect(confirmRelationshipEncounter(shown, differentOccurrence, now)).toBeNull();
    expect(confirmRelationshipEncounter(shown, review(), now)).toMatchObject({
      personId: avery.id,
      confirmedAt: now.toISOString(),
    });
  });

  it('rejects a same-name guess, shared attendee address and unresolved event time', () => {
    expect(reviewRelationshipEncounter(event, lookalike.id, [avery, lookalike], now)).toBeNull();
    expect(review(event, [avery, { ...lookalike, emails: avery.emails }])).toBeNull();
    expect(review({ ...event, start: '2026-11-18T21:00:00' })).toBeNull();
    expect(review({ ...event, originalStartTime: undefined })).toBeNull();
    expect(review({ ...event, end: '2026-12-03T00:00:00Z' })).toBeNull();
  });

  it('requires the current source and never revives a withdrawal from the event alone', () => {
    const target = review();
    if (!target) throw new Error('Missing review');
    const saved = confirmRelationshipEncounter(target, review(), now);
    if (!saved) throw new Error('Missing confirmation');
    expect(observedRelationshipEncounter(saved, review(), now)?.occurredAt).toBe(target.occurredAt);
    expect(observedRelationshipEncounter(saved, null, now)).toBeNull();
    expect(
      observedRelationshipEncounter(saved, review({ ...event, authority: 'replaced' }), now),
    ).toBeNull();
    const withdrawn = withdrawRelationshipEncounter(saved, now);
    expect(observedRelationshipEncounter(withdrawn, review(), now)).toBeNull();
    expect(withdrawRelationshipEncounter(withdrawn, new Date(now.getTime() + 1000))).toBe(
      withdrawn,
    );
  });
});
