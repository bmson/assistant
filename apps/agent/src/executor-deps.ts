import { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';
import { estimatedCostApprovalEnabled } from '@assistant/config';
import {
  googleCalendarOAuthConfig,
  householdCalendarAuthority,
  householdCalendarProtectionEnabled,
} from '@assistant/config/google-calendar';
import { isModuleEnabled } from '@assistant/config/modules';
import {
  type ExecutorDeps,
  firestoreCodeJobUnavailable,
  readPostgresShipmentAuditSource,
} from '@assistant/core';
import { mapKitCredentials } from '@assistant/core/maps';
import { createScheduledNewsSearch } from '@assistant/core/workflow/saved-news-search';
import {
  assertPostgresInstallationOwner,
  createPostgresHouseholdCalendarConsentRepository,
  createPostgresHouseholdHandoffRepository,
  createPostgresSavedPlacesRepository,
  createPostgresScheduleRepository,
  createPostgresWeeklySignalCollection,
  postgresNewsClock,
} from '@assistant/db';
import {
  assertFirestoreInstallationOwner,
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreHouseholdHandoffRepository,
  createFirestoreSavedPlacesRepository,
  createFirestoreWeeklySignalCollection,
  FirestoreBriefingRepository,
  FirestoreOwnerAuthRepository,
  FirestoreScheduleRepository,
  observeOwnerSchoolAuditSource,
  observeOwnerSchoolPhase,
} from '@assistant/firestore';
import { calendarModule, gmailSyncEnabled, googleModule } from '@assistant/modules';
import {
  type FinalChannelDeliveryResult,
  finalChannelDelivery,
  finalChannelDeliveryReport,
  isOnCallCalendarPurpose,
  readPhoneCalendars,
  savedNewsSearchOccurrence,
  savedNewsSearchScope,
  WEEKLY_COMMITMENT_SOURCE,
  WEEKLY_OWNER_SCHOOL_SOURCE,
  WEEKLY_RENEWAL_AUDIT_SOURCE,
  WEEKLY_SHIPMENT_SOURCE,
  weeklyPulseAccountKey,
} from '@assistant/persistence';
import {
  eveningCalendarChangesReader,
  gmailThreadHeadReader,
  householdHandoffReader,
  isVerifiedOwnedGoogleCalendar,
  listEventsInWindow,
  readCalendarEvent,
  readWeeklyAuditCalendar,
  selectedHouseholdAgendaReader,
} from '@assistant/tools/modules/google';
import { scheduledNewsReader } from './briefing-news-reader.js';
import { calendarDigestObserver } from './calendar-change-digest.js';
import { readOwnerWeeklyCareCoverage } from './care-coverage.js';
import { type AgentDeps, agentServices } from './deps.js';
import { deviceSleepBriefing } from './device-sleep-briefing.js';
import { householdTravelReviewReader } from './household-travel-review.js';
import { outdoorCalendarReader } from './outdoor-calendar-reader.js';
import { renewalDigestJob } from './renewal-digest-job.js';
import { repairRepositoryReader } from './repair-repository.js';
import { savedSchoolCareSources } from './saved-school-care.js';
import { morningCareWithDuty, weeklyOnCallReader } from './weekly-on-call.js';
import { weeklyReconnectJob } from './weekly-reconnect-job.js';
import { collectWeeklyRenewalAudit } from './weekly-renewal-audit.js';
import {
  type WeeklyCalendarReader,
  type WeeklyCareCoverage,
  weeklyCalendarSelection,
  weeklyReviewJob,
} from './weekly-review-job.js';

/**
 * The in-thread version of the parked-approval notice. It deliberately does NOT
 * invite a "YES A7" reply to the email: only the SMS channel parses approval
 * codes, so promising resolution here would be an instruction the system cannot
 * honour — the same class of untruth this notice exists to prevent.
 */
export function approvalNoticeEmail(
  approvals: Array<{ shortCode: string; summary: string }>,
): string {
  return [
    'These actions are waiting for your approval:',
    ...approvals.map((a) => `- [${a.shortCode}] ${a.summary}`),
    '',
    'Approve or deny it on the Approvals page of the dashboard, or reply to my text message with YES or NO and the code. I will continue with the listed actions after your decision.',
  ].join('\n');
}

function savedNewsSearchForAgent(deps: AgentDeps) {
  const { config, db, firestoreStore: store } = deps;
  if (!deps.persistence) return undefined;
  const execution = deps.persistence.executionContext;
  return createScheduledNewsSearch({
    db,
    dispatcher: deps.dispatcher,
    repository: store
      ? new FirestoreScheduleRepository(store)
      : createPostgresScheduleRepository(db),
    async ownerScope(agentId) {
      if (
        config.RESTORE_REHEARSAL ||
        config.ASSISTANT_RELEASE_WRITES_PAUSED ||
        (!store && config.POSTGRES_SOURCE_WRITES_FENCED)
      )
        return null;
      let storage: string[];
      const ownerEpoch: string[] = [config.OWNER_AUTH_MODE];
      if (store) {
        if (agentId !== config.FIRESTORE_AGENT_ID) return null;
        await assertFirestoreInstallationOwner(store, agentId);
        if (!store.projectId || store.installationId !== config.ASSISTANT_WORKSPACE_ID) return null;
        storage = ['firestore', store.projectId, store.databaseId ?? '(default)'];
        if (config.OWNER_AUTH_MODE === 'passkey') {
          const state = await new FirestoreOwnerAuthRepository(store).state();
          if (!state.claimedAt) return null;
          ownerEpoch.push(state.claimedAt.toISOString(), String(state.sessionGeneration));
        }
      } else {
        await assertPostgresInstallationOwner(db, agentId);
        const database = new URL(config.DATABASE_URL);
        storage = ['postgres', database.host, database.pathname];
      }
      return savedNewsSearchScope({
        installationId: config.ASSISTANT_WORKSPACE_ID,
        ownerEmail: config.OWNER_EMAIL,
        storage,
        ownerEpoch,
      });
    },
    async isTaskCurrent(task) {
      const latest = await execution.getTask(task.agentId, task.id);
      const actual = savedNewsSearchOccurrence(latest?.trigger);
      const expected = savedNewsSearchOccurrence(task.trigger);
      return (
        !!actual &&
        !!expected &&
        actual.occurrenceId === expected.occurrenceId &&
        actual.newsSearchRevision === expected.newsSearchRevision &&
        latest?.status === 'running' &&
        latest.leaseToken === task.leaseToken &&
        !!latest.lockedUntil &&
        latest.lockedUntil > (store ? store.now() : await postgresNewsClock(db))
      );
    },
  });
}

/**
 * The executor wired with the installed modules' channels: final answers route
 * back through the channel the request came from (email thread reply, SMS),
 * plus approval pings. Every channel self-guards on its own conversation
 * shape, so fanning out to all of them is safe; composition order (google
 * before sms in assistant.config.ts) preserves the email-then-sms sequence
 * from the hardcoded era. This file names no provider.
 */
export function executorDeps(deps: AgentDeps, clock: () => Date = () => new Date()): ExecutorDeps {
  const services = agentServices(deps);
  const { isWakeBriefAuthorized } = deviceSleepBriefing(deps, clock);
  const channels = deps.modules.channels;
  const verifiedOwnedOnly = householdCalendarProtectionEnabled(deps.config);
  const calendarReadClient = () => {
    const google = deps.modules.requireExports(googleModule);
    return google.configured() ? google : deps.modules.requireExports(calendarModule);
  };
  const { ASSISTANT_EMAIL, OWNER_EMAIL, GOOGLE_OAUTH_CLIENT_ID, BOT_GOOGLE_REFRESH_TOKEN } =
    deps.config;
  const accountKey = weeklyPulseAccountKey(
    ASSISTANT_EMAIL,
    GOOGLE_OAUTH_CLIENT_ID,
    BOT_GOOGLE_REFRESH_TOKEN,
  );
  const weeklyAuditWritesAllowed =
    !deps.config.RESTORE_REHEARSAL && !deps.config.ASSISTANT_RELEASE_WRITES_PAUSED;
  const pulseSchedule = (agentId: string) =>
    (deps.firestoreStore
      ? new FirestoreScheduleRepository(deps.firestoreStore)
      : createPostgresScheduleRepository(deps.db)
    ).getByName(agentId, 'pulse');
  const epoch = deps.config.GOOGLE_HOUSEHOLD_CONSENT_EPOCH;
  const oauth =
    verifiedOwnedOnly &&
    epoch &&
    !deps.config.RESTORE_REHEARSAL &&
    !deps.config.ASSISTANT_RELEASE_WRITES_PAUSED
      ? googleCalendarOAuthConfig(deps.config)
      : null;
  const sharing =
    oauth &&
    (deps.firestoreStore
      ? createFirestoreHouseholdCalendarConsentRepository(deps.firestoreStore, epoch)
      : createPostgresHouseholdCalendarConsentRepository(deps.db, epoch));
  const householdConsent = async (agentId: string) => {
    if (!sharing || !oauth) return null;
    if (deps.firestoreStore) {
      if (agentId !== deps.config.FIRESTORE_AGENT_ID) return null;
    } else await assertPostgresInstallationOwner(deps.db, agentId);
    return createHouseholdCalendarConsentService({
      ownerId: agentId,
      authority: householdCalendarAuthority(deps.config),
      ownerEmail: OWNER_EMAIL,
      assistantEmail: ASSISTANT_EMAIL,
      ownerCalendarIdentity: async () =>
        (await deps.persistence?.googleCalendarConnection?.get(agentId))?.connection?.account ??
        null,
      ownerCalendar: deps.persistence?.googleCalendarConnection,
      repository: sharing,
      oauth,
      sealKey: deps.config.MCP_ENC_KEY,
      now: clock,
    });
  };
  const savedSchool = savedSchoolCareSources(deps, sharing ? householdConsent : undefined);
  const careSources = deps.careCoverageSources ?? savedSchool;
  type CalendarReader = NonNullable<ExecutorDeps['calendarReader']>;
  const calendarReader = async (
    { timeMin, timeMax, calendarIds, agentId }: Parameters<CalendarReader>[0],
    excludeCalendarIds?: readonly string[],
  ): ReturnType<CalendarReader> => {
    const client = calendarReadClient();
    if (!client.configured()) return { events: [], complete: false };
    const phoneCache = deps.persistence?.toolExecution;
    const phoneCalendars =
      agentId && phoneCache
        ? (ownerAgentId: string) => readPhoneCalendars(phoneCache, ownerAgentId)
        : undefined;
    const res = await listEventsInWindow(
      client,
      {
        timeMin,
        timeMax,
        maxResults: 50,
        ...(calendarIds ? { calendarIds, calendarIdsOnly: true } : {}),
      },
      {
        ownerEmail: deps.config.OWNER_EMAIL,
        botEmail: deps.config.ASSISTANT_EMAIL,
        agentId,
        phoneCalendars,
        verifiedOwnedOnly,
        excludeCalendarIds,
      },
    );
    return {
      // Carry the fields salience is judged from. `normalizeEvent` has
      // produced all of these all along; the port used to drop them, which is
      // why the briefing could only ever notice an overlap.
      events: res.events.map((event) => ({
        summary: event.summary,
        visibility: event.visibility,
        start: event.start,
        end: event.end,
        calendar: event.calendar,
        allDay: event.allDay,
        eventId: event.eventId,
        calendarId: event.calendarId,
        iCalUID: event.iCalUID,
        recurringEventId: event.recurringEventId,
        originalStartTime: event.originalStartTime,
        status: event.status,
        blocksTime: event.blocksTime,
        ownerParticipation: event.ownerParticipation,
        calendarPurpose: event.calendarPurpose,
        calendarTimeZone: event.calendarTimeZone,
        ownerResponse: event.ownerResponse,
        location: event.location,
        description: event.description,
        organizer: event.organizer,
        attendees: event.attendees,
      })),
      complete: res.complete,
    };
  };
  const householdCalendarPersistence =
    deps.config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED &&
    deps.config.ASSISTANT_MODULES?.some((module) => module === 'calendar' || module === 'google')
      ? deps.persistence
      : undefined;
  const assertEveningCalendarOwner = async (agentId: string) => {
    if (deps.config.PERSISTENCE_DRIVER === 'firestore') {
      if (!deps.firestoreStore || agentId !== deps.config.FIRESTORE_AGENT_ID)
        throw new Error('Evening Calendar owner is unavailable');
      await assertFirestoreInstallationOwner(deps.firestoreStore, agentId);
    } else {
      await assertPostgresInstallationOwner(deps.db, agentId);
    }
  };
  const weeklyCalendarReader: WeeklyCalendarReader = async (input) => {
    const connections = deps.persistence?.googleCalendarConnection;
    if (!connections || !input.agentId) return calendarReader(input);
    const prior = await connections.get(input.agentId);
    const selection = weeklyCalendarSelection(prior);
    // Clear on-call access changes the calendar's purpose to Ignore.
    const excluded = prior?.household?.choices
      .filter(({ purpose }) => purpose === 'ignore' || isOnCallCalendarPurpose(purpose))
      .map(({ id }) => id);
    const result = await calendarReader(input, excluded);
    const current = weeklyCalendarSelection(await connections.get(input.agentId));
    return selection.connectionId === current.connectionId &&
      selection.revision === current.revision
      ? { ...result, selection }
      : { events: [], complete: false };
  };
  const readOnCall = weeklyOnCallReader(deps);
  const weeklyCare: ExecutorDeps['weeklyCareReader'] = careSources
    ? (request, onAssessment) =>
        readOwnerWeeklyCareCoverage(
          request,
          careSources,
          deps.persistence?.toolExecution,
          onAssessment,
        )
    : undefined;
  const mayReadRenewalMail = () =>
    deps.config.EMAIL_INGEST_MODE === 'direct' &&
    gmailSyncEnabled(deps.config) &&
    deps.modules.requireExports(googleModule).configured();
  const renewalStore =
    weeklyAuditWritesAllowed && deps.firestoreStore && mayReadRenewalMail()
      ? deps.firestoreStore
      : undefined;
  const schoolStore = weeklyAuditWritesAllowed ? deps.firestoreStore : undefined;
  const schoolCollection = schoolStore
    ? createFirestoreWeeklySignalCollection(schoolStore, 'school')
    : undefined;
  return {
    db: deps.db,
    ...(renewalStore
      ? {
          weeklyRenewalRuntime: {
            family: 'renewal',
            accountKey: WEEKLY_RENEWAL_AUDIT_SOURCE,
            now: clock,
            pulseSchedule,
            collection: createFirestoreWeeklySignalCollection(renewalStore, 'renewal'),
            renewalCollect: (task) => collectWeeklyRenewalAudit(renewalStore, task),
          } satisfies NonNullable<ExecutorDeps['weeklyRenewalRuntime']>,
        }
      : {}),
    ...(schoolStore && schoolCollection
      ? {
          weeklySchoolRuntime: {
            family: 'school' as const,
            accountKey: WEEKLY_OWNER_SCHOOL_SOURCE,
            now: clock,
            pulseSchedule,
            collection: schoolCollection,
            async schoolCollect(task) {
              const grant = await schoolCollection.current(task.agentId);
              if (!grant || !task.leaseToken) return false;
              return observeOwnerSchoolAuditSource(
                schoolStore,
                { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
                grant,
              );
            },
            schoolPhase: (task, phase, verdict, attempt) =>
              observeOwnerSchoolPhase(schoolStore, task, phase, verdict, attempt),
          } satisfies NonNullable<ExecutorDeps['weeklySchoolRuntime']>,
        }
      : {}),
    ...(weeklyAuditWritesAllowed
      ? {
          weeklyShipmentRuntime: {
            family: 'shipment' as const,
            accountKey: WEEKLY_SHIPMENT_SOURCE,
            now: clock,
            pulseSchedule,
            shipmentSource: (agentId, day, now) =>
              deps.firestoreStore
                ? new FirestoreBriefingRepository(deps.firestoreStore).shipmentAuditSource(
                    agentId,
                    now,
                    day,
                  )
                : readPostgresShipmentAuditSource(deps.db, agentId, now, day),
            collection: deps.firestoreStore
              ? createFirestoreWeeklySignalCollection(deps.firestoreStore, 'shipment')
              : createPostgresWeeklySignalCollection(deps.db, 'shipment'),
          },
          weeklyCommitmentRuntime: {
            family: 'commitment' as const,
            accountKey: WEEKLY_COMMITMENT_SOURCE,
            now: clock,
            pulseSchedule,
            collection: deps.firestoreStore
              ? createFirestoreWeeklySignalCollection(deps.firestoreStore, 'commitment')
              : createPostgresWeeklySignalCollection(deps.db, 'commitment'),
          },
        }
      : {}),
    isWakeBriefAuthorized,
    ...(accountKey &&
    weeklyAuditWritesAllowed &&
    (isModuleEnabled(deps.config, 'google') || isModuleEnabled(deps.config, 'calendar'))
      ? {
          weeklySignalRuntime: {
            accountKey,
            now: clock,
            pulseSchedule,
            collection: deps.firestoreStore
              ? createFirestoreWeeklySignalCollection(deps.firestoreStore)
              : createPostgresWeeklySignalCollection(deps.db),
            readSource: ({ authority, active, from, until }) =>
              readWeeklyAuditCalendar(calendarReadClient(), {
                calendarId: authority.grant.calendarId,
                accountEmail: ASSISTANT_EMAIL,
                ownerEmail: OWNER_EMAIL,
                from,
                until,
                active,
              }),
          },
        }
      : {}),
    householdTravelReviewReader: householdTravelReviewReader(deps),
    weeklyCareReader: weeklyCare,
    morningCareReader: weeklyCare ? morningCareWithDuty(weeklyCare, readOnCall, clock) : undefined,
    persistence: deps.persistence,
    documentExtractionRepository: deps.documentExtractionRepository,
    importJobRepository: deps.importJobRepository,
    router: deps.router,
    personalReadSources: {
      holidayCalendarId: deps.config.ASSISTANT_HOLIDAY_CALENDAR_ID,
      schoolCalendarIds: deps.config.ASSISTANT_SCHOOL_CALENDAR_IDS,
      schoolSenders: deps.config.ASSISTANT_SCHOOL_SENDERS,
    },
    estimatedCostInstallationId: estimatedCostApprovalEnabled(deps.config)
      ? deps.config.ASSISTANT_WORKSPACE_ID
      : undefined,
    repairRepositoryReader: repairRepositoryReader(deps),
    newsBriefingReader: scheduledNewsReader(deps),
    weeklyReconnectJob: (task) => weeklyReconnectJob(deps, task, clock()),
    renewalDigestJob: (task) => renewalDigestJob(deps, task, clock()),
    weeklyReviewJob: (task) =>
      weeklyReviewJob(
        deps,
        task,
        clock,
        calendarReadClient().configured() ? weeklyCalendarReader : undefined,
        careSources &&
          (async (request) => {
            let witness: Omit<WeeklyCareCoverage, 'days'> | undefined;
            const coverage = await readOwnerWeeklyCareCoverage(
              request,
              careSources,
              deps.persistence?.toolExecution,
              (value) => {
                witness = value;
              },
            );
            return witness && coverage.status === 'assessed'
              ? { ...witness, days: coverage.days }
              : null;
          }),
        savedSchool?.readDismissals,
        readOnCall,
        mayReadRenewalMail,
      ),
    dispatcher: deps.dispatcher,
    savedNewsSearch: savedNewsSearchForAgent(deps),
    workspace: deps.workspace,
    documentProcessor: deps.documentProcessor,
    // Prefer the bot client, falling back to the portable calendar-only module.
    // Both absent exports report configured() false.
    ...(sharing && oauth
      ? {
          householdCalendarLink: async ({ agentId, use, timeMin, timeMax, compareWork }) => {
            const service = await householdConsent(agentId);
            return (await service?.consumerLink(use, { timeMin, timeMax }, compareWork)) ?? null;
          },
        }
      : {}),
    householdAgendaReader: householdCalendarPersistence?.googleCalendarConnection
      ? selectedHouseholdAgendaReader(deps.config, householdCalendarPersistence)
      : undefined,
    eveningSchoolWeekReader: careSources
      ? async (request) => {
          const [plan, grants] = await Promise.all([
            careSources.readPlan(request),
            careSources.readGrants(request),
          ]);
          return { plan, grants };
        }
      : undefined,
    eveningSchoolCalendarReader: householdCalendarPersistence?.googleCalendarConnection
      ? selectedHouseholdAgendaReader(deps.config, householdCalendarPersistence, 'school')
      : undefined,
    householdHandoffReader:
      householdCalendarPersistence?.googleCalendarConnection && deps.registry?.get('sms.send')
        ? householdHandoffReader({
            config: deps.config,
            persistence: householdCalendarPersistence,
            repository: deps.firestoreStore
              ? createFirestoreHouseholdHandoffRepository(deps.firestoreStore)
              : createPostgresHouseholdHandoffRepository(deps.db),
          })
        : undefined,
    thanksgivingPackSources: {
      holidayCalendarId: deps.config.ASSISTANT_HOLIDAY_CALENDAR_ID || undefined,
      schoolCalendarIds: deps.config.ASSISTANT_SCHOOL_CALENDAR_IDS,
      read: async ({ agentId, calendarIds, timeMin, timeMax, query }) => {
        const client = calendarReadClient();
        if (!client.configured() || !calendarIds.length) return { events: [], complete: false };
        const result = await listEventsInWindow(
          client,
          { calendarIds, timeMin, timeMax, query, maxResults: 50 },
          {
            agentId,
            ownerEmail: deps.config.OWNER_EMAIL,
            botEmail: deps.config.ASSISTANT_EMAIL,
            verifiedOwnedOnly,
          },
        );
        return { events: result.events, complete: result.complete };
      },
    },
    observeCalendarDigest: calendarDigestObserver(deps),
    calendarReader: weeklyCalendarReader,
    pulseConflictCalendarReader:
      deps.config.PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED &&
      !deps.config.RESTORE_REHEARSAL &&
      !deps.config.ASSISTANT_RELEASE_WRITES_PAUSED &&
      deps.persistence?.googleCalendarConnection &&
      deps.config.ASSISTANT_MODULES?.some((module) => module === 'calendar' || module === 'google')
        ? selectedHouseholdAgendaReader(deps.config, deps.persistence, 'conflict')
        : undefined,
    schoolPickupReader: savedSchool?.readMorningDismissals,
    emailThreadReader: async (input) => {
      const client = deps.modules.requireExports(googleModule);
      return gmailThreadHeadReader(client)(input);
    },
    builtInEveningLookAhead: true,
    outdoorCalendarReader: outdoorCalendarReader(deps),
    outdoorVenue: {
      credentials: mapKitCredentials(deps.config),
      places: deps.firestoreStore
        ? createFirestoreSavedPlacesRepository(deps.firestoreStore)
        : deps.config.PERSISTENCE_DRIVER === 'firestore'
          ? undefined
          : createPostgresSavedPlacesRepository(deps.db),
    },
    calendarEventReader: async (input) => {
      const client = calendarReadClient();
      if (!client.configured()) return null;
      if (
        verifiedOwnedOnly &&
        !(await isVerifiedOwnedGoogleCalendar(
          client,
          deps.config.ASSISTANT_EMAIL,
          input.calendarId,
        ))
      )
        return null;
      const event = await readCalendarEvent(client, input);
      if (
        verifiedOwnedOnly &&
        !(await isVerifiedOwnedGoogleCalendar(
          client,
          deps.config.ASSISTANT_EMAIL,
          input.calendarId,
        ))
      )
        return null;
      return event;
    },
    eveningCalendarReader: {
      list: async (input) => {
        const client = calendarReadClient();
        if (!client.configured()) return { events: [], complete: false };
        await assertEveningCalendarOwner(input.agentId);
        const result = await eveningCalendarChangesReader(client, deps.config.OWNER_EMAIL).list(
          input,
        );
        await assertEveningCalendarOwner(input.agentId);
        return result;
      },
      current: async (input) => {
        const client = calendarReadClient();
        if (!client.configured()) return null;
        await assertEveningCalendarOwner(input.agentId);
        const result = await eveningCalendarChangesReader(client, deps.config.OWNER_EMAIL).current(
          input,
        );
        await assertEveningCalendarOwner(input.agentId);
        return result;
      },
    },
    // Under Firestore, a job that still needs PostgreSQL completes benignly
    // (a task imported or queued before its port landed) rather than failing
    // into the SQL tripwire and dead-lettering.
    jobUnavailable: (job) =>
      deps.modules.jobUnavailable(job) ??
      (deps.config.PERSISTENCE_DRIVER === 'firestore' ? firestoreCodeJobUnavailable(job) : null),
    deliverFinal: async (task, text, attemptId, previous) => {
      let requiredChannel: string | null =
        task.trust === 'owner' && task.type === 'email_triage'
          ? 'email'
          : task.trust === 'owner' && task.type === 'sms_turn'
            ? 'sms'
            : null;
      // Follow-up tasks inherit their channel from the conversation binding.
      // The repositories return the conversation's channel even if the
      // provider binding was revoked, which makes a missing target a typed
      // rejection instead of a dashboard-only success.
      if (task.trust === 'owner' && task.conversationId && !requiredChannel) {
        try {
          const [email, sms] = await Promise.all([
            deps.persistence?.emailSync?.replyThread(task.conversationId),
            deps.persistence?.smsChannel?.finalDestination(task.conversationId),
          ]);
          if (email?.channel === 'email') requiredChannel = 'email';
          else if (sms?.channel === 'sms') requiredChannel = 'sms';
        } catch (error) {
          console.error('final delivery channel lookup failed', error);
          return finalChannelDeliveryReport([
            finalChannelDelivery('channel', 'rejected', attemptId, 'channel-lookup-failed'),
          ]);
        }
      }
      if (requiredChannel && task.trust === 'owner') {
        const unavailable = deps.modules.channelUnavailable(task.type);
        if (unavailable) {
          const legs = [...(previous?.legs ?? []).filter((leg) => leg.channel !== requiredChannel)];
          legs.push(
            finalChannelDelivery(
              requiredChannel,
              'rejected',
              attemptId,
              'channel-module-unavailable',
            ),
          );
          return finalChannelDeliveryReport(legs);
        }
      }

      const results: FinalChannelDeliveryResult[] = [...(previous?.legs ?? [])];
      for (const [index, channel] of channels.entries()) {
        const prior = previous?.legs.find((leg) => leg.channel === channel.name);
        if (prior && prior.status !== 'rejected') continue;
        try {
          const delivered = await channel.deliverFinal(services, task, text, attemptId);
          const existing = results.findIndex((result) => result.channel === delivered.channel);
          if (existing >= 0) results[existing] = delivered;
          else results.push(delivered);
        } catch (error) {
          // A thrown channel can fail after the provider accepted the send.
          // Preserve the attempt as ambiguous; never auto-retry it.
          console.error('final channel delivery threw; treating outcome as unknown', error);
          const channelName = channel.name ?? `channel-${index + 1}`;
          const unknown = finalChannelDelivery(
            channelName,
            'unknown',
            attemptId,
            'channel-outcome-unknown',
          );
          const existing = results.findIndex((result) => result.channel === channelName);
          if (existing >= 0) results[existing] = unknown;
          else results.push(unknown);
        }
      }
      const matchingRequired = requiredChannel
        ? results.some(
            (result) => result.channel === requiredChannel && result.status !== 'not_applicable',
          )
        : true;
      if (!matchingRequired && requiredChannel) {
        results.push(
          finalChannelDelivery(requiredChannel, 'rejected', attemptId, 'required-channel-skipped'),
        );
      }
      if (results.length === 0) {
        results.push(
          finalChannelDelivery('dashboard', 'not_applicable', attemptId, 'dashboard-only'),
        );
      }
      return finalChannelDeliveryReport(results);
    },
    // A parked approval has to reach the owner where they actually are. The
    // out-of-band ping (SMS today) goes first and is the only channel that can
    // RESOLVE an approval; the in-thread notice is what stops an
    // email-triggered request from going silent. Each notice deliverer guards
    // on its own channel, so this is a no-op for every non-email task.
    notifyApproval: async (task, approvals) => {
      await services.ownerNotifier.notifyApprovals(
        approvals.map((approval) => ({
          ...approval,
          conversationId: task.conversationId,
          purpose: task.title ?? undefined,
        })),
      );
      for (const channel of channels) {
        await channel.deliverApprovalNotice?.(services, task, approvalNoticeEmail(approvals));
      }
    },
    // `urgency` rides through to the nudge policy: absent it stays `interrupt`
    // (a dead-letter or budget stall the owner is waiting on, never held), and
    // proactive producers pass `ambient` so quiet hours and the daily cap
    // govern whether the phone actually buzzes.
    notifyOwner: (input) => services.ownerNotifier.notifyOwner(input),
  };
}
