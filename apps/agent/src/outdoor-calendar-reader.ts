import { googleHouseholdExtendedPurposesReady } from '@assistant/config/google-calendar';
import {
  getGoogleCalendarAccessToken,
  googleCalendarOAuthConfig,
  reportGoogleCalendarReadFailure,
} from '@assistant/core/google-calendar-oauth';
import { assertPostgresInstallationOwner } from '@assistant/db';
import { assertFirestoreInstallationOwner } from '@assistant/firestore';
import { GOOGLE_CALENDAR_READ_SCOPE, type OutdoorCalendarAuthority } from '@assistant/persistence';
import {
  fetchOutdoorCalendarPage,
  fetchOutdoorCalendarSource,
  GoogleClient,
} from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';

const CALENDAR_BUDGET_MS = 20_000;
const SOURCE_CHECK_MS = 4_000;

/** The B2 detail selection is the only source authority for B6. */
export function outdoorCalendarReader(deps: AgentDeps) {
  if (!deps.config.GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED) return undefined;
  const repository = deps.persistence?.googleCalendarConnection;
  const oauth = googleCalendarOAuthConfig(deps.config);
  if (!repository || !oauth) return undefined;
  const connectionRepository = repository;
  const oauthConfig = oauth;
  const ownerEmail = deps.config.OWNER_EMAIL.trim().toLowerCase();

  return async ({
    agentId,
    timeMin,
    timeMax,
    calendarIds,
  }: {
    agentId: string;
    timeMin: Date;
    timeMax: Date;
    calendarIds?: ReadonlySet<string>;
  }) => {
    async function assertOwner() {
      if (deps.config.PERSISTENCE_DRIVER === 'firestore') {
        if (!deps.firestoreStore || agentId !== deps.config.FIRESTORE_AGENT_ID)
          throw new Error('Outdoor Calendar owner changed');
        await assertFirestoreInstallationOwner(deps.firestoreStore, agentId);
      } else {
        await assertPostgresInstallationOwner(deps.db, agentId);
      }
    }
    await assertOwner();
    const state = await repository.get(agentId);
    const connection = state?.connection;
    const selection = state?.household;
    if (
      state?.ownerId !== agentId ||
      connection?.status !== 'connected' ||
      connection.account.email.toLowerCase() !== ownerEmail ||
      !connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) ||
      !selection
    )
      return null;
    const allowed = new Set(['household']);
    if (googleHouseholdExtendedPurposesReady(deps.config)) {
      for (const purpose of ['school', 'activity', 'holidays']) allowed.add(purpose);
    }
    const choices = selection.choices.filter(
      ({ id, purpose }) =>
        (!calendarIds || calendarIds.has(id)) && !id.startsWith('iphone:') && allowed.has(purpose),
    );
    if (!choices.length) return null;
    const connectionId = connection.id;
    const subject = connection.account.subject;
    const revision = selection.revision;

    async function assertCurrent(id?: string, purpose?: string) {
      await assertOwner();
      const current = await connectionRepository.get(agentId);
      if (
        current?.ownerId !== agentId ||
        current.connection?.id !== connectionId ||
        current.connection.status !== 'connected' ||
        current.connection.account.subject !== subject ||
        current.connection.account.email.toLowerCase() !== ownerEmail ||
        !current.connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) ||
        current.household?.revision !== revision ||
        (id !== undefined &&
          !current.household.choices.some((entry) => entry.id === id && entry.purpose === purpose))
      )
        throw new Error('Outdoor Calendar selection changed');
    }

    function client(authorizeRequest: () => Promise<void>) {
      return new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        maxRetries: 0,
        tokenProvider: {
          cursorSecret: '',
          authorizeRequest,
          accessToken: (forceRefresh, rejectedAccessToken) =>
            getGoogleCalendarAccessToken({
              repository: connectionRepository,
              ownerId: agentId,
              config: oauthConfig,
              expectedConnectionId: connectionId,
              forceRefresh,
              rejectedAccessToken,
            }),
          requestFailed: (failure) =>
            reportGoogleCalendarReadFailure({
              repository: connectionRepository,
              ownerId: agentId,
              connectionId,
              ...failure,
            }),
        },
      });
    }

    const metadata = client(() => assertCurrent());
    const signal = AbortSignal.timeout(CALENDAR_BUDGET_MS);
    type Event = Awaited<ReturnType<typeof fetchOutdoorCalendarPage>>['events'][number] & {
      isAuthorized: () => Promise<boolean>;
      calendarAuthority: OutdoorCalendarAuthority;
    };
    const events: Event[] = [];
    let complete = true;
    for (const { id, purpose } of choices) {
      if (signal.aborted) {
        complete = false;
        break;
      }
      async function source(checkSignal: AbortSignal) {
        await assertCurrent(id, purpose);
        const row = await fetchOutdoorCalendarSource(metadata, id, checkSignal);
        await assertCurrent(id, purpose);
        return row.id === id &&
          row.deleted !== true &&
          row.accessRole === 'owner' &&
          (row.dataOwner ? row.dataOwner.toLowerCase() === ownerEmail : row.primary === true)
          ? {
              id,
              name: row.summary || 'Selected calendar',
              accessRole: 'owner',
              timeZone: row.timeZone,
            }
          : null;
      }
      const isAuthorized = () =>
        source(AbortSignal.timeout(SOURCE_CHECK_MS)).then(Boolean, () => false);
      const calendarAuthority = {
        connectionId,
        accountSubject: subject,
        accountEmail: ownerEmail,
        revision,
        calendarId: id,
        purpose,
      };
      const sourceEvents = new Map<string, Event>();
      try {
        const calendar = await source(signal);
        if (!calendar) continue;
        const details = client(async () => {
          if (!(await source(signal)))
            throw new Error('Outdoor Calendar source permission changed');
        });
        const requestedTokens = new Set<string>();
        let pageToken: string | undefined;
        do {
          const page = await fetchOutdoorCalendarPage(details, calendar, {
            timeMin,
            timeMax,
            pageToken,
            signal,
          });
          if (!(await source(signal)))
            throw new Error('Outdoor Calendar source permission changed');
          for (const event of page.events) {
            const key = JSON.stringify([event.eventId, event.start]);
            if (!sourceEvents.has(key) || event.visibility) {
              sourceEvents.set(key, { ...event, isAuthorized, calendarAuthority });
            }
          }
          pageToken = page.nextPageToken;
          if (!pageToken) break;
          if (requestedTokens.has(pageToken)) break;
          requestedTokens.add(pageToken);
        } while (!signal.aborted);
        if (pageToken) complete = false;
      } catch {
        complete = false;
      }
      // A failed later page keeps earlier pages only while the source is still authorized.
      if (sourceEvents.size && (await isAuthorized())) {
        for (const event of sourceEvents.values()) events.push(event);
      } else if (sourceEvents.size) complete = false;
    }
    return { events, complete };
  };
}
