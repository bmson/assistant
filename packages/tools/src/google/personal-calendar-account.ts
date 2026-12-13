import { createHmac } from 'node:crypto';
import type { Config } from '@assistant/config';
import { householdCalendarProtectionEnabled } from '@assistant/config/google-calendar';
import {
  getGoogleCalendarAccessToken,
  googleCalendarOAuthConfig,
  googleCalendarWriteContractReady,
  reportGoogleCalendarReadFailure,
} from '@assistant/core/google-calendar-oauth';
import { type ExecutionPersistence, GOOGLE_CALENDAR_WRITE_SCOPE } from '@assistant/persistence';
import { listEventsInWindow } from './calendar.js';
import type { PersonalCalendarReadAccount } from './calendar-connection.js';
import { GoogleClient } from './client.js';

export class PersonalCalendarSelectionChanged extends Error {
  constructor() {
    super('The calendar selection changed. Start this calendar read again.');
  }
}

/** Optional connection authority. No account or configuration is required at boot. */
export function personalCalendarAccountResolver(
  config: Config,
  persistence: Pick<
    ExecutionPersistence,
    'googleCalendarConnection' | 'listHouseholdCalendarContacts'
  >,
  options: { includeAttribution?: boolean } = {},
): ((agentId: string) => Promise<PersonalCalendarReadAccount | null>) | undefined {
  const oauth = googleCalendarOAuthConfig(config);
  const repository = persistence?.googleCalendarConnection;
  if (!repository) return undefined;
  const readSettings = (agentId: string) =>
    options.includeAttribution !== false &&
    config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED &&
    repository.getHousehold
      ? repository.getHousehold(agentId)
      : repository.get(agentId);
  return async (agentId) => {
    const state = await readSettings(agentId);
    if (!state?.adopted && !state?.connection) return null;
    if (!oauth) {
      throw new Error('Personal Google Calendar access is unavailable on this assistant server.');
    }
    const connection = state?.connection;
    if (!connection || connection.status === 'reconnect_required') {
      throw new Error(
        'Reconnect your personal Google Calendar in Settings, or explicitly use the assistant account.',
      );
    }
    const connectionId = connection.id;
    const cursorSecret = createHmac('sha256', config.MCP_ENC_KEY)
      .update(JSON.stringify([agentId, connectionId, connection.account.subject]))
      .digest('hex');
    const assertCalendarSettingsCurrent = async () => {
      const current = await readSettings(agentId);
      if (
        current?.connection?.id !== connectionId ||
        current.connection.account.subject !== connection.account.subject ||
        current.connection.status !== 'connected' ||
        current.household?.revision !== state.household?.revision
      )
        throw new PersonalCalendarSelectionChanged();
    };
    return {
      ...connection.account,
      connectionId,
      assertCalendarSettingsCurrent,
      household: {
        // Absence of current choices never widens an adopted personal read.
        settings: state.household ?? { revision: connectionId, choices: [] },
        connectionId,
        contacts: () =>
          config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED
            ? (persistence.listHouseholdCalendarContacts?.(agentId) ?? Promise.resolve([]))
            : Promise.resolve([]),
      },
      calendarWrite:
        googleCalendarWriteContractReady() &&
        connection.status === 'connected' &&
        connection.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE),
      client: new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        tokenProvider: {
          cursorSecret,
          authorizeRequest: async (url, method) => {
            const latest = await readSettings(agentId);
            const current = latest?.connection;
            if (
              !current ||
              current.id !== connectionId ||
              current.account.subject !== connection.account.subject ||
              current.status !== 'connected'
            )
              throw new Error('The personal Calendar connection changed. Review the action again.');
            if (
              method === 'GET' ||
              method === 'HEAD' ||
              (method === 'POST' && url === 'https://www.googleapis.com/calendar/v3/freeBusy')
            ) {
              if (latest?.household?.revision !== state.household?.revision)
                throw new PersonalCalendarSelectionChanged();
              return;
            }
            if (
              !googleCalendarWriteContractReady() ||
              !current.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE)
            )
              throw new Error('Enable optional Calendar event-write access in Settings first.');
          },
          requestFailed: (failure) =>
            reportGoogleCalendarReadFailure({
              repository,
              ownerId: agentId,
              connectionId,
              ...failure,
            }),
          accessToken: async (forceRefresh = false, rejectedAccessToken) => {
            const access = await getGoogleCalendarAccessToken({
              repository,
              ownerId: agentId,
              config: oauth,
              expectedConnectionId: connectionId,
              forceRefresh,
              rejectedAccessToken: forceRefresh ? rejectedAccessToken : undefined,
            });
            if (access.connectionId !== connectionId) {
              throw new Error(
                'The Google Calendar connection changed. Start this calendar read again.',
              );
            }
            return { accessToken: access.accessToken, credentialVersion: access.credentialVersion };
          },
        },
      }),
    };
  };
}

/** Read only the selected personal household detail sources for briefing.
 * Work free/busy is checked separately when each adult can be identified. */
export function selectedHouseholdAgendaReader(
  config: Config,
  persistence: Pick<
    ExecutionPersistence,
    'googleCalendarConnection' | 'listHouseholdCalendarContacts'
  >,
  scope: 'household' | 'school' | 'conflict' = 'household',
) {
  const resolve = personalCalendarAccountResolver(config, persistence, {
    // Conflict matching uses the signed-in owner's response. It neither
    // reads attribution nor binds the independent attribution revision.
    includeAttribution: scope !== 'conflict',
  });
  return async ({
    agentId,
    timeMin,
    timeMax,
  }: {
    agentId: string;
    timeMin: Date;
    timeMax: Date;
  }) => {
    const personal = await resolve?.(agentId);
    if (!personal?.household || !personal.assertCalendarSettingsCurrent) return null;
    if (
      scope === 'conflict' &&
      (!personal.connectionId ||
        personal.email.toLowerCase() !== config.OWNER_EMAIL.trim().toLowerCase())
    )
      return null;
    const calendarIds = personal.household.settings.choices
      .filter(({ purpose }) =>
        scope === 'school'
          ? purpose === 'school'
          : ['household', 'school', 'activity', 'holidays'].includes(purpose),
      )
      .map(({ id }) => id)
      .filter((id) => scope !== 'conflict' || !id.startsWith('iphone:'));
    if (!calendarIds.length) return null;
    const agenda = await listEventsInWindow(
      personal.client,
      { timeMin, timeMax, maxResults: 50, ...(scope !== 'household' ? { calendarIds } : {}) },
      {
        ownerEmail: personal.email,
        agentId,
        household:
          scope === 'conflict'
            ? {
                ...personal.household,
                settings: {
                  ...personal.household.settings,
                  choices: personal.household.settings.choices.filter(({ id }) =>
                    calendarIds.includes(id),
                  ),
                },
                contacts: async () => [],
              }
            : personal.household,
        calendarIds,
        verifiedOwnedOnly: scope === 'conflict' || householdCalendarProtectionEnabled(config),
      },
    );
    await personal.assertCalendarSettingsCurrent();
    return scope === 'conflict' && personal.connectionId
      ? {
          ...agenda,
          selection: {
            connectionId: personal.connectionId,
            revision: personal.household.settings.revision,
          },
        }
      : agenda;
  };
}
