import { personAgendaOccasions, personAgendaWindow } from '@assistant/application/person-agenda';
import { loadConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleReadRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { authenticateMobileOwner, mobileJson, mobileUnauthorized } from '@/mobile-auth';
import {
  getAgentTimezone,
  getFirestoreInstallationStore,
  getGoogleHouseholdCalendarService,
  getPostgresPersonAgendaPeople,
} from './server';

const unavailableCalendar = { state: 'unavailable', unresolved: false, events: [] } as const;

export async function readMobilePersonAgenda(
  request: Request,
  personId: string,
  query: URLSearchParams,
) {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  const instant = query.get('anchor') ?? '';
  const anchor = new Date(instant);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(instant) ||
    !Number.isFinite(anchor.getTime())
  ) {
    return mobileJson({ error: 'Invalid agenda date' }, { status: 400 });
  }

  const { ownerId } = owner;
  try {
    const config = loadConfig();
    const store =
      config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
    const fence = store ? await readPrivacyErasureFence(store, ownerId) : null;
    const people = store
      ? new FirestoreProfilePeopleReadRepository(store, ownerId)
      : getPostgresPersonAgendaPeople(ownerId);
    const person = await people.getContact(personId);
    if (!person || person.trust === 'owner')
      return mobileJson({ error: 'Person unavailable' }, { status: 404 });
    const timeZone = await getAgentTimezone(true);
    if (query.has('timeZone') && query.get('timeZone') !== timeZone) {
      return mobileJson({ error: 'Calendar time zone changed' }, { status: 409 });
    }
    const range = personAgendaWindow(anchor, timeZone);
    const [calendar, occasions] = await Promise.all([
      config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED
        ? Promise.resolve()
            .then(() => getGoogleHouseholdCalendarService().personAgenda(ownerId, personId, range))
            .catch(() => unavailableCalendar)
        : unavailableCalendar,
      people.listOccasions(personId).then(
        (rows) => ({
          state: 'complete',
          items: personAgendaOccasions(rows, ownerId, personId, range.startDay, range.endDay),
        }),
        () => ({ state: 'unavailable', items: [] }),
      ),
    ]);
    const current = await people.getContact(personId);
    if (!current) return mobileJson({ error: 'Person unavailable' }, { status: 404 });
    if (current.identityRevision !== person.identityRevision)
      return mobileJson({ error: 'Person changed' }, { status: 409 });
    if (store) await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return mobileJson({
      personId,
      name: person.name,
      relationship: person.relationship,
      range,
      calendar: { ...calendar, unresolved: 'unresolved' in calendar && calendar.unresolved },
      occasions,
      openItems: 'unlinked',
    });
  } catch {
    return mobileJson({ error: 'Person agenda unavailable' }, { status: 503 });
  }
}
