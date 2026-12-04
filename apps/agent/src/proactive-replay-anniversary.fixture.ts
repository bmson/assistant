import { randomUUID } from 'node:crypto';
import {
  confirmReviewedFamilyOccasion,
  reviewFamilyOccasions,
} from '@assistant/application/profile';
import {
  contacts,
  createPostgresFamilyOccasionWriter,
  createPostgresGoogleCalendarConnectionRepository,
  createPostgresProfilePeopleReadRepository,
  type Db,
  googleCalendarConnections,
} from '@assistant/db';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
} from '@assistant/firestore';
import {
  FAMILY_OCCASION_SOURCE,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
} from '@assistant/persistence';
import { GoogleClient, readFamilyOccasionCalendar } from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';
import { anniversaryCalendar } from './proactive-replay-cases.js';

export async function replayAnniversary(
  db: Db,
  store: InstallationStore | undefined,
  agentId: string,
  now: Date,
) {
  const owner = {
    id: randomUUID(),
    name: 'Synthetic Occasion Owner',
    trust: 'owner',
    emails: [],
    aliases: [],
    phones: [],
    notes: '',
    relationship: '',
  };
  const calendarRepo = store
    ? createFirestoreGoogleCalendarConnectionRepository(store)
    : createPostgresGoogleCalendarConnectionRepository(db);
  const people = () =>
    store
      ? new FirestoreProfilePeopleReadRepository(store, agentId)
      : createPostgresProfilePeopleReadRepository(db, agentId, () => now);
  const writer = store
    ? new FirestoreProfileOccasionCommandRepository(store, agentId)
    : createPostgresFamilyOccasionWriter(db, agentId);
  const connectionId = randomUUID();
  const account = { email: 'household@example.invalid', subject: 'synthetic-household-account' };
  const state: GoogleCalendarConnectionState = {
    ownerId: agentId,
    adopted: true,
    version: 1,
    flow: null,
    revision: 1,
    connection: {
      id: connectionId,
      status: 'connected',
      account,
      credentialVersion: 0,
      refreshTokenEncrypted: 'synthetic-token',
      accessTokenEncrypted: null,
      accessTokenExpiresAt: null,
      refreshLease: null,
      connectedAt: now.toISOString(),
      scopes: [GOOGLE_CALENDAR_READ_SCOPE],
    },
  };
  if (store) {
    await store.doc('contacts', owner.id).set({ ...owner, createdAt: now, updatedAt: now });
    await store.doc('googleCalendarConnections', agentId).set({ agentId, state });
  } else {
    // The disposable database setup seeds a default owner contact.
    await db.update(contacts).set({ trust: 'known' }).where(eq(contacts.trust, 'owner'));
    await db.insert(contacts).values(owner);
    await db.insert(googleCalendarConnections).values({ agentId, state });
  }

  const { selected, lookalike, summary } = anniversaryCalendar;
  if (
    !(await calendarRepo.saveHousehold(agentId, connectionId, null, {
      revision: randomUUID(),
      choices: [
        { id: selected.id, purpose: 'household' },
        { id: lookalike.id, purpose: 'ignore' },
      ],
    }))
  )
    throw new Error('Could not configure the synthetic Household calendar');

  const anniversaries = async () =>
    (await people().listOccasions(owner.id)).filter(({ kind }) => kind === 'anniversary');
  const initial = await anniversaries();
  const requests: string[] = [];
  const calendar = await readFamilyOccasionCalendar(
    calendarRepo,
    (_connectionId, authorizeRequest) =>
      new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        maxRetries: 0,
        tokenProvider: { accessToken: async () => 'synthetic', authorizeRequest, cursorSecret: '' },
        fetch: async (input, request) => {
          const url = new URL(String(input));
          if (url.hostname !== 'www.googleapis.com' || request?.method !== 'GET')
            throw new Error('Unexpected synthetic Calendar request');
          requests.push(url.pathname);
          for (const source of [selected, lookalike]) {
            if (url.pathname === `/calendar/v3/users/me/calendarList/${source.id}`)
              return Response.json({
                id: source.id,
                accessRole: 'owner',
                dataOwner: account.email,
                summary: source.label,
              });
            if (url.pathname === `/calendar/v3/calendars/${source.id}/events`) {
              const query = url.searchParams.get('q');
              if (query === 'birthday') return Response.json({ items: [] });
              if (query === 'anniversary') {
                const start = Date.parse(url.searchParams.get('timeMin') ?? '');
                const end = Date.parse(url.searchParams.get('timeMax') ?? '');
                const eventStart = Date.parse(source.date);
                const items =
                  eventStart >= start && eventStart < end
                    ? [{ summary, start: { date: source.date }, status: 'confirmed' }]
                    : [];
                return Response.json({ items });
              }
            }
          }
          throw new Error('Unexpected synthetic Calendar endpoint');
        },
      }),
    agentId,
    now,
  );

  const review = await reviewFamilyOccasions(people(), calendar.events, '');
  const row = review.rows.find(
    ({ person, kind }) => person.id === owner.id && kind === 'anniversary',
  );
  const candidates = row?.candidates ?? [];
  const choice = candidates.find(
    ({ month, day, sources, details }) =>
      month === selected.month &&
      day === selected.day &&
      sources.includes('Calendar') &&
      details.includes(summary),
  );
  const beforeConfirmation = await anniversaries();
  const saved =
    row && choice && initial.length === 0 && beforeConfirmation.length === 0
      ? await confirmReviewedFamilyOccasion(people(), writer, {
          contactId: row.person.id,
          kind: row.kind,
          month: String(choice.month),
          day: String(choice.day),
          deceased: false,
          expected: row.expected,
        })
      : null;
  const afterConfirmation = await anniversaries();
  const [record] = afterConfirmation;
  return {
    calendarStatus: calendar.status,
    calendarRequests: JSON.stringify(requests),
    calendarEventCount: calendar.events.length,
    selectedEventDate:
      calendar.events.find(
        (event) => event.calendar === selected.label && event.summary === summary,
      )?.start ?? null,
    lookalikeRequested: requests.some(
      (path) => path.endsWith(`/${lookalike.id}`) || path.endsWith(`/${lookalike.id}/events`),
    ),
    anniversaryCandidateCount: candidates.length,
    lookalikeProposed: review.rows.some(
      ({ kind, candidates }) =>
        kind === 'anniversary' &&
        candidates.some(({ month, day }) => month === lookalike.month && day === lookalike.day),
    ),
    reviewedChoiceMatches: Boolean(choice),
    initialAnniversaryCount: initial.length,
    beforeConfirmationCount: beforeConfirmation.length,
    afterConfirmationCount: afterConfirmation.length,
    confirmationId: saved?.id ?? null,
    readbackId: record?.id ?? null,
    receiptMatchesReadback: Boolean(saved && saved.id === record?.id),
    readbackOwnerMatches: record?.contactId === owner.id,
    readbackMonth: record?.month ?? null,
    readbackDay: record?.day ?? null,
    readbackYear: record?.year ?? null,
    readbackRecurrence: record?.recurrence ?? null,
    readbackOwnerConfirmed: record?.ownerConfirmed ?? null,
    readbackQuarantined: record?.quarantined ?? null,
    readbackFromFamilyReview: record?.source === FAMILY_OCCASION_SOURCE,
  };
}
