import { randomUUID } from 'node:crypto';
import {
  createCommitmentReminderService,
  createPostgresCommitmentReminderService,
} from '@assistant/application/commitments';
import {
  createNewsProfileService,
  type NewsProfileEdit,
} from '@assistant/application/news-profile';
import { selectNewsStories, selectObservedNewsStory } from '@assistant/application/news-selection';
import { leaveTripsEnabled } from '@assistant/config';
import { isModuleEnabled } from '@assistant/config/modules';
import { getTaskQueue } from '@assistant/core/queue';
import {
  createPostgresLeaveTripRepository,
  createPostgresPayrollSourceRepository,
  createPostgresRelationshipCadenceRepository,
  previousPostgresNews,
  readPostgresNewsClaim,
  readPostgresSavedBriefing,
} from '@assistant/db';
import {
  createFirestoreLeaveTripRepository,
  createFirestorePayrollSourceRepository,
  createFirestoreRelationshipCadenceRepository,
  previousFirestoreNews,
  readFirestoreNewsClaim,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import { feedsModule, installOwnerWebModules } from '@assistant/modules/owner-web';
import {
  calendarDigestChangeInHorizon,
  isBuiltInTomorrowCheck,
  type NewsBriefingRequest,
  type NewsBriefingResult,
  sameNewsAuthority,
  savedNewsSearchChoice,
  savedNewsSearchScope,
  supportedWeeklyAuditPulse,
  syntheticTextReceiptSource,
  TOMORROW_CHECK_SCHEDULE,
  WEEKLY_COMMITMENT_SOURCE,
  WEEKLY_OWNER_SCHOOL_SOURCE,
  WEEKLY_SHIPMENT_SOURCE,
  type WeeklyAuditFamily,
  weeklyPulseAccountKey,
} from '@assistant/persistence';
import { leaveTripCalendar } from '@assistant/tools/modules/google';
import composition from '../../../assistant.config.js';
// Server-only singletons. Cached on globalThis so Next dev hot-reload doesn't
// leak postgres connection pools on every recompile.

import path from 'node:path';
import {
  acknowledgeChatMessageDelivery,
  addAssistantSkill,
  addOwnerKnowledgeGraphFact,
  addOwnerKnowledgeGraphFactFromRepository,
  applyImprovementProposal,
  archiveChatConversation,
  archiveInactiveChats,
  type ChatConversationViewInput,
  type ChatHistoryStageObserver,
  cancelChatTurn,
  changeChatModel,
  checkReadiness,
  checkReadinessWithProbe,
  correctKnowledgeGraphRelation,
  correctOwnerCommitment,
  correctOwnerKnowledgeGraphFactFromRepository,
  createCardFormAdmissionService,
  createChatConversation,
  createEstimatedCostApprovalService,
  createMcpConnection,
  decideApproval,
  deleteApprovalPolicy,
  deleteAssistantSkill,
  deleteDocument,
  deleteImportedSource,
  deleteMcpConnection,
  deleteReminder,
  dismissAnomalyRecord,
  dismissImprovementProposal,
  dismissOwnerCommitment,
  downloadArtifact,
  downloadArtifactWithLookup,
  editAssistantSkill,
  exportLongTermMemoryData,
  forgetLongTermMemory,
  getChatConversationView,
  getCostsDashboard,
  getDocument,
  getDocumentsOverview,
  getImportOverview,
  getMcpConnection,
  getPrimaryConversationId,
  getProactiveHealth,
  getProfileOverview,
  getSettingsOverview,
  getShellStatus,
  handleChatTurn,
  hideChatMessage,
  type ImportCommandPersistence,
  isValidChatCursor,
  listActivity,
  listAnomalies,
  listApprovalInbox,
  listAssistantSkills,
  listChatHistory,
  listClosedCommitmentOverview,
  listCommitmentOverview,
  listGoalsDashboard,
  listImprovementProposals,
  listMcpConnections,
  proactiveCanaryView,
  purgeImportedSource,
  recordOwnerForeground,
  recordOwnerLocationPing,
  recordOwnerLocationPingWithRepository,
  recordRecallFeedback,
  recordRecallFeedbackWithRepository,
  registerDeviceToken,
  registerDeviceTokenWithRepository,
  reopenOwnerCommitment,
  resolveOwnerCommitment,
  restoreChatConversation,
  reviewImportedSource,
  saveMcpDiscovery,
  setApprovalPolicyEnabled,
  setAssistantSkillDeprecated,
  setMcpConnectionEnabled,
  setRecurringJobEnabled,
  snoozeOwnerCommitment,
  startWorkspaceImport,
  suspendAnomalyRecord,
  unhideChatMessage,
  updateAssistantSettings,
  updateNotificationPrefs,
  uploadDocument,
  uploadImport,
  waitForChatUpdates,
} from '@assistant/application';
import { readAuditInvestigation } from '@assistant/application/audit-investigation';
import type { CallsPorts } from '@assistant/application/calls';
import { pulseCardRating, pulseMailCard, pulseMailFeedback } from '@assistant/application/chat';
import type { GoalInput } from '@assistant/application/goals';
import { createGoogleCalendarConnectionService } from '@assistant/application/google-calendar-connection';
import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';
import { createHouseholdMailConsentService } from '@assistant/application/household-mail-consent';
import { GRAPH_EXTRACTION_VERSION } from '@assistant/application/knowledge-graph';
import type { ModelProviderPorts } from '@assistant/application/model-providers';
import { listPeopleDirectoryPage, personSummaryFromStoredRow } from '@assistant/application/people';
import { proactiveHealthView } from '@assistant/application/proactive-health';
import {
  createProfileMemoryCommands,
  organizeMemoryNow,
  organizeMemoryNowWithRepository,
  type ProfileMemoryCommandPersistence,
  profileMemoryCommands,
} from '@assistant/application/profile';
import { getProviderBilling } from '@assistant/application/provider-billing';
import { createSchoolRhythmService } from '@assistant/application/school-rhythm';
import {
  createPostgresSettingsPersistence,
  createSettingsFacade,
  type SleepWindowInput,
} from '@assistant/application/settings';
import type { todayWindow } from '@assistant/application/today';
import { createWeeklyCarePlanService } from '@assistant/application/weekly-care-plan';
import {
  estimatedCostApprovalEnabled,
  loadConfig,
  mcpOAuthReleaseReady,
  parseFirestoreEmbeddingSpace,
  repoRoot,
  validateAgentPersistenceConfig,
  validateRestoreRehearsalConfig,
} from '@assistant/config';
import {
  calendarChangeDigestEnabled,
  googleHouseholdExtendedPurposesReady,
  googleOnCallRotaReady,
  householdCalendarAuthority,
  householdCalendarProtectionEnabled,
} from '@assistant/config/google-calendar';
import {
  encodeMessageCursor,
  getAgent,
  getOrCreatePrimaryConversation,
} from '@assistant/core/chat';
import {
  getGoogleCalendarAccessToken,
  googleCalendarOAuthConfig,
  googleCalendarWriteContractReady,
  reportGoogleCalendarReadFailure,
} from '@assistant/core/google-calendar-oauth';
import {
  decryptStoredCredential,
  encryptMcpBearerToken,
  encryptStoredCredential,
} from '@assistant/core/mcp-secrets';
import { documentStats } from '@assistant/core/memory/document-catalog';
import { createConnectedModelProviders, ModelRouter } from '@assistant/core/model-router';
import {
  readInvitationRsvp,
  requestInvitationRsvp,
} from '@assistant/core/workflow/invitation-rsvp';
import {
  goalAutomationCadence,
  goalAutomationInstruction,
  nextRun,
} from '@assistant/core/workflow/schedules';
import {
  anomalies,
  assertPostgresInstallationOwner,
  assertPostgresRestoreRehearsalReadOnly,
  commitments,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresAuditInvestigationRepository,
  createPostgresCallSessionRepository,
  createPostgresCardFormAdmissionRepository,
  createPostgresCardRefreshRepository,
  createPostgresCostRepository,
  createPostgresEmailSyncRepository,
  createPostgresEstimatedCostApprovalRepository,
  createPostgresEstimatedCostQuotePreparer,
  createPostgresEstimatedCostTurnParking,
  createPostgresExecutionPersistence,
  createPostgresGeneratedCardRepository,
  createPostgresGoogleCalendarConnectionRepository,
  createPostgresHomeWeatherRepository,
  createPostgresHouseholdCalendarConsentRepository,
  createPostgresHouseholdMailConsentRepository,
  createPostgresMcpOAuthRepository,
  createPostgresModelConnectionRepository,
  createPostgresModelRoutingRepository,
  createPostgresNewsProfileRepository,
  createPostgresOccasionToolReadRepository,
  createPostgresOwnerContextRepository,
  createPostgresProactiveCanaryRepository,
  createPostgresProfilePeopleReadRepository,
  createPostgresPulseCardRatingRepository,
  createPostgresPulseMailFeedbackRepository,
  createPostgresRecallSurfacingRepository,
  createPostgresResearchAssignmentRepository,
  createPostgresSavedPlacesRepository,
  createPostgresScheduleRepository,
  createPostgresSchoolRhythmRepository,
  createPostgresSelfRepairRepository,
  createPostgresTaskDiscoveryRepository,
  createPostgresToolExecutionRepository,
  createPostgresWeeklyCarePlanRepository,
  createPostgresWeeklySignalAudit,
  createPostgresWeeklySignalCollection,
  type Db,
  documents,
  files,
  improvementProposals,
  mcpConnections,
  type PostgresAgentResolutionStageObserver,
  postgresDeliveryNotice,
  postgresDerivedHealth,
  readPostgresBriefingHealth,
  readPostgresSchoolDeadlinePreference,
  setPostgresSchoolDeadlinePreference,
  skills,
  withPostgresPrivacyObservationFence,
} from '@assistant/db';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  createFirestoreCardFormAdmissionRepository,
  createFirestoreEstimatedCostApprovalRepository,
  createFirestoreEstimatedCostQuotePreparer,
  createFirestoreEstimatedCostTurnParking,
  createFirestoreExecutionPersistence,
  createFirestoreGoogleCalendarConnectionRepository,
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreHouseholdMailConsentRepository,
  createFirestoreMcpOAuthRepository,
  createFirestoreNewsProfileRepository,
  createFirestoreProactiveCanaryRepository,
  createFirestoreProfileMemoryCommandPersistence,
  createFirestoreSavedPlacesRepository,
  createFirestoreSchoolRhythmRepository,
  createFirestoreSettingsPersistence,
  createFirestoreWeeklyCarePlanRepository,
  createFirestoreWeeklySignalCollection,
  createInstallationStore,
  decodeRecord,
  FirestoreActiveJobLookup,
  FirestoreApplicationChatPersistence,
  FirestoreAuditInvestigationRepository,
  FirestoreCallSessionRepository,
  FirestoreCommitmentMutationRepository,
  FirestoreCostRepository,
  FirestoreDeviceTokenRepository,
  FirestoreDocumentReadRepository,
  FirestoreEmailSyncRepository,
  FirestoreGoalMutationRepository,
  FirestoreImportCommandRepository,
  FirestoreImportOverviewRepository,
  FirestoreLocationPingRepository,
  FirestoreMcpConnectionMutationRepository,
  FirestoreMcpConnectionReadRepository,
  FirestoreModelCatalogRepository,
  FirestoreModelConnectionRepository,
  FirestoreOccasionToolRepository,
  FirestoreOwnerAuthRepository,
  FirestoreOwnerContextRepository,
  FirestoreOwnerKnowledgeGraphFactRepository,
  FirestoreProactiveHealthRepository,
  FirestoreProfilePeopleReadRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseMailFeedbackRepository,
  FirestoreRecallFeedbackRepository,
  FirestoreRecallSurfacingRepository,
  FirestoreScheduleRepository,
  FirestoreSelfRepairRepository,
  FirestoreShellStatusRepository,
  FirestoreSkillMutationRepository,
  FirestoreTaskDiscoveryRepository,
  FirestoreToolExecutionRepository,
  FirestoreWorkspaceAnomalyRepository,
  FirestoreWorkspaceFileLookup,
  FirestoreWorkspaceImprovementRepository,
  firestoreDeliveryNotice,
  firestoreDerivedHealth,
  getFirestoreClosedCommitmentOverview,
  getFirestoreMobilePeopleDirectoryPage,
  readFirestoreBriefingHealth,
  readFirestoreSchoolDeadlinePreference,
  readPrivacyErasureFence,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import { FirestoreSkillLibraryRepository } from '@assistant/firestore/skill-library';
import type { InvitationRsvpChoice, InvitationRsvpScope } from '@assistant/persistence';
import {
  allowsManualMcpCredential,
  embeddingSpaceIdentityKey,
  matchesCommitmentDueOccurrence,
  POSTGRES_EMBEDDING_DIMENSIONS,
  type PulseKindChanges,
  type QuietHoursWindow,
  type RecallSurfacingRepository,
  type Records,
  type SelfRepairRepository,
  validateEmbedding,
} from '@assistant/persistence';
import type { CardFormSubmission } from '@assistant/persistence/card-form';
import { inspectMcpConnection } from '@assistant/tools/mcp';
import {
  inspectMcpAuthorization,
  unavailableMcpAuthorization,
} from '@assistant/tools/mcp-authorization';
import { discoverMcpOAuthServers, McpOAuthError } from '@assistant/tools/mcp-oauth';
import {
  parseMcpOAuthRegistrations,
  resolveMcpOAuthClient,
} from '@assistant/tools/mcp-oauth-registration';
import { createMcpOAuthService } from '@assistant/tools/mcp-oauth-service';
import {
  fetchHouseholdCalendarBusy,
  fetchHouseholdCalendarDetails,
  fetchHouseholdCalendarRoster,
  GoogleClient,
  isVerifiedOwnedGoogleCalendar,
  readFamilyOccasionCalendar,
  readGoogleOnCallRota,
  readSelectedGoogleEncounter,
  weeklyAuditCalendarOptions,
} from '@assistant/tools/modules/google';
import {
  GcsWorkspaceStore,
  LocalWorkspaceStore,
  type WorkspaceStore,
} from '@assistant/tools/workspace';
import { and, asc, desc, eq, gt, lt, or, sql } from 'drizzle-orm';
import { unstable_cache } from 'next/cache';
import { cache } from 'react';
import { isValidFormSessionScope } from '../app/auth-form-session-scope';
import { estimatedCostProviderSource } from './estimated-cost-provider-source';
import type { McpAuthorizationDiagnostic } from './mcp-authorization-types';
import { mcpOAuthClientMetadata } from './mcp-oauth-client-metadata';
import type { McpOAuthManagementService } from './mcp-oauth-wire';
import {
  decodeMobileDocumentCursor,
  encodeMobileDocumentCursor,
  type MobileDocumentCursor,
} from './mobile-document-pages.js';
import { decodeMobilePeopleCursor, encodeMobilePeopleCursor } from './mobile-people-pages.js';
import {
  decodeMobileWorkspaceCursor,
  encodeMobileWorkspaceCursor,
  type MobileWorkspaceCursor,
  type MobileWorkspacePageSection,
} from './mobile-workspace-pages.js';

const globalCache = globalThis as unknown as {
  __assistantDb?: Db;
  __assistantRouter?: ModelRouter;
  __assistantWorkspace?: WorkspaceStore;
  __assistantApplication?: ReturnType<typeof createApplication>;
  __assistantFirestoreStore?: ReturnType<typeof createInstallationStore>;
};

/** Keep credential encryption behind the server-only application boundary. */
export function encryptMcpConnectionBearerToken(token: string): string {
  return encryptMcpBearerToken(token);
}

/**
 * Settings → AI providers, bound to whichever driver this installation runs.
 * Keys are sealed and opened here, inside the server-only boundary.
 */
export function getModelProviderPorts(): ModelProviderPorts {
  const config = loadConfig();
  return {
    connections: new FirestoreModelConnectionRepository(getFirestoreInstallationStore()),
    catalog: new FirestoreModelCatalogRepository(getFirestoreInstallationStore()),
    config,
    seal: encryptStoredCredential,
    open: decryptStoredCredential,
  };
}

/** Shared by the web Costs page and native workspace, with durable hourly snapshots. */
/**
 * A cache miss refreshes from OpenRouter and BigQuery, which can take ten
 * seconds. The phone's workspace payload feeds every secondary screen, so none
 * of them may wait on that: past this budget the last snapshot is served and
 * the refresh finishes into the cache for the next read.
 */
export const MOBILE_BILLING_REFRESH_BUDGET_MS = 2_000;

export function getBillingOverview(options: { refreshBudgetMs?: number } = {}) {
  const config = loadConfig();
  return getProviderBilling({
    config,
    ...(options.refreshBudgetMs === undefined ? {} : { refreshBudgetMs: options.refreshBudgetMs }),
    models: getModelProviderPorts(),
    cache:
      config.PERSISTENCE_DRIVER === 'firestore'
        ? new FirestoreToolExecutionRepository(getFirestoreInstallationStore())
        : createPostgresToolExecutionRepository(getDb()),
  });
}

/** Authenticated device snapshots share the agent's portable expiring read store. */
export async function getPhoneCalendarPorts() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const store = getFirestoreInstallationStore();
    const owner = await createFirestoreSettingsPersistence(
      store,
      config.FIRESTORE_AGENT_ID,
    ).settings.getOwner();
    if (!owner) throw new Error('Configured calendar owner is missing');
    return {
      agentId: owner.id,
      ownerEmail: config.OWNER_EMAIL,
      timeZone: owner.timezone,
      cache: new FirestoreToolExecutionRepository(store),
    };
  }
  const owner = await getAgent(getDb());
  return {
    agentId: owner.id,
    ownerEmail: config.OWNER_EMAIL,
    timeZone: owner.timezone,
    cache: createPostgresToolExecutionRepository(getDb()),
  };
}

/** Scope the isolated G2 store to the same verified owner as the phone. */
export async function getDerivedHealthPorts(ownerId: string, authenticatedDeviceId?: string) {
  const { agentId, timeZone } = await getPhoneCalendarPorts();
  if (agentId !== ownerId) throw new Error('Owner unavailable');
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    await assertFirestoreInstallationOwner(store, ownerId);
    return { timeZone, repository: firestoreDerivedHealth(store, authenticatedDeviceId) };
  }
  if (authenticatedDeviceId !== undefined) throw new Error('Device authorization unavailable');
  return { timeZone, repository: postgresDerivedHealth(getDb()) };
}

/** Phone calls for the owner, on whichever driver this installation runs. */
export async function getCallsPorts(): Promise<CallsPorts> {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore')
    return {
      calls: new FirestoreCallSessionRepository(
        getFirestoreInstallationStore(),
        config.FIRESTORE_AGENT_ID,
      ),
      agentId: config.FIRESTORE_AGENT_ID,
    };
  return {
    calls: createPostgresCallSessionRepository(getDb()),
    agentId: (await getAgent(getDb())).id,
  };
}

/** Bound to the installation's direct inbox. Household and personal source connections stay separate. */
export async function getRelationshipCadence(expectedOwnerId?: string) {
  const config = loadConfig();
  const calendarEnabled = Boolean(googleCalendarOAuthConfig(config));
  const textSource = syntheticTextReceiptSource({
    environment: process.env.NODE_ENV,
    previewEnabled: config.WEB_APP_PREVIEW_ENABLED,
    authUrl: config.AUTH_URL,
    secret: config.AUTH_SECRET,
  });
  const enabled =
    config.EMAIL_INGEST_MODE === 'direct' && config.ASSISTANT_MODULES.includes('google');
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (
      (expectedOwnerId !== undefined && config.FIRESTORE_AGENT_ID !== expectedOwnerId) ||
      validateAgentPersistenceConfig(config).length
    )
      throw new Error('Relationship cadence persistence is unavailable');
    return createFirestoreRelationshipCadenceRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
      enabled,
      calendarEnabled,
      textSource,
    );
  }
  const db = getDb();
  return createPostgresRelationshipCadenceRepository(
    db,
    await assertPostgresInstallationOwner(db, expectedOwnerId),
    enabled,
    calendarEnabled,
    textSource,
  );
}

export async function getPayrollSource() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore')
    return createFirestorePayrollSourceRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
    );
  const db = getDb();
  return createPostgresPayrollSourceRepository(db, await assertPostgresInstallationOwner(db));
}

/** Reuse one Firestore client across requests in a web process. */
export function getFirestoreInstallationStore() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    throw new Error('Firestore installation store requires Firestore persistence');
  globalCache.__assistantFirestoreStore ??= createInstallationStore({
    projectId: config.GCP_PROJECT,
    installationId: config.ASSISTANT_WORKSPACE_ID,
    databaseId: config.FIRESTORE_DATABASE_ID,
    estimatedCostProviderSource: getEstimatedCostRuntimeProviderSource(),
  });
  return globalCache.__assistantFirestoreStore;
}

function oauthManagedRefresh(connectionId: string) {
  return { connectionId, status: 'oauth_reconnect_to_refresh' as const };
}

/** Run guarded discovery through the shared SSRF-checked MCP transport. */
export async function discoverFirestoreMcpConnection(connectionId: string) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return { error: 'Firestore MCP discovery requires Firestore persistence.' };
  const store = getFirestoreInstallationStore();
  const ownerId = config.FIRESTORE_AGENT_ID;
  const repository = new FirestoreMcpConnectionMutationRepository(store, ownerId);
  const checkOAuth = async () => {
    const current = await new FirestoreMcpConnectionReadRepository(store, ownerId).getForTools(
      ownerId,
      connectionId,
    );
    return current?.enabled &&
      !allowsManualMcpCredential(current.oauthState, { ownerId, connectionId }, current.endpoint)
      ? oauthManagedRefresh(connectionId)
      : null;
  };
  try {
    const connection = await repository.beginDiscovery(connectionId);
    if (!connection)
      return (await checkOAuth()) ?? { error: 'MCP connection not found or disabled.' };
    const result = await inspectMcpConnection(connection.endpoint, {
      bearerTokenEncrypted: connection.bearerTokenEncrypted,
    });
    if (
      !(await repository.saveDiscovery(connectionId, connection.attemptId, {
        status: result.status,
        serverName: result.serverName ?? null,
        serverVersion: result.serverVersion ?? null,
        instructions: result.instructions ?? null,
        tools: result.tools,
        error: result.error ?? null,
      }))
    )
      return (
        (await checkOAuth()) ?? { error: 'MCP connection changed while discovery was running.' }
      );
    return {
      connectionId,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'MCP discovery could not be completed.',
    };
  }
}

export function getFirestoreGoalScheduleUpdate(id: string, input: GoalInput) {
  return {
    cron: goalAutomationCadence(input).cron,
    instruction: goalAutomationInstruction({
      id,
      title: input.title,
      description: input.description,
      progress: input.progress,
      nextAction: input.nextAction,
      targetDate: input.targetDate,
    }),
  };
}

function goalWorkAutomation(goal: {
  id: string;
  title: string;
  description: string;
  priority: number;
  progress: string;
  nextAction: string;
  targetDate: Date | null;
}) {
  const cadence = goalAutomationCadence(goal);
  return {
    cron: cadence.cron,
    instruction: goalAutomationInstruction(goal),
    nextRunAt: (timezone: string) => nextRun(cadence.cron, timezone),
  };
}

function goalWorkResult(work: { conversationId: string; taskId: string; taskCreatedAt: Date }) {
  return {
    conversationId: work.conversationId,
    taskId: work.taskId,
    messageCursor: encodeMessageCursor({ createdAt: work.taskCreatedAt, id: work.taskId }),
  };
}

export async function createFirestoreGoalWithWork(input: GoalInput) {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const repository = new FirestoreGoalMutationRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
  return goalWorkResult(await repository.createWithWork(input, goalWorkAutomation));
}

export async function startFirestoreGoalWork(id: string) {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const repository = new FirestoreGoalMutationRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
  return goalWorkResult(await repository.startWork(id, goalWorkAutomation));
}

// Driver plumbing stays at the web composition root; editor adapters consume
// these ports without introducing a second persistence composition boundary.
export {
  assertPostgresInstallationOwner,
  createPostgresEmailSyncRepository,
  createPostgresFamilyOccasionWriter,
  createPostgresOwnerContextRepository,
  createPostgresOwnerEditorOperationRepository,
  createPostgresProfilePeopleReadRepository,
  postgresContactFieldImport,
  postgresPrivacyObservationFence,
  setPostgresCommitmentPerson,
} from '@assistant/db';

/** Use only the caller's already fenced leased read handle, including pool-max-one installations. */
export async function readPostgresOwnerEditorViewInputs(
  db: Db,
  input: { contactId?: string; relationIds?: readonly string[] },
) {
  const { readPostgresOwnerEditorIssuanceContext, postgresOwnerEditorViewSnapshot } = await import(
    '@assistant/db'
  );
  const ownerId = await assertPostgresInstallationOwner(db);
  const context = await readPostgresOwnerEditorIssuanceContext(db, ownerId);
  if (!context)
    return {
      ownerId,
      context: null,
      snapshot: { ownerId, identity: null, people: [], corrections: [] },
    };
  if (!input.contactId)
    return { ownerId, context, snapshot: { ownerId, identity: null, people: [], corrections: [] } };
  const snapshot = await postgresOwnerEditorViewSnapshot(db, ownerId, input);
  return { ownerId, context, snapshot: { ...snapshot, ownerId } };
}

export async function listPostgresWeeklyMissedSignalReports() {
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db).catch(() => null);
  if (!ownerId) return [];
  const audit = createPostgresWeeklySignalAudit(db);
  const reports = await Promise.all([
    audit.listReports(ownerId, weeklyAuditConfiguredAccountKey()),
    audit.listReports(ownerId, undefined, 'commitment'),
    audit.listReports(ownerId, undefined, 'shipment'),
  ]);
  return reports.flat().sort((a, b) => b.startDate.localeCompare(a.startDate));
}

export function getDb(): Db {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    throw new Error('PostgreSQL-backed web surface is unavailable in Firestore mode');
  }
  const restoreProblems = validateRestoreRehearsalConfig(config);
  if (restoreProblems.length) throw new Error(restoreProblems.join('; '));
  if (!globalCache.__assistantDb) {
    globalCache.__assistantDb = createDb(config.DATABASE_URL, {
      max: config.DB_POOL_MAX,
      idleTimeoutSeconds: config.DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: config.DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
      sourceWritesFenced: config.POSTGRES_SOURCE_WRITES_FENCED,
      readOnly: config.RESTORE_REHEARSAL,
    });
  }
  return globalCache.__assistantDb;
}

/** Bounded browse reads share the installation identity and erasure fence. */
export async function withPostgresMemoryBrowseRead<T>(read: (db: Db) => Promise<T>): Promise<T> {
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db);
  return withPostgresPrivacyObservationFence(db, ownerId, async (tx) => {
    // Retained read APIs accept Db; Drizzle's transaction has the same query
    // surface but omits the pool's $client. Preserve the actual leased handle.
    const leasedDb = tx as unknown as Db;
    await assertPostgresInstallationOwner(leasedDb, ownerId);
    const result = await read(leasedDb);
    await assertPostgresInstallationOwner(leasedDb, ownerId);
    return result;
  });
}

export function getEmailObligationRepository(ownerId?: string) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    return new FirestoreEmailSyncRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
    );
  }
  return createPostgresEmailSyncRepository(getDb(), ownerId);
}

export function getGeneratedCards() {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    return getFirestoreChatApplication().getGeneratedCards();
  }
  return createPostgresGeneratedCardRepository(getDb());
}

export function getCardRefresh() {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    return getFirestoreChatApplication().getCardRefresh();
  }
  return createPostgresCardRefreshRepository(getDb());
}

export function getRouter(): ModelRouter {
  const config = loadConfig();
  if (!globalCache.__assistantRouter) {
    const connections = createPostgresModelConnectionRepository(getDb());
    globalCache.__assistantRouter = new ModelRouter(
      createPostgresModelRoutingRepository(getDb(), {
        providerSource: getEstimatedCostRuntimeProviderSource(),
      }),
      config.OPENROUTER_API_KEY,
      config.LLM_AUDIT_CAPTURE,
      createConnectedModelProviders(config, () => connections.list()),
      undefined,
      POSTGRES_EMBEDDING_DIMENSIONS,
    );
  }
  return globalCache.__assistantRouter;
}

/** Resolve model services only when an owner editor command actually needs embeddings. */
export function getFirestoreOwnerEditorEmbedding() {
  return getFirestoreChatApplication().ownerGraphEmbedding;
}

/** The configured, budget-guarded router for the active persistence driver. */
export function getCalendarDuplicateRouter(): ModelRouter {
  return loadConfig().PERSISTENCE_DRIVER === 'firestore'
    ? getFirestoreChatApplication().calendarDuplicateRouter
    : getRouter();
}

/** Install the optional parking port only for the explicitly enabled profile.
 * Client capability and exact router denial are checked by the application. */
function getEstimatedCostTurnParking() {
  const config = loadConfig();
  if (!estimatedCostApprovalEnabled(config)) return undefined;
  const options = {
    mutationsEnabled: () => estimatedCostApprovalEnabled(config),
    providerSource: getEstimatedCostRuntimeProviderSource(),
  };
  return config.PERSISTENCE_DRIVER === 'firestore'
    ? createFirestoreEstimatedCostTurnParking(getFirestoreInstallationStore(), options)
    : createPostgresEstimatedCostTurnParking(getDb(), options);
}

export function getEstimatedCostRuntimeProviderSource() {
  return estimatedCostProviderSource(loadConfig(), process.env.BUILD_SHA);
}

/** OFF preserves scoped readback and decline without minting new authority. */
export function getEstimatedCostApprovalService() {
  const config = loadConfig();
  const enabled = () => estimatedCostApprovalEnabled(config);
  const options = {
    mutationsEnabled: enabled,
    providerSource: getEstimatedCostRuntimeProviderSource(),
  };
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  return createEstimatedCostApprovalService({
    repository: firestore
      ? createFirestoreEstimatedCostApprovalRepository(getFirestoreInstallationStore(), options)
      : createPostgresEstimatedCostApprovalRepository(getDb(), options),
    preparer: firestore
      ? createFirestoreEstimatedCostQuotePreparer(getFirestoreInstallationStore(), options)
      : createPostgresEstimatedCostQuotePreparer(getDb(), options),
    enabled,
  });
}

/**
 * The owner's timezone (from the agent row), for rendering local timestamps.
 * cache() dedupes it to one query per request across all server components.
 * Falls back to UTC if the agent can't be read.
 */
export const getAgentTimezone = cache(async (required = false): Promise<string> => {
  if (required) return getFirestoreChatApplication().getAgentTimezone();
  try {
    return await getFirestoreChatApplication().getAgentTimezone();
  } catch {
    return 'UTC';
  }
});

/**
 * The assistant's display identity (agent row). The name is seed-owned — it
 * matches the bot's Google-account profile so email From headers agree — and
 * the dashboard displays it wherever the assistant "speaks".
 */
export const getAgentIdentity = cache(
  async (): Promise<{ id: string; name: string; avatarUrl: string | null }> =>
    getFirestoreChatApplication().getAgentIdentity(),
);

/** Compose the private Home preference against the configured owner. */
export async function homeWeatherSettingsPorts() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    return {
      agentId: config.FIRESTORE_AGENT_ID,
      repository: new FirestoreOwnerContextRepository(getFirestoreInstallationStore()),
    };
  }
  const db = getDb();
  return {
    agentId: await assertPostgresInstallationOwner(db),
    repository: createPostgresHomeWeatherRepository(db),
  };
}

export function newsSettingsWritesAllowed() {
  const config = loadConfig();
  return (
    !config.ASSISTANT_RELEASE_WRITES_PAUSED &&
    !config.RESTORE_REHEARSAL &&
    !(config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
  );
}

async function composeNewsProfile(interactive: boolean) {
  const config = loadConfig();
  const { authMode } = await import('@/auth');
  const eligible =
    config.AUTH_SECRET.length >= 32 && (authMode === 'google' || authMode === 'passkey');
  const scope = [
    config.PERSISTENCE_DRIVER,
    config.ASSISTANT_WORKSPACE_ID,
    config.OWNER_EMAIL,
    config.AUTH_URL,
    authMode,
  ];
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error('News profile storage is unavailable');
    const store = getFirestoreInstallationStore();
    if (
      store.installationId !== config.ASSISTANT_WORKSPACE_ID ||
      store.projectId !== config.GCP_PROJECT ||
      store.databaseId !== config.FIRESTORE_DATABASE_ID
    ) {
      throw new Error('News installation scope changed');
    }
    const agentId = config.FIRESTORE_AGENT_ID;
    await assertFirestoreInstallationOwner(store, agentId);
    const ownerAuth = authMode === 'passkey' ? new FirestoreOwnerAuthRepository(store) : null;
    return createNewsProfileService({
      agentId,
      repository: createFirestoreNewsProfileRepository(store),
      authority: async () => {
        await assertFirestoreInstallationOwner(store, agentId);
        if (!eligible || config.RESTORE_REHEARSAL) return null;
        const state = await ownerAuth?.state();
        if (state && !state.claimed) return null;
        if (state && interactive) {
          const { currentOwnerSession } = await import('./owner-auth/runtime');
          const session = await currentOwnerSession();
          if (!session || state.sessionGeneration !== session.gen) {
            throw new Error('Owner session changed');
          }
        }
        return {
          secret: config.AUTH_SECRET,
          scope: [
            ...scope,
            config.GCP_PROJECT,
            store.databaseId,
            state?.claimedAt?.toISOString() ?? '',
            state?.sessionGeneration ?? 0,
          ],
        };
      },
    });
  }
  const db = getDb();
  const agentId = await assertPostgresInstallationOwner(db);
  const database = new URL(config.DATABASE_URL);
  return createNewsProfileService({
    agentId,
    repository: createPostgresNewsProfileRepository(db),
    authority: async () => {
      await assertPostgresInstallationOwner(db, agentId);
      if (!eligible || config.RESTORE_REHEARSAL || config.POSTGRES_SOURCE_WRITES_FENCED) {
        return null;
      }
      return { secret: config.AUTH_SECRET, scope: [...scope, database.host, database.pathname] };
    },
  });
}

export async function savedNewsSearchSettings() {
  const config = loadConfig();
  const { authMode } = await import('@/auth');
  const store = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const db = store ? null : getDb();
  const agentId = store
    ? await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID)
    : db && (await assertPostgresInstallationOwner(db));
  if (!agentId) throw new Error('Saved news owner unavailable');
  const repository = store
    ? new FirestoreScheduleRepository(store)
    : db && createPostgresScheduleRepository(db);
  if (!repository) throw new Error('Saved news storage unavailable');
  const scope = async () => {
    if (
      (authMode !== 'google' && authMode !== 'passkey') ||
      authMode !== config.OWNER_AUTH_MODE ||
      config.AUTH_SECRET.length < 32 ||
      !newsSettingsWritesAllowed()
    )
      return null;
    const ownerEpoch: string[] = [authMode];
    let storage: string[];
    if (store) {
      if (!store.projectId || store.installationId !== config.ASSISTANT_WORKSPACE_ID) return null;
      storage = ['firestore', store.projectId, store.databaseId ?? '(default)'];
      if (authMode === 'passkey') {
        const { currentOwnerSession } = await import('./owner-auth/runtime');
        const [state, session] = await Promise.all([
          new FirestoreOwnerAuthRepository(store).state(),
          currentOwnerSession(),
        ]);
        if (!state.claimedAt || !session || session.gen !== state.sessionGeneration) return null;
        ownerEpoch.push(state.claimedAt.toISOString(), String(state.sessionGeneration));
      }
    } else {
      const database = new URL(config.DATABASE_URL);
      storage = ['postgres', database.host, database.pathname];
    }
    return savedNewsSearchScope({
      installationId: config.ASSISTANT_WORKSPACE_ID,
      ownerEmail: config.OWNER_EMAIL,
      storage,
      ownerEpoch,
    });
  };

  return {
    async view() {
      const grant = await repository.readSavedNewsSearch(agentId);
      if (!grant) return null;
      const { ownerScope, ...choice } = grant;
      const current = await scope();
      return {
        ...choice,
        enabled: current !== null && ownerScope === current,
      };
    },
    async setBriefingConsent(revision: string, consentRevision: string | null, enabled: boolean) {
      const [grant, ownerScope] = await Promise.all([
        repository.readSavedNewsSearch(agentId),
        scope(),
      ]);
      if (!ownerScope || grant?.ownerScope !== ownerScope || grant.revision !== revision)
        return false;
      return repository.setSavedNewsBriefingConsent(agentId, revision, consentRevision, {
        revision: randomUUID(),
        enabled,
      });
    },
    async edit(
      expectedRevision: string | null,
      command: 'save' | 'enable' | 'disable',
      input: unknown,
    ) {
      if (!newsSettingsWritesAllowed()) return false;
      const current = await repository.readSavedNewsSearch(agentId);
      if ((current?.revision ?? null) !== expectedRevision) return false;
      const choice = command === 'save' ? savedNewsSearchChoice.parse(input) : current;
      if (!choice) return false;
      const ownerScope = command === 'enable' ? await scope() : null;
      if (command === 'enable' && !ownerScope) return false;
      const { topic, query, count } = choice;
      return repository.saveNewsSearch(agentId, expectedRevision, {
        topic,
        query,
        count,
        ownerScope,
        revision: randomUUID(),
      });
    },
  };
}

function installedFeedReader(read: Awaited<ReturnType<typeof composeNewsProfile>>['read']) {
  const modules = installOwnerWebModules(composition, {
    config: loadConfig(),
    optedInFeed: { read },
  });
  return modules.exportsOf(feedsModule);
}

export async function newsSettingsService() {
  const profile = await composeNewsProfile(true);
  const reader = installedFeedReader(profile.read);
  return {
    view: async () => ({ ...(await profile.view()), feedModuleEnabled: !!reader }),
    storyFeedback: profile.storyFeedback,
    edit: (revision: string | null, change: NewsProfileEdit) =>
      change.kind === 'enable' && !reader ? Promise.resolve(false) : profile.edit(revision, change),
    read: (revision: string) =>
      reader?.read(revision) ?? Promise.resolve({ kind: 'disabled' } as const),
  };
}

/** Internal read-only capability. A future job must authorize its invocation separately. */
export async function readSavedNewsFeed(revision: string) {
  const reader = installedFeedReader(async (selectedRevision) =>
    (await composeNewsProfile(false)).read(selectedRevision),
  );
  if (!reader) return { kind: 'disabled' } as const;
  try {
    return await reader.read(revision);
  } catch {
    return { kind: 'unavailable' } as const;
  }
}

/** Called only after the dedicated service route authenticates the worker. */
export async function readScheduledNews(
  request: NewsBriefingRequest,
): Promise<NewsBriefingResult | null> {
  const config = loadConfig();
  if (request.installationId !== config.ASSISTANT_WORKSPACE_ID || !newsSettingsWritesAllowed())
    return null;

  const read = request.source === 'query' ? null : await composeNewsProfile(false);
  if (read && !installedFeedReader(read.read)) return null;
  const { authMode } = await import('@/auth');
  const store = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const db = store ? null : getDb();
  const passkey = authMode === 'passkey';
  const current = () =>
    store
      ? readFirestoreNewsClaim(store, request, passkey)
      : db
        ? readPostgresNewsClaim(db, request)
        : Promise.resolve(null);
  const before = await current();
  if (!before) return null;
  const published = store
    ? await readFirestoreSavedBriefing(store, request.agentId, request.taskId)
    : db
      ? await readPostgresSavedBriefing(db, request.agentId, request.taskId)
      : null;
  if (published) return null;
  const previous = store
    ? await previousFirestoreNews(store, before)
    : db
      ? await previousPostgresNews(db, before)
      : [];
  const prefetch = await current();
  if (!prefetch || !sameNewsAuthority(before.fence, prefetch.fence)) return null;
  if (prefetch.query) {
    if (
      config.AUTH_SECRET.length < 32 ||
      authMode !== config.OWNER_AUTH_MODE ||
      (authMode !== 'google' && authMode !== 'passkey')
    )
      return null;
    const epoch = prefetch.fence.passkey;
    const database = store ? null : new URL(config.DATABASE_URL);
    const scope = savedNewsSearchScope({
      installationId: config.ASSISTANT_WORKSPACE_ID,
      ownerEmail: config.OWNER_EMAIL,
      storage: store
        ? ['firestore', store.projectId ?? '', store.databaseId ?? '(default)']
        : ['postgres', database?.host ?? '', database?.pathname ?? ''],
      ownerEpoch: [
        authMode,
        ...(epoch ? [new Date(epoch.claimedAt).toISOString(), String(epoch.generation)] : []),
      ],
    });
    if (!scope || scope !== prefetch.query.ownerScope) return null;
    const stories = selectObservedNewsStory(
      prefetch.query.story,
      previous,
      prefetch.query.feedback,
    );
    return stories.length ? { fence: prefetch.fence, stories } : null;
  }
  if (!read) return null;
  const result = await readSavedNewsFeed(request.revision);
  if (result.kind !== 'read') return null;
  const [profile, after] = await Promise.all([read.view(), current()]);
  if (
    !profile.enabled ||
    profile.revision !== request.revision ||
    profile.feedUrl !== result.source ||
    !after ||
    !sameNewsAuthority(before.fence, after.fence) ||
    !installedFeedReader(read.read)
  )
    return null;
  const stories = selectNewsStories(result.items, profile, new Date(), previous);
  return stories.length ? { fence: after.fence, stories } : null;
}

/** Compose the school reminder setting against the configured installation owner. */
export async function schoolDeadlineSettingsPorts() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    const ownerId = config.FIRESTORE_AGENT_ID;
    await assertFirestoreInstallationOwner(store, ownerId);
    return {
      read: () => readFirestoreSchoolDeadlinePreference(store, ownerId),
      set: (enabled: boolean) => setFirestoreSchoolDeadlinePreference(store, ownerId, enabled),
    };
  }
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db);
  return {
    read: () => readPostgresSchoolDeadlinePreference(db, ownerId),
    set: (enabled: boolean) => setPostgresSchoolDeadlinePreference(db, ownerId, enabled),
  };
}

/** Compose the private address book against the configured owner. */
export async function savedPlacesSettingsPorts() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const store = getFirestoreInstallationStore();
    await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID);
    return {
      agentId: config.FIRESTORE_AGENT_ID,
      repository: createFirestoreSavedPlacesRepository(store),
    };
  }
  const db = getDb();
  return {
    agentId: await assertPostgresInstallationOwner(db),
    repository: createPostgresSavedPlacesRepository(db),
  };
}

/** Owner-scoped recall hide/allow controls for web and mobile transports. */
export async function getRecallSurfacingPorts(): Promise<{
  agentId: string;
  repository: RecallSurfacingRepository;
}> {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    return {
      agentId: config.FIRESTORE_AGENT_ID,
      repository: new FirestoreRecallSurfacingRepository(getFirestoreInstallationStore()),
    };
  }
  const db = getDb();
  return {
    agentId: (await getAgent(db)).id,
    repository: createPostgresRecallSurfacingRepository(db),
  };
}

/** Same workspace identity the agent composition root uses. */
export function getWorkspace(): WorkspaceStore {
  if (!globalCache.__assistantWorkspace) {
    const config = loadConfig();
    globalCache.__assistantWorkspace =
      config.FILES_DRIVER === 'gcs'
        ? new GcsWorkspaceStore(
            config.WORKSPACE_BUCKET,
            `workspace/${config.ASSISTANT_WORKSPACE_ID}`,
          )
        : new LocalWorkspaceStore(
            config.RESTORE_REHEARSAL
              ? config.RESTORE_REHEARSAL_ROOT
              : path.join(repoRoot, '.workspace'),
          );
  }
  return globalCache.__assistantWorkspace;
}

export async function saveOwnerSleepWindow(input: SleepWindowInput) {
  const config = loadConfig();
  const ownerId =
    config.PERSISTENCE_DRIVER === 'firestore'
      ? config.FIRESTORE_AGENT_ID
      : (await getAgent(getDb())).id;
  return withMobileNotificationSettings(ownerId, (settings) =>
    settings.updateSleepWindow(ownerId, input),
  );
}

async function withMobileNotificationSettings<T>(
  ownerId: string,
  run: (settings: ReturnType<typeof createSettingsFacade>) => Promise<T>,
): Promise<T> {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    await assertFirestoreInstallationOwner(store, ownerId);
    const fence = await readPrivacyErasureFence(store, ownerId);
    const result = await run(
      createSettingsFacade(createFirestoreSettingsPersistence(store, ownerId)),
    );
    await assertFirestoreInstallationOwner(store, ownerId);
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return result;
  }

  return withPostgresPrivacyObservationFence(getDb(), ownerId, async (tx) => {
    const db = tx as unknown as Db;
    await assertPostgresInstallationOwner(db, ownerId);
    const result = await run(createSettingsFacade(createPostgresSettingsPersistence(db)));
    await assertPostgresInstallationOwner(db, ownerId);
    return result;
  });
}

export async function mobileQuietHours(ownerId: string, window?: QuietHoursWindow) {
  return withMobileNotificationSettings(ownerId, (settings) =>
    window ? settings.updateQuietHours(ownerId, window) : settings.getQuietHours(ownerId),
  );
}

export async function mobileDailyAlertLimit(ownerId: string, cap?: number | null) {
  return withMobileNotificationSettings(ownerId, (settings) =>
    cap === undefined
      ? settings.getDailyAlertLimit(ownerId)
      : settings.updateDailyAlertLimit(ownerId, cap),
  );
}

export async function mobilePulseKindSettings(ownerId: string, changes?: PulseKindChanges) {
  return withMobileNotificationSettings(ownerId, (settings) =>
    changes
      ? settings.updatePulseKindSettings(ownerId, changes)
      : settings.getPulseKindSettings(ownerId),
  );
}

export async function getMobileNoticingHealth(ownerId: string) {
  const now = new Date();
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    await assertFirestoreInstallationOwner(store, ownerId);
    const fence = await readPrivacyErasureFence(store, ownerId);
    const [health, briefing, diagnostics, held] = await Promise.all([
      proactiveHealthView(new FirestoreProactiveHealthRepository(store), ownerId, () =>
        new FirestoreCostRepository(store).totals(),
      ),
      readFirestoreBriefingHealth(store, ownerId, now),
      proactiveCanaryView(createFirestoreProactiveCanaryRepository(store), ownerId, now),
      createFirestoreSettingsPersistence(store, ownerId).settings.countHeldPings(ownerId, since),
    ]);
    await assertFirestoreInstallationOwner(store, ownerId);
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return {
      ...health,
      quietHoursHeld24h: held.quietHours,
      dailyCapHeld24h: held.dailyCap,
      healthy: health.healthy && briefing.ok && !diagnostics.warnings.length,
      briefing,
      canaries: diagnostics.canaries,
      warnings: [...health.warnings, ...diagnostics.warnings],
    };
  }
  return withPostgresMemoryBrowseRead(async (db) => {
    const [health, briefing, diagnostics, held] = await Promise.all([
      proactiveHealthView(db, ownerId, () => createPostgresCostRepository(db).totals()),
      readPostgresBriefingHealth(db, now, ownerId),
      proactiveCanaryView(createPostgresProactiveCanaryRepository(db), ownerId, now),
      createPostgresSettingsPersistence(db).settings.countHeldPings(ownerId, since),
    ]);
    return {
      ...health,
      quietHoursHeld24h: held.quietHours,
      dailyCapHeld24h: held.dailyCap,
      healthy: health.healthy && briefing.ok && !diagnostics.warnings.length,
      briefing,
      canaries: diagnostics.canaries,
      warnings: [...health.warnings, ...diagnostics.warnings],
    };
  });
}

/** Owner-scoped import history read used by initial pages and web continuations. */
export async function getCurrentImportOverview(input?: {
  sourceCursor?: string | null;
  filesCursor?: string | null;
  limit?: number;
}) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') return getApplication().getImports(input);
  const store = getFirestoreInstallationStore();
  const fence = await readPrivacyErasureFence(store, config.FIRESTORE_AGENT_ID);
  const overview = await getImportOverview(
    new FirestoreImportOverviewRepository(store, config.FIRESTORE_AGENT_ID),
    getWorkspace(),
    input,
  );
  await assertPrivacyErasureFenceUnchanged(store, config.FIRESTORE_AGENT_ID, fence);
  return overview;
}

/**
 * Bound application use-cases for the Next.js transport layer. Pages, route
 * handlers, and server actions call this facade instead of reaching into
 * persistence, model routing, or workspace adapters themselves.
 */
function createApplication(options: { profileMemory?: ProfileMemoryCommandPersistence } = {}) {
  const db = getDb();
  const memoryCommands = profileMemoryCommands(options.profileMemory ?? db, {
    embed: (texts) => getRouter().embed(texts),
    embedWithIdentity: async (texts) => {
      const result = await getRouter().embedWithIdentity(texts);
      return { embeddings: result.embeddings, embeddingSpaceKey: result.spaceKey };
    },
  });
  const workspace = getWorkspace();
  const refreshMcpConnection = async (connectionId: string) => {
    const checkOAuth = async () => {
      const ownerId = await assertPostgresInstallationOwner(db);
      const [row] = await db
        .select({
          enabled: mcpConnections.enabled,
          endpoint: mcpConnections.endpoint,
          oauthState: sql<unknown>`to_jsonb(${mcpConnections})->'oauth_state'`,
        })
        .from(mcpConnections)
        .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.agentId, ownerId)))
        .limit(1);
      return row?.enabled &&
        !allowsManualMcpCredential(row.oauthState, { ownerId, connectionId }, row.endpoint)
        ? oauthManagedRefresh(connectionId)
        : null;
    };
    const current = await getMcpConnection(db, connectionId);
    if (!current) return (await checkOAuth()) ?? { error: 'MCP connection not found.' };
    const discovery = await inspectMcpConnection(current.endpoint, {
      bearerTokenEncrypted: current.bearerTokenEncrypted,
    });
    if (!(await saveMcpDiscovery(db, connectionId, discovery))) {
      return (await checkOAuth()) ?? { error: 'MCP connection not found.' };
    }
    return { connectionId, ...discovery };
  };
  return {
    ...memoryCommands,
    listAnomalies: () => listAnomalies(db),
    dismissAnomaly: (id: string) => dismissAnomalyRecord(db, id),
    suspendAnomaly: (id: string) => suspendAnomalyRecord(db, id),
    listImprovementProposals: () => listImprovementProposals(db),
    applyImprovementProposal: (id: string) => applyImprovementProposal(db, id),
    dismissImprovementProposal: (id: string) => dismissImprovementProposal(db, id),
    listSkills: () => listAssistantSkills(db),
    addSkill: (input: { name: string; preconditions: string; steps: string; gotchas: string }) =>
      addAssistantSkill(db, getRouter(), input),
    editSkill: (
      id: string,
      patch: { name: string; preconditions: string; steps: string; gotchas: string },
    ) => editAssistantSkill(db, getRouter(), id, patch),
    deleteSkill: (id: string) => deleteAssistantSkill(db, id),
    setSkillDeprecated: (id: string, deprecated: boolean) =>
      setAssistantSkillDeprecated(db, id, deprecated),
    listMcpConnections: () => listMcpConnections(db),
    addMcpConnection: async (input: { name: string; endpoint: string; bearerToken?: string }) => {
      const created = await createMcpConnection(db, input);
      if (!created.connectionId) return created;
      return refreshMcpConnection(created.connectionId);
    },
    refreshMcpConnection,
    setMcpConnectionEnabled: async (id: string, enabled: boolean) => {
      if (!(await setMcpConnectionEnabled(db, id, enabled)))
        return { error: 'MCP connection not found.' };
      return enabled ? refreshMcpConnection(id) : { connectionId: id, status: 'disabled' as const };
    },
    deleteMcpConnection: (id: string) => deleteMcpConnection(db, id),
    getSettings: () => getSettingsOverview(db),
    getProfileOverview: () => getProfileOverview(db),
    getCostsDashboard: () => getCostsDashboard(db),
    getProactiveHealth: () => getProactiveHealth(db),
    updateSettings: (input: { timezone: string; locale: string; signature: string }) =>
      updateAssistantSettings(db, input),
    updateNotificationPrefs: (input: {
      quietStart: string;
      quietEnd: string;
      ambientDailyCap: string;
    }) => updateNotificationPrefs(db, input),
    setScheduleEnabled: (id: string, enabled: boolean) => setRecurringJobEnabled(db, id, enabled),
    deleteReminder: (id: string) => deleteReminder(db, id),
    setPolicyEnabled: (id: string, enabled: boolean) => setApprovalPolicyEnabled(db, id, enabled),
    deletePolicy: (id: string) => deleteApprovalPolicy(db, id),
    getDocuments: () => getDocumentsOverview(db),
    getWorkspacePage: (input: WorkspacePageRequest) => queryPostgresWorkspacePage(db, input),
    getDocument: (id: string, options?: Parameters<typeof getDocument>[2]) =>
      getDocument(db, id, options),
    deleteDocument: (id: string) => deleteDocument(db, workspace, id),
    uploadDocument: (input: { name: string; title?: string; mime?: string; bytes: Buffer }) =>
      uploadDocument(db, workspace, input),
    downloadArtifact: (path: string) => downloadArtifact(db, workspace, path),
    exportLongTermMemoryData: () => exportLongTermMemoryData(db),
    forgetLongTermMemory: () => forgetLongTermMemory(db, workspace),
    getImports: (input?: {
      sourceCursor?: string | null;
      filesCursor?: string | null;
      limit?: number;
    }) => getImportOverview(db, workspace, input),
    startImport: (path: string, source: string) =>
      startWorkspaceImport(db, workspace, path, source),
    purgeImport: (source: string) => purgeImportedSource(db, source),
    deleteImport: (source: string) => deleteImportedSource(db, workspace, source),
    reviewImport: (source: string, verdict: 'approve' | 'reject') =>
      reviewImportedSource(db, source, verdict),
    uploadImport: (input: {
      fileName: string;
      content: string;
      source?: string;
      voice?: boolean;
      register?: string;
    }) => uploadImport(db, workspace, input),
    getPrimaryConversationId: () => getPrimaryConversationId(db),
    recordOwnerLocationPing: (body: unknown) => recordOwnerLocationPing(db, body),
    registerDeviceToken: (body: unknown) => registerDeviceToken(db, body),
    recordOwnerForeground: () => recordOwnerForeground(db),
    recordRecallFeedback: (messageId: string, verdict: 'helpful' | 'not_helpful') =>
      recordRecallFeedback(db, messageId, verdict),
    listActivity: (input: {
      archived: boolean;
      filter: 'all' | 'needs-you' | 'working' | 'scheduled' | 'completed';
      limit?: number;
    }) => listActivity(db, input),
    listCommitments: () => listCommitmentOverview(db),
    listClosedCommitments: () => listClosedCommitmentOverview(db),
    reopenCommitment: (id: string, expectedUpdatedAt: Date, operationId: string) =>
      reopenOwnerCommitment(db, id, expectedUpdatedAt, operationId),
    resolveCommitment: (id: string, resolution: string) =>
      resolveOwnerCommitment(db, id, resolution),
    snoozeCommitment: (id: string, until: Date) => snoozeOwnerCommitment(db, id, until),
    dismissCommitment: (id: string) => dismissOwnerCommitment(db, id),
    correctCommitment: (
      id: string,
      patch: { title: string; details?: string; nextAction?: string },
    ) => correctOwnerCommitment(db, id, patch),
    listGoals: (archived: boolean) => listGoalsDashboard(db, archived),
    listApprovals: () => listApprovalInbox(db),
    decideApproval: (approvalId: string, decision: 'approved' | 'denied') =>
      decideApproval(db, approvalId, decision),
    // The layout calls this on every request of every route (force-dynamic),
    // and memory health aggregates the whole knowledge-memory table. A sidebar
    // badge does not need transactional freshness; 30 seconds keeps the scan
    // off the per-navigation path as the table grows.
    getShellStatus: (agentId: string) =>
      unstable_cache(() => getShellStatus(db, agentId), ['shell-status', agentId], {
        revalidate: 30,
      })(),
    createChat: () => createChatConversation(db),
    changeChatModel: (conversationId: string, modelId: string | null) =>
      changeChatModel(db, conversationId, modelId),
    archiveChat: (conversationId: string) => archiveChatConversation(db, conversationId),
    restoreChat: (conversationId: string) => restoreChatConversation(db, conversationId),
    hideChatMessage: (conversationId: string, messageId: string) =>
      hideChatMessage(db, conversationId, messageId),
    pulseMailCard: (
      conversationId: string,
      messageId: string,
      choice?: Parameters<typeof pulseMailCard>[4],
    ) => pulseMailCard(db, getEmailObligationRepository(), conversationId, messageId, choice),
    pulseCardRating: (
      target: Parameters<typeof pulseCardRating>[2],
      choice?: Parameters<typeof pulseCardRating>[3],
    ) => pulseCardRating(db, createPostgresPulseCardRatingRepository(db), target, choice),
    pulseMailFeedback: (
      conversationId: string,
      messageId: string,
      choice?: Parameters<typeof pulseMailFeedback>[4],
    ) =>
      pulseMailFeedback(
        db,
        createPostgresPulseMailFeedbackRepository(db),
        conversationId,
        messageId,
        choice,
      ),
    unhideChatMessage: (conversationId: string, messageId: string) =>
      unhideChatMessage(db, conversationId, messageId),
    acknowledgeMessageDelivery: (conversationId: string, messageId: string, clientId: string) =>
      acknowledgeChatMessageDelivery(db, conversationId, messageId, clientId),
    archiveInactiveChats: () => archiveInactiveChats(db),
    listChatHistory: (
      archived: boolean,
      observeStage?: ChatHistoryStageObserver,
      observePostgresAgentResolutionStage?: PostgresAgentResolutionStageObserver,
    ) => listChatHistory(db, archived, observeStage, observePostgresAgentResolutionStage),
    getChatConversation: (conversationId: string, input: ChatConversationViewInput) =>
      getChatConversationView(db, conversationId, input),
    getChatUpdates: (input: {
      conversationId: string;
      taskId?: string;
      cursor?: string;
      pageSize?: number;
      refreshIds?: string[];
      /** Hold the poll open for up to this long rather than answering "nothing yet". */
      waitMs?: number;
      /** The request's own signal, so a client that hangs up ends the hold. */
      signal?: AbortSignal;
    }) => waitForChatUpdates(db, input),
    submitCardForm: async (submission: CardFormSubmission) => {
      const agent = await getAgent(db);
      const admission = createCardFormAdmissionService(
        createPostgresCardFormAdmissionRepository(db),
      );
      const result = await admission.submit({ agentId: agent.id, submission });
      if (!result.ok) return result;
      const rows = await createPostgresApplicationChatPersistence(db).listMessagesByIds(
        agent.id,
        submission.conversationId,
        [result.messageId],
      );
      const message = rows?.find((row) => row.id === result.messageId);
      if (!message) throw new Error('Admitted form message could not be read back');
      return {
        ...result,
        messageCursor: encodeMessageCursor({ createdAt: message.createdAt, id: message.id }),
      };
    },
    isValidChatCursor,
    cancelChatTurn: (input: { conversationId: string; clientOperationId: string }) =>
      cancelChatTurn(db, input),
    handleChatTurn: (request: Request) =>
      handleChatTurn(request, {
        config: loadConfig(),
        db,
        router: getRouter(),
        estimatedCostTurnParking: getEstimatedCostTurnParking(),
      }),
    checkReadiness: () => checkReadiness(db),
  };
}

export function getCommitmentReminderService(ownerId: string) {
  if (loadConfig().PERSISTENCE_DRIVER !== 'firestore')
    return createPostgresCommitmentReminderService(getDb(), ownerId);
  return createCommitmentReminderService(
    new FirestoreCommitmentMutationRepository(getFirestoreInstallationStore(), ownerId),
  );
}

export function getApplication(): ReturnType<typeof createApplication> {
  globalCache.__assistantApplication ??= createApplication();
  return globalCache.__assistantApplication;
}

async function queryPostgresMobileDocumentPage(
  db: Db,
  input: { ownerId: string; limit: number; after?: MobileDocumentCursor },
) {
  const agent = await getAgent(db);
  if (agent.id !== input.ownerId) throw new Error('Document read is outside the configured owner');
  const afterDate = input.after ? new Date(input.after.createdAt) : undefined;
  const rows = await db
    .select({
      id: documents.id,
      title: documents.title,
      mime: documents.mime,
      source: documents.source,
      trust: documents.trust,
      status: documents.status,
      extractor: documents.extractor,
      extractionMetadata: documents.extractionMetadata,
      chunkCount: documents.chunkCount,
      charCount: documents.charCount,
      bytes: files.bytes,
      error: documents.error,
      createdAt: documents.createdAt,
    })
    .from(documents)
    .innerJoin(files, eq(files.id, documents.fileId))
    .where(
      and(
        eq(documents.agentId, input.ownerId),
        eq(files.agentId, input.ownerId),
        input.after && afterDate
          ? or(
              lt(documents.createdAt, afterDate),
              and(eq(documents.createdAt, afterDate), lt(documents.id, input.after.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(documents.createdAt), desc(documents.id))
    .limit(input.limit + 1);
  const primary = await getOrCreatePrimaryConversation(db, input.ownerId);
  const stats = await documentStats(db, input.ownerId);
  const selected = rows.slice(0, input.limit).map((row) => ({ ...row, bytes: row.bytes ?? 0 }));
  const tail = selected.at(-1);
  const hasMore = rows.length > input.limit;
  return {
    documents: selected,
    stats,
    primaryConversationId: primary.id,
    hasMore,
    nextCursor:
      hasMore && tail
        ? encodeMobileDocumentCursor({
            version: 1,
            ownerId: input.ownerId,
            id: tail.id,
            createdAt: tail.createdAt.toISOString(),
          })
        : null,
  };
}

async function queryFirestoreMobileDocumentPage(
  ownerId: string,
  limit: number,
  after?: MobileDocumentCursor,
) {
  const page = await new FirestoreDocumentReadRepository(
    getFirestoreInstallationStore(),
    ownerId,
  ).listPage(ownerId, {
    limit,
    ...(after ? { after: { id: after.id, createdAt: new Date(after.createdAt) } } : {}),
  });
  return {
    documents: page.documents,
    stats: page.stats,
    primaryConversationId: page.primaryConversationId,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor
      ? encodeMobileDocumentCursor({
          version: 1,
          ownerId,
          id: page.nextCursor.id,
          createdAt: page.nextCursor.createdAt.toISOString(),
        })
      : null,
  };
}

/** Server composition for the bounded mobile document read, including its privacy fence. */
export async function getMobileDocumentsPage(input: { limit: number; cursor: string | null }) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const ownerId = config.FIRESTORE_AGENT_ID;
    const after = input.cursor ? decodeMobileDocumentCursor(input.cursor, ownerId) : undefined;
    const page = await queryFirestoreMobileDocumentPage(ownerId, input.limit, after);
    return page;
  }
  const db = getDb();
  const ownerId = (await getAgent(db)).id;
  const after = input.cursor ? decodeMobileDocumentCursor(input.cursor, ownerId) : undefined;
  const page = await withPostgresPrivacyObservationFence(db, ownerId, () =>
    queryPostgresMobileDocumentPage(db, {
      ownerId,
      limit: input.limit,
      ...(after ? { after } : {}),
    }),
  );
  return page;
}

/** Server composition for the bounded mobile people read. */
export async function getMobilePeoplePage(input: { limit: number; cursor: string | null }) {
  const config = loadConfig();
  const now = new Date();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const ownerId = config.FIRESTORE_AGENT_ID;
    const after = input.cursor ? decodeMobilePeopleCursor(input.cursor, ownerId) : undefined;
    const page = await getFirestoreMobilePeopleDirectoryPage(
      getFirestoreInstallationStore(),
      ownerId,
      now,
      GRAPH_EXTRACTION_VERSION,
      { limit: input.limit, ...(after ? { after: { name: after.name, id: after.id } } : {}) },
    );
    return {
      people: page.people.map((row) => personSummaryFromStoredRow(row, now)),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor
        ? encodeMobilePeopleCursor({ version: 1, ownerId, ...page.nextCursor })
        : null,
      generatedAt: now.toISOString(),
    };
  }
  const db = getDb();
  const ownerId = (await getAgent(db)).id;
  const after = input.cursor ? decodeMobilePeopleCursor(input.cursor, ownerId) : undefined;
  const page = await withPostgresPrivacyObservationFence(db, ownerId, () =>
    listPeopleDirectoryPage(db, {
      now,
      limit: input.limit,
      ...(after ? { after: { name: after.name, id: after.id } } : {}),
    }),
  );
  return {
    people: page.people,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor
      ? encodeMobilePeopleCursor({ version: 1, ownerId, ...page.nextCursor })
      : null,
    generatedAt: now.toISOString(),
  };
}

type WorkspacePageRequest = {
  section: MobileWorkspacePageSection;
  ownerId: string;
  after?: MobileWorkspaceCursor;
  archived: boolean;
  limit: number;
};

function workspaceConversationCursor(after: MobileWorkspaceCursor | undefined) {
  return after?.updatedAt ? { id: after.afterId, updatedAt: new Date(after.updatedAt) } : undefined;
}

async function queryPostgresWorkspacePage(db: Db, input: WorkspacePageRequest) {
  if (input.section === 'import-sources' || input.section === 'import-files') {
    const overview = await getImportOverview(db, getWorkspace(), {
      ...(input.section === 'import-sources' ? { sourceCursor: input.after?.afterId ?? null } : {}),
      ...(input.section === 'import-files' ? { filesCursor: input.after?.afterId ?? null } : {}),
      limit: input.limit,
    });
    const isSources = input.section === 'import-sources';
    const availability = isSources ? overview.sourceAvailability : overview.filesAvailability;
    if (availability.status !== 'available')
      throw new Error(availability.message ?? 'Import section unavailable');
    const next = isSources
      ? overview.sourcePagination.nextCursor
      : overview.filesPagination.nextCursor;
    return {
      consistency: isSources
        ? overview.sourcePagination.consistency
        : overview.filesPagination.consistency,
      items: isSources
        ? overview.sources.map((source) => ({
            id: source.id,
            source: source.source,
            workspacePath: source.workspacePath,
            kind: source.kind,
            status: source.status,
            itemsTotal: source.itemsTotal,
            itemsProcessed: source.itemsProcessed,
            memoriesSaved: source.memoriesSaved,
            quarantinedNow: overview.quarantineBySource[source.source] ?? 0,
            taskId: source.taskId,
            error: source.error,
            updatedAt: source.updatedAt.toISOString(),
          }))
        : overview.unstartedFiles,
      hasMore: isSources ? overview.sourcePagination.hasMore : overview.filesPagination.hasMore,
      nextCursor:
        next !== null
          ? encodeMobileWorkspaceCursor({
              version: 1,
              section: input.section,
              ownerId: input.ownerId,
              afterId: next,
            })
          : null,
    };
  }
  if (input.section === 'chats') {
    const chat = createPostgresApplicationChatPersistence(db);
    const page = await chat.listConversations(input.ownerId, {
      archived: input.archived,
      limit: input.limit,
      ...(workspaceConversationCursor(input.after)
        ? { after: workspaceConversationCursor(input.after) }
        : {}),
    });
    const active = new Set(await chat.listActiveConversationIds(input.ownerId));
    const tail = page.nextCursor;
    return {
      items: page.conversations.map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        isPrimary: conversation.isPrimary,
        updatedAt: conversation.updatedAt,
        active: active.has(conversation.id),
      })),
      hasMore: page.hasMore,
      nextCursor: tail
        ? encodeMobileWorkspaceCursor({
            version: 1,
            section: 'chats',
            ownerId: input.ownerId,
            archived: input.archived,
            afterId: tail.id,
            updatedAt: tail.updatedAt.toISOString(),
          })
        : null,
    };
  }
  if (input.section === 'skills') {
    const rows = await db
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.agentId, input.ownerId),
          input.after ? gt(skills.id, input.after.afterId) : undefined,
        ),
      )
      .orderBy(asc(skills.id))
      .limit(input.limit + 1);
    const items = rows
      .slice(0, input.limit)
      .map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
    const hasMore = rows.length > input.limit;
    const tail = items.at(-1);
    return {
      items,
      hasMore,
      nextCursor:
        hasMore && tail
          ? encodeMobileWorkspaceCursor({
              version: 1,
              section: 'skills',
              ownerId: input.ownerId,
              afterId: tail.id,
            })
          : null,
    };
  }
  if (input.section === 'anomalies') {
    const rows = await db
      .select()
      .from(anomalies)
      .where(
        and(
          eq(anomalies.agentId, input.ownerId),
          eq(anomalies.status, 'open'),
          input.after ? gt(anomalies.id, input.after.afterId) : undefined,
        ),
      )
      .orderBy(asc(anomalies.id))
      .limit(input.limit + 1);
    const items = rows.slice(0, input.limit).map((row) => ({
      id: row.id,
      kind: row.kind,
      toolName: row.toolName,
      detail: row.detail,
      observed: row.observed,
      expected: row.expected,
      citationCount: row.toolCallIds.length,
      hasPolicy: row.policyId !== null,
      createdAt: row.createdAt.toISOString(),
    }));
    const hasMore = rows.length > input.limit;
    const tail = items.at(-1);
    return {
      items,
      hasMore,
      nextCursor:
        hasMore && tail
          ? encodeMobileWorkspaceCursor({
              version: 1,
              section: 'anomalies',
              ownerId: input.ownerId,
              afterId: tail.id,
            })
          : null,
    };
  }
  const rows = await db
    .select()
    .from(improvementProposals)
    .where(
      and(
        eq(improvementProposals.agentId, input.ownerId),
        eq(improvementProposals.status, 'open'),
        input.after ? gt(improvementProposals.id, input.after.afterId) : undefined,
      ),
    )
    .orderBy(asc(improvementProposals.id))
    .limit(input.limit + 1);
  const items = rows.slice(0, input.limit).map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    rationale: row.rationale,
    suggestion:
      typeof (row.change as { suggestion?: unknown } | null)?.suggestion === 'string'
        ? (row.change as { suggestion: string }).suggestion
        : '',
    evidenceCount: row.evidenceIds.length,
    applyable: row.kind === 'model_role',
    createdAt: row.createdAt.toISOString(),
  }));
  const hasMore = rows.length > input.limit;
  const tail = items.at(-1);
  return {
    items,
    hasMore,
    nextCursor:
      hasMore && tail
        ? encodeMobileWorkspaceCursor({
            version: 1,
            section: 'improvements',
            ownerId: input.ownerId,
            afterId: tail.id,
          })
        : null,
  };
}

async function queryFirestoreWorkspacePage(
  store: ReturnType<typeof getFirestoreInstallationStore>,
  input: WorkspacePageRequest,
) {
  if (input.section === 'import-sources' || input.section === 'import-files') {
    const overview = await getImportOverview(
      new FirestoreImportOverviewRepository(store, input.ownerId),
      getWorkspace(),
      {
        ...(input.section === 'import-sources'
          ? { sourceCursor: input.after?.afterId ?? null }
          : {}),
        ...(input.section === 'import-files' ? { filesCursor: input.after?.afterId ?? null } : {}),
        limit: input.limit,
      },
    );
    const isSources = input.section === 'import-sources';
    const availability = isSources ? overview.sourceAvailability : overview.filesAvailability;
    if (availability.status !== 'available')
      throw new Error(availability.message ?? 'Import section unavailable');
    const next = isSources
      ? overview.sourcePagination.nextCursor
      : overview.filesPagination.nextCursor;
    return {
      consistency: isSources
        ? overview.sourcePagination.consistency
        : overview.filesPagination.consistency,
      items: isSources
        ? overview.sources.map((source) => ({
            id: source.id,
            source: source.source,
            workspacePath: source.workspacePath,
            kind: source.kind,
            status: source.status,
            itemsTotal: source.itemsTotal,
            itemsProcessed: source.itemsProcessed,
            memoriesSaved: source.memoriesSaved,
            quarantinedNow: overview.quarantineBySource[source.source] ?? 0,
            taskId: source.taskId,
            error: source.error,
            updatedAt: source.updatedAt.toISOString(),
          }))
        : overview.unstartedFiles,
      hasMore: isSources ? overview.sourcePagination.hasMore : overview.filesPagination.hasMore,
      nextCursor:
        next !== null
          ? encodeMobileWorkspaceCursor({
              version: 1,
              section: input.section,
              ownerId: input.ownerId,
              afterId: next,
            })
          : null,
    };
  }
  if (input.section === 'chats') {
    const chat = new FirestoreApplicationChatPersistence(store);
    const page = await chat.listConversations(input.ownerId, {
      archived: input.archived,
      limit: input.limit,
      ...(workspaceConversationCursor(input.after)
        ? { after: workspaceConversationCursor(input.after) }
        : {}),
    });
    const active = new Set(await chat.listActiveConversationIds(input.ownerId));
    const tail = page.nextCursor;
    return {
      items: page.conversations.map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        isPrimary: conversation.isPrimary,
        updatedAt: conversation.updatedAt,
        active: active.has(conversation.id),
      })),
      hasMore: page.hasMore,
      nextCursor: tail
        ? encodeMobileWorkspaceCursor({
            version: 1,
            section: 'chats',
            ownerId: input.ownerId,
            archived: input.archived,
            afterId: tail.id,
            updatedAt: tail.updatedAt.toISOString(),
          })
        : null,
    };
  }
  const pageInput = { afterId: input.after?.afterId, limit: input.limit };
  if (input.section === 'skills') {
    const page = await new FirestoreSkillLibraryRepository(store).listPage(
      input.ownerId,
      pageInput,
    );
    return {
      items: page.items.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() })),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor
        ? encodeMobileWorkspaceCursor({
            version: 1,
            section: 'skills',
            ownerId: input.ownerId,
            afterId: page.nextCursor,
          })
        : null,
    };
  }
  if (input.section === 'anomalies') {
    const page = await new FirestoreWorkspaceAnomalyRepository(store).listOpenPage(
      input.ownerId,
      pageInput,
    );
    return {
      items: page.items.map((row) => ({
        id: row.id,
        kind: row.kind,
        toolName: row.toolName,
        detail: row.detail,
        observed: row.observed,
        expected: row.expected,
        citationCount: row.toolCallIds.length,
        hasPolicy: row.policyId !== null,
        createdAt: row.createdAt.toISOString(),
      })),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor
        ? encodeMobileWorkspaceCursor({
            version: 1,
            section: 'anomalies',
            ownerId: input.ownerId,
            afterId: page.nextCursor,
          })
        : null,
    };
  }
  const page = await new FirestoreWorkspaceImprovementRepository(store).listOpenPage(
    input.ownerId,
    pageInput,
  );
  return {
    items: page.items.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      rationale: row.rationale,
      suggestion: typeof row.change.suggestion === 'string' ? row.change.suggestion : '',
      evidenceCount: row.evidenceIds.length,
      applyable: row.kind === 'model_role',
      createdAt: row.createdAt.toISOString(),
    })),
    hasMore: page.hasMore,
    nextCursor: page.nextCursor
      ? encodeMobileWorkspaceCursor({
          version: 1,
          section: 'improvements',
          ownerId: input.ownerId,
          afterId: page.nextCursor,
        })
      : null,
  };
}

export async function getMobileWorkspaceSectionPage(input: {
  section: MobileWorkspacePageSection;
  archived: boolean;
  limit: number;
  cursor: string | null;
}) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const ownerId = config.FIRESTORE_AGENT_ID;
    const after = input.cursor
      ? decodeMobileWorkspaceCursor(input.cursor, {
          section: input.section,
          ownerId,
          ...(input.section === 'chats' ? { archived: input.archived } : {}),
        })
      : undefined;
    const store = getFirestoreInstallationStore();
    const fence = await readPrivacyErasureFence(store, ownerId);
    const page = await queryFirestoreWorkspacePage(store, {
      ...input,
      ownerId,
      ...(after ? { after } : {}),
    });
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return page;
  }
  const db = getDb();
  const ownerId = (await getAgent(db)).id;
  const after = input.cursor
    ? decodeMobileWorkspaceCursor(input.cursor, {
        section: input.section,
        ownerId,
        ...(input.section === 'chats' ? { archived: input.archived } : {}),
      })
    : undefined;
  if (input.section === 'import-sources' || input.section === 'import-files') {
    // getImportOverview owns one bounded owner/privacy-fenced transaction for
    // both independently paged streams. Wrapping the same read here would open
    // a second transaction that waits on its own owner-row lock.
    return queryPostgresWorkspacePage(db, { ...input, ownerId, ...(after ? { after } : {}) });
  }
  return withPostgresPrivacyObservationFence(db, ownerId, () =>
    queryPostgresWorkspacePage(db, { ...input, ownerId, ...(after ? { after } : {}) }),
  );
}

export async function withPostgresMobileWorkspaceRead<T>(
  read: (context: {
    ownerId: string;
    application: ReturnType<typeof createApplication>;
  }) => Promise<T>,
): Promise<T> {
  const db = getDb();
  const ownerId = (await getAgent(db)).id;
  return withPostgresPrivacyObservationFence(db, ownerId, () =>
    read({ ownerId, application: getApplication() }),
  );
}

/** Portable chat operations exposed to web and mobile transports in Firestore mode. */
function createFirestoreChatApplication() {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const store = getFirestoreInstallationStore();
  const persistence = createFirestoreExecutionPersistence(
    store,
    config.FIRESTORE_AGENT_ID,
    parseFirestoreEmbeddingSpace(config.FIRESTORE_EMBEDDING_SPACE),
  );
  const embeddingSpace = parseFirestoreEmbeddingSpace(config.FIRESTORE_EMBEDDING_SPACE);
  const chat = new FirestoreApplicationChatPersistence(store, config.FIRESTORE_AGENT_ID);
  const recallFeedback = new FirestoreRecallFeedbackRepository(store);
  const shellStatus = new FirestoreShellStatusRepository(store, config.FIRESTORE_AGENT_ID);
  const modelConnections = new FirestoreModelConnectionRepository(store);
  const router = new ModelRouter(
    persistence.modelRouting,
    config.OPENROUTER_API_KEY,
    config.LLM_AUDIT_CAPTURE,
    createConnectedModelProviders(config, () => modelConnections.list()),
    embeddingSpace,
  );
  const ownerGraphFacts = new FirestoreOwnerKnowledgeGraphFactRepository(
    store,
    embeddingSpace,
    config.FIRESTORE_AGENT_ID,
  );
  const ownerGraphEmbedding = {
    embed: (texts: string[]) => router.embed(texts, { expectedSpace: embeddingSpace }),
    embeddingSpace: async () => embeddingSpace,
  };
  const locationPings = new FirestoreLocationPingRepository(store);
  const imports: ImportCommandPersistence = {
    kind: 'import-command-persistence',
    imports: new FirestoreImportCommandRepository(store, config.FIRESTORE_AGENT_ID),
    ownerCards: persistence.ownerCardCompilation,
  };
  const deviceTokens = new FirestoreDeviceTokenRepository(store);
  const memoryCommands = createProfileMemoryCommands(
    createFirestoreProfileMemoryCommandPersistence(store, embeddingSpace),
    {
      embed: async (texts: string[]) => {
        const vectors = await router.embed(texts, {
          expectedSpace: embeddingSpace,
        });
        for (const vector of vectors) validateEmbedding(embeddingSpace, vector);
        return vectors;
      },
      embedWithIdentity: async (texts: string[]) => ({
        embeddings: await router.embed(texts, { expectedSpace: embeddingSpace }),
        embeddingSpaceKey: embeddingSpaceIdentityKey(embeddingSpace),
      }),
    },
  );
  const commitments = new FirestoreCommitmentMutationRepository(store, config.FIRESTORE_AGENT_ID);
  const chatReads = { chat, generatedCards: persistence.generatedCards };
  const settings = createFirestoreSettingsPersistence(store, config.FIRESTORE_AGENT_ID);
  const skillMutations = new FirestoreSkillMutationRepository(store, embeddingSpace);
  const skillEmbeddingText = (input: {
    name: string;
    preconditions: string;
    steps: string;
    gotchas: string;
  }) =>
    [
      input.name,
      input.preconditions && `When: ${input.preconditions}`,
      input.steps && `Steps: ${input.steps}`,
      input.gotchas && `Gotchas: ${input.gotchas}`,
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000);
  const embedSkillText = async (text: string): Promise<number[]> => {
    const [vector] = await router.embed([text], {
      expectedSpace: embeddingSpace,
    });
    const result = vector ?? [];
    validateEmbedding(embeddingSpace, result);
    return result;
  };
  const embedSkill = async (input: {
    name: string;
    preconditions: string;
    steps: string;
    gotchas: string;
  }) => {
    return embedSkillText(skillEmbeddingText(input));
  };
  return {
    calendarDuplicateRouter: router,
    ownerGraphEmbedding,
    recordOwnerLocationPing: async (body: unknown) => {
      const agent = await chat.resolveAgent();
      return recordOwnerLocationPingWithRepository(
        locationPings,
        persistence.tasks,
        { id: agent.id, timezone: agent.timezone || 'UTC' },
        body,
      );
    },
    organizeMemoryNow: () =>
      organizeMemoryNowWithRepository(
        new FirestoreActiveJobLookup(store),
        persistence.tasks,
        config.FIRESTORE_AGENT_ID,
      ),
    registerDeviceToken: (body: unknown) =>
      registerDeviceTokenWithRepository(deviceTokens, config.FIRESTORE_AGENT_ID, body),
    checkReadiness: () =>
      checkReadinessWithProbe(async () => {
        const agents = await store.collection('agents').limit(2).get();
        return agents.size === 1 && agents.docs[0]?.get('id') === config.FIRESTORE_AGENT_ID;
      }),
    ...memoryCommands,
    resolveCommitment: (id: string, resolution: string) => commitments.resolve(id, resolution),
    listClosedCommitments: () =>
      getFirestoreClosedCommitmentOverview(store, config.FIRESTORE_AGENT_ID),
    reopenCommitment: (id: string, expectedUpdatedAt: Date, operationId: string) =>
      commitments.reopen(id, expectedUpdatedAt, operationId),
    snoozeCommitment: (id: string, until: Date) => commitments.snooze(id, until),
    dismissCommitment: (id: string) => commitments.dismiss(id),
    correctCommitment: (
      id: string,
      patch: { title: string; details?: string; nextAction?: string },
    ) =>
      commitments.correct(id, {
        title: patch.title,
        details: patch.details ?? '',
        nextAction: patch.nextAction ?? '',
      }),
    addOwnerKnowledgeGraphFact: (input: {
      subjectLabel: string;
      subjectKind: string;
      subjectId?: string;
      subjectContactId?: string;
      predicate: string;
      objectLabel: string;
      objectKind: string;
      objectId?: string;
      note: string;
    }) => addOwnerKnowledgeGraphFactFromRepository(ownerGraphFacts, ownerGraphEmbedding, input),
    correctOwnerKnowledgeGraphFact: (
      relationId: string,
      input: Parameters<typeof correctOwnerKnowledgeGraphFactFromRepository>[3],
    ) =>
      correctOwnerKnowledgeGraphFactFromRepository(
        ownerGraphFacts,
        ownerGraphEmbedding,
        relationId,
        input,
      ),
    embedSkillText,
    startImport: (path: string, source: string) =>
      startWorkspaceImport(imports, getWorkspace(), path, source),
    purgeImport: (source: string) => purgeImportedSource(imports, source),
    deleteImport: (source: string) => deleteImportedSource(imports, getWorkspace(), source),
    reviewImport: (source: string, verdict: 'approve' | 'reject') =>
      reviewImportedSource(imports, source, verdict),
    uploadImport: (input: Parameters<typeof uploadImport>[2]) =>
      uploadImport(imports, getWorkspace(), input),
    getWorkspaceSettings: () => getSettingsOverview(settings),
    addSkill: async (input: {
      name: string;
      preconditions: string;
      steps: string;
      gotchas: string;
    }) => {
      const normalized = {
        name: input.name.trim().slice(0, 200),
        preconditions: input.preconditions.trim(),
        steps: input.steps.trim(),
        gotchas: input.gotchas.trim(),
      };
      if (!normalized.name) return { error: 'Give the skill a name.' };
      if (!normalized.steps) return { error: 'Describe the steps.' };
      try {
        const embedding = await embedSkill(normalized);
        await skillMutations.saveOwner(config.FIRESTORE_AGENT_ID, normalized, embedding);
        return {};
      } catch (error) {
        return { error: error instanceof Error ? error.message : 'Skill could not be saved.' };
      }
    },
    editSkill: async (
      id: string,
      input: { name: string; preconditions: string; steps: string; gotchas: string },
    ) => {
      const normalized = {
        name: input.name.trim().slice(0, 200),
        preconditions: input.preconditions.trim(),
        steps: input.steps.trim(),
        gotchas: input.gotchas.trim(),
      };
      if (!normalized.name || !normalized.steps) return { error: 'Name and steps are required.' };
      try {
        const embedding = await embedSkill(normalized);
        await skillMutations.editOwner(config.FIRESTORE_AGENT_ID, id, normalized, embedding);
        return {};
      } catch (error) {
        return { error: error instanceof Error ? error.message : 'Skill could not be saved.' };
      }
    },
    deleteSkill: (id: string) => skillMutations.delete(config.FIRESTORE_AGENT_ID, id),
    setSkillDeprecated: (id: string, deprecated: boolean) =>
      skillMutations.setDeprecated(config.FIRESTORE_AGENT_ID, id, deprecated),
    getGeneratedCards: () => persistence.generatedCards,
    getCardRefresh: () => persistence.cardRefresh,
    getAgentIdentity: async () => {
      const agent = await chat.resolveAgent();
      return { id: agent.id, name: agent.name || 'Assistant', avatarUrl: agent.avatarUrl ?? null };
    },
    getAgentTimezone: async () => (await chat.resolveAgent()).timezone || 'UTC',
    getShellStatus: (agentId: string) =>
      unstable_cache(
        () => getShellStatus(shellStatus, agentId),
        ['firestore-shell-status', config.GCP_PROJECT, config.ASSISTANT_WORKSPACE_ID, agentId],
        { revalidate: 30 },
      )(),
    getPrimaryConversationId: () => getPrimaryConversationId(chat),
    createChat: () => createChatConversation(chat),
    changeChatModel: (conversationId: string, modelId: string | null) =>
      changeChatModel(chat, conversationId, modelId),
    archiveChat: (conversationId: string) => archiveChatConversation(chat, conversationId),
    restoreChat: (conversationId: string) => restoreChatConversation(chat, conversationId),
    hideChatMessage: (conversationId: string, messageId: string) =>
      hideChatMessage(chat, conversationId, messageId),
    pulseMailCard: (
      conversationId: string,
      messageId: string,
      choice?: Parameters<typeof pulseMailCard>[4],
    ) => pulseMailCard(chat, getEmailObligationRepository(), conversationId, messageId, choice),
    pulseCardRating: (
      target: Parameters<typeof pulseCardRating>[2],
      choice?: Parameters<typeof pulseCardRating>[3],
    ) => pulseCardRating(chat, new FirestorePulseCardRatingRepository(store), target, choice),
    pulseMailFeedback: (
      conversationId: string,
      messageId: string,
      choice?: Parameters<typeof pulseMailFeedback>[4],
    ) =>
      pulseMailFeedback(
        chat,
        new FirestorePulseMailFeedbackRepository(store),
        conversationId,
        messageId,
        choice,
      ),
    unhideChatMessage: (conversationId: string, messageId: string) =>
      unhideChatMessage(chat, conversationId, messageId),
    acknowledgeMessageDelivery: (conversationId: string, messageId: string, clientId: string) =>
      acknowledgeChatMessageDelivery(chat, conversationId, messageId, clientId),
    archiveInactiveChats: () => archiveInactiveChats(chat),
    listChatHistory: (
      archived: boolean,
      observeStage?: ChatHistoryStageObserver,
      _observePostgresAgentResolutionStage?: PostgresAgentResolutionStageObserver,
    ) => listChatHistory(chat, archived, observeStage),
    getChatConversation: (conversationId: string, input: ChatConversationViewInput) =>
      getChatConversationView(chatReads, conversationId, input),
    cancelChatTurn: (input: { conversationId: string; clientOperationId: string }) =>
      cancelChatTurn(chat, input),
    handleChatTurn: (request: Request) =>
      handleChatTurn(request, {
        config,
        router,
        chat,
        persistence,
        estimatedCostTurnParking: getEstimatedCostTurnParking(),
      }),
    getChatUpdates: (input: Parameters<typeof waitForChatUpdates>[1]) =>
      waitForChatUpdates(chatReads, input),
    submitCardForm: async (submission: CardFormSubmission) => {
      const admission = createCardFormAdmissionService(
        createFirestoreCardFormAdmissionRepository(store, config.FIRESTORE_AGENT_ID),
      );
      const result = await admission.submit({
        agentId: config.FIRESTORE_AGENT_ID,
        submission,
      });
      if (!result.ok) return result;
      const rows = await chat.listMessagesByIds(
        config.FIRESTORE_AGENT_ID,
        submission.conversationId,
        [result.messageId],
      );
      const message = rows?.find((row) => row.id === result.messageId);
      if (!message) throw new Error('Admitted form message could not be read back');
      return {
        ...result,
        messageCursor: encodeMessageCursor({ createdAt: message.createdAt, id: message.id }),
      };
    },
    isValidChatCursor,
    recordRecallFeedback: (messageId: string, verdict: 'helpful' | 'not_helpful') =>
      recordRecallFeedbackWithRepository(
        recallFeedback,
        config.FIRESTORE_AGENT_ID,
        messageId,
        verdict,
      ),
  };
}

const firestoreChatCache = globalThis as unknown as {
  __assistantFirestoreChatApplication?: ReturnType<typeof createFirestoreChatApplication>;
};

function getFirestoreChatApplication() {
  firestoreChatCache.__assistantFirestoreChatApplication ??= createFirestoreChatApplication();
  return firestoreChatCache.__assistantFirestoreChatApplication;
}

export function embedFirestoreSkillText(text: string): Promise<number[]> {
  return getFirestoreChatApplication().embedSkillText(text);
}

/** Owner and saved due occurrence are checked independently of the notification. */
export async function hasCurrentCommitmentDueOccurrence(target: {
  agentId: string;
  id: string;
  dueAt: string;
  expectedUpdatedAt?: string;
}): Promise<boolean> {
  const matches = (
    row:
      | Pick<
          Records['commitments'],
          'id' | 'agentId' | 'dueAt' | 'status' | 'resolvedAt' | 'updatedAt'
        >
      | undefined,
  ) =>
    matchesCommitmentDueOccurrence(row, target) &&
    (target.expectedUpdatedAt === undefined ||
      (row?.updatedAt instanceof Date && row.updatedAt.toISOString() === target.expectedUpdatedAt));
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const saved = await getFirestoreInstallationStore().doc('commitments', target.id).get();
    const row = saved.data();
    return matches(row ? decodeRecord<Records['commitments']>(row) : undefined);
  }
  const [row] = await getDb()
    .select({
      id: commitments.id,
      agentId: commitments.agentId,
      dueAt: commitments.dueAt,
      resolvedAt: commitments.resolvedAt,
      status: commitments.status,
      updatedAt: commitments.updatedAt,
    })
    .from(commitments)
    .where(and(eq(commitments.id, target.id), eq(commitments.agentId, target.agentId)))
    .limit(1);
  return matches(row);
}

export async function savedOwnerAssistantMessageParts(
  agentId: string,
  conversationId: string,
  messageId: string,
) {
  const chat =
    loadConfig().PERSISTENCE_DRIVER === 'firestore'
      ? new FirestoreApplicationChatPersistence(getFirestoreInstallationStore(), agentId)
      : createPostgresApplicationChatPersistence(getDb());
  const [row] = (await chat.listMessagesByIds(agentId, conversationId, [messageId])) ?? [];
  return row?.role === 'assistant' &&
    row.origin === 'assistant' &&
    row.hiddenAt == null &&
    Array.isArray(row.parts)
    ? row.parts
    : [];
}

export function readOrDecideDeliveryNotice(
  target: import('@assistant/persistence').DeliveryNoticeTarget,
) {
  return loadConfig().PERSISTENCE_DRIVER === 'firestore'
    ? firestoreDeliveryNotice(getFirestoreInstallationStore(), target)
    : postgresDeliveryNotice(getDb(), target);
}

export async function savedInvitationRsvp(
  scope: InvitationRsvpScope,
  choice?: InvitationRsvpChoice,
) {
  const config = loadConfig();
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  if (
    choice &&
    (config.RESTORE_REHEARSAL ||
      config.ASSISTANT_RELEASE_WRITES_PAUSED ||
      (!firestore && config.POSTGRES_SOURCE_WRITES_FENCED))
  )
    return null;
  const ports = firestore
    ? createFirestoreExecutionPersistence(
        getFirestoreInstallationStore(),
        config.FIRESTORE_AGENT_ID,
        parseFirestoreEmbeddingSpace(config.FIRESTORE_EMBEDDING_SPACE),
      )
    : createPostgresExecutionPersistence(getDb());
  const owner = firestore
    ? config.FIRESTORE_AGENT_ID
    : await assertPostgresInstallationOwner(getDb());
  const emailAuthorized = Boolean(
    config.ASSISTANT_MODULES?.includes('google') &&
      config.GOOGLE_OAUTH_CLIENT_ID &&
      config.GOOGLE_OAUTH_CLIENT_SECRET &&
      config.BOT_GOOGLE_REFRESH_TOKEN,
  );
  return choice
    ? requestInvitationRsvp(ports, owner, { scope, choice }, new Date(), emailAuthorized)
    : readInvitationRsvp(ports, owner, scope, emailAuthorized);
}

export function getChatApplication() {
  return loadConfig().PERSISTENCE_DRIVER === 'firestore'
    ? getFirestoreChatApplication()
    : getApplication();
}

/** Owner graph writes use the selected driver's atomic persistence boundary. */
export function addOwnerKnowledgeGraphFactForCurrentPersistence(input: {
  subjectLabel: string;
  subjectKind: string;
  subjectId?: string;
  subjectContactId?: string;
  predicate: string;
  objectLabel: string;
  objectKind: string;
  objectId?: string;
  note: string;
}) {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore')
    return getFirestoreChatApplication().addOwnerKnowledgeGraphFact(input);
  return addOwnerKnowledgeGraphFact(getDb(), getRouter(), input);
}

/** Source-backed relationship correction on the selected driver's atomic write boundary. */
export function correctOwnerKnowledgeGraphFactForCurrentPersistence(
  relationId: string,
  input: Parameters<typeof correctKnowledgeGraphRelation>[3],
) {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore')
    return getFirestoreChatApplication().correctOwnerKnowledgeGraphFact(relationId, input);
  return correctKnowledgeGraphRelation(getDb(), getRouter(), relationId, input);
}

/** The mobile workspace settings section for the configured owner. */
export function getWorkspaceSettings() {
  return getFirestoreChatApplication().getWorkspaceSettings();
}

/** Record an owner location ping and run the arrival hook with the configured driver. */
export function recordOwnerLocation(body: unknown) {
  return getChatApplication().recordOwnerLocationPing(body);
}

/** Stream an owner artifact with the configured driver's `files` record as the gate. */
export function downloadOwnerArtifact(workspacePath: string) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return getApplication().downloadArtifact(workspacePath);
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  return downloadArtifactWithLookup(
    new FirestoreWorkspaceFileLookup(getFirestoreInstallationStore()),
    getWorkspace(),
    config.FIRESTORE_AGENT_ID,
    workspacePath,
  );
}

/** Queue an owner-requested memory organization pass with the configured driver. */
export function organizeOwnerMemoryNow() {
  return loadConfig().PERSISTENCE_DRIVER === 'firestore'
    ? getFirestoreChatApplication().organizeMemoryNow()
    : organizeMemoryNow(getDb());
}

/** Register the owner's APNs token with the configured driver. */
export function registerOwnerDeviceToken(body: unknown) {
  return getChatApplication().registerDeviceToken(body);
}

/** Readiness for the configured driver; Firestore never opens a SQL connection. */
export async function checkWebReadiness() {
  const config = loadConfig();
  if (config.RESTORE_REHEARSAL) {
    try {
      await assertPostgresRestoreRehearsalReadOnly(getDb());
    } catch {
      return { ready: false, database: 'unavailable' as const };
    }
  }
  return getChatApplication().checkReadiness();
}

/**
 * Owner memory and open-loop commands for the configured driver. Both
 * compositions bind the same application commands; only persistence differs.
 */
export function getOwnerMemoryCommands() {
  const application =
    loadConfig().PERSISTENCE_DRIVER === 'firestore'
      ? getFirestoreChatApplication()
      : getApplication();
  return {
    confirmMemory: application.confirmMemory,
    restoreMemory: application.restoreMemory,
    correctMemory: application.correctMemory,
    forgetMemory: application.forgetMemory,
    setMemoryProminence: application.setMemoryProminence,
    approveQuarantinedMemory: application.approveQuarantinedMemory,
    rejectQuarantinedMemory: application.rejectQuarantinedMemory,
    createMemory: application.createMemory,
    resolveCommitment: application.resolveCommitment,
    listClosedCommitments: application.listClosedCommitments,
    reopenCommitment: application.reopenCommitment,
    snoozeCommitment: application.snoozeCommitment,
    dismissCommitment: application.dismissCommitment,
    correctCommitment: application.correctCommitment,
  };
}

/**
 * Owner import commands for the configured driver. Uploaded bytes go to the
 * installation's workspace store either way; only the records differ.
 */
export function getImportCommands() {
  const application =
    loadConfig().PERSISTENCE_DRIVER === 'firestore'
      ? getFirestoreChatApplication()
      : getApplication();
  return {
    startImport: application.startImport,
    purgeImport: application.purgeImport,
    deleteImport: application.deleteImport,
    reviewImport: application.reviewImport,
    uploadImport: application.uploadImport,
  };
}

/** The administration console and bot use the same owner-scoped evidence projection. */
export async function getOwnerAuditInvestigation(
  taskId: string,
  options: Parameters<typeof readAuditInvestigation>[3] = {},
) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore')
    return readAuditInvestigation(
      new FirestoreAuditInvestigationRepository(getFirestoreInstallationStore()),
      config.FIRESTORE_AGENT_ID,
      taskId,
      options,
    );
  const db = getDb();
  const agent = await getAgent(db);
  return readAuditInvestigation(
    createPostgresAuditInvestigationRepository(db),
    agent.id,
    taskId,
    options,
  );
}

/** Shared owner-scoped repair service for web and native clients. */
export async function getSelfRepairService(): Promise<{
  repository: SelfRepairRepository;
  agentId: string;
}> {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore')
    return {
      repository: new FirestoreSelfRepairRepository(
        getFirestoreInstallationStore(),
        config.FIRESTORE_AGENT_ID,
      ),
      agentId: config.FIRESTORE_AGENT_ID,
    };
  const db = getDb();
  return { repository: createPostgresSelfRepairRepository(db), agentId: (await getAgent(db)).id };
}

/** Composition boundary for owner-scoped historical task discovery. */
export async function getTaskDiscoveryPorts() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore')
    return {
      repository: new FirestoreTaskDiscoveryRepository(getFirestoreInstallationStore()),
      agentId: config.FIRESTORE_AGENT_ID,
    };
  return {
    repository: createPostgresTaskDiscoveryRepository(getDb()),
    agentId: (await getAgent(getDb())).id,
  };
}

/** One exact note read, never a per-card provenance scan or an authoring call. */
export async function loadOwnerMemoryEditorView(
  memoryId: string,
  formSessionScope: string | undefined,
) {
  const [
    { readPostgresOwnerEditorIssuanceContext, readPostgresOwnerMemoryRemovalSnapshot },
    {
      readFirestoreOwnerEditorIssuanceContext,
      readFirestoreOwnerMemoryEditorSnapshot,
      readFirestoreOwnerMemoryRemovalSnapshot,
    },
    { buildOwnerMemoryEditorView },
  ] = await Promise.all([
    import('@assistant/db'),
    import('@assistant/firestore'),
    import('./owner-memory-editor-view'),
  ]);
  const config = loadConfig();
  const enabled =
    !config.ASSISTANT_RELEASE_WRITES_PAUSED &&
    !config.RESTORE_REHEARSAL &&
    !(config.PERSISTENCE_DRIVER !== 'firestore' && config.POSTGRES_SOURCE_WRITES_FENCED);
  const finish = (
    snapshot: NonNullable<
      Awaited<ReturnType<typeof readPostgresOwnerMemoryRemovalSnapshot>>
    >['snapshot'],
    context: Awaited<ReturnType<typeof readPostgresOwnerEditorIssuanceContext>>,
    removalImpact?: import('@assistant/persistence').OwnerEditorMemoryRemovalImpact | null,
  ) =>
    buildOwnerMemoryEditorView({
      snapshot,
      removalImpact,
      context,
      formSessionScope,
      secret: config.AUTH_SECRET,
      enabled,
    });
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return withPostgresMemoryBrowseRead(async (tx) => {
      const ownerId = await assertPostgresInstallationOwner(tx);
      const context = await readPostgresOwnerEditorIssuanceContext(tx, ownerId);
      const removal = await readPostgresOwnerMemoryRemovalSnapshot(
        tx,
        ownerId,
        memoryId,
        enabled &&
          Boolean(config.AUTH_SECRET) &&
          isValidFormSessionScope(formSessionScope) &&
          !!context,
      );
      return removal ? finish(removal.snapshot, context, removal.impact) : null;
    });
  if (validateAgentPersistenceConfig(config).length)
    throw new Error('Memory persistence is unavailable');
  const store = getFirestoreInstallationStore();
  const canReviewRemovalImpact =
    enabled && Boolean(config.AUTH_SECRET) && isValidFormSessionScope(formSessionScope);
  return store.db.runTransaction(async (tx) => {
    const snapshot = await readFirestoreOwnerMemoryEditorSnapshot(
      store,
      config.FIRESTORE_AGENT_ID,
      memoryId,
      tx,
    );
    if (!snapshot) return null;
    let context: Awaited<ReturnType<typeof readFirestoreOwnerEditorIssuanceContext>> = null;
    if (snapshot.eligible && canReviewRemovalImpact)
      context = await readFirestoreOwnerEditorIssuanceContext(store, config.FIRESTORE_AGENT_ID, tx);
    let impact: import('@assistant/persistence').OwnerEditorMemoryRemovalImpact | null = null;
    if (snapshot.eligible && context && canReviewRemovalImpact) {
      try {
        const removal = await readFirestoreOwnerMemoryRemovalSnapshot(
          store,
          config.FIRESTORE_AGENT_ID,
          memoryId,
          tx,
        );
        if (
          removal &&
          removal.snapshot.revision === snapshot.revision &&
          removal.snapshot.contentHash === snapshot.contentHash
        )
          impact = removal.impact;
      } catch {
        // Impact-read failures disable only note removal; correction remains available.
      }
    }
    return finish(snapshot, context, impact);
  });
}

/** Owner/session partition for receipt lookup when the saved row is already absent. */
export async function loadOwnerMemoryEditorRecoverySession(formSessionScope: string | undefined) {
  if (!formSessionScope) return null;
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (validateAgentPersistenceConfig(config).length || !config.FIRESTORE_AGENT_ID) return null;
    return { ownerId: config.FIRESTORE_AGENT_ID, formSessionScope };
  }
  return withPostgresMemoryBrowseRead(async (tx) => ({
    ownerId: await assertPostgresInstallationOwner(tx),
    formSessionScope,
  }));
}

/** One exact owner-scoped saved-note read with no editor context or grant issuance. */
export async function loadOwnerMemorySnapshot(ownerId: string, memoryId: string) {
  const [{ readPostgresOwnerMemoryEditorSnapshot }, { readFirestoreOwnerMemoryEditorSnapshot }] =
    await Promise.all([import('@assistant/db'), import('@assistant/firestore')]);
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return withPostgresMemoryBrowseRead(async (tx) => {
      const currentOwnerId = await assertPostgresInstallationOwner(tx);
      if (currentOwnerId !== ownerId) throw new Error('Installation owner changed');
      return readPostgresOwnerMemoryEditorSnapshot(tx, ownerId, memoryId);
    });

  if (validateAgentPersistenceConfig(config).length || config.FIRESTORE_AGENT_ID !== ownerId)
    throw new Error('Memory persistence is unavailable');
  const store = getFirestoreInstallationStore();
  return store.db.runTransaction((tx) =>
    readFirestoreOwnerMemoryEditorSnapshot(store, ownerId, memoryId, tx),
  );
}

/** Installation epoch for an authenticated Contacts family write. */
export async function loadContactRelationshipContext(ownerId: string) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (validateAgentPersistenceConfig(config).length || config.FIRESTORE_AGENT_ID !== ownerId)
      return null;
    const { readFirestoreOwnerEditorIssuanceContext } = await import('@assistant/firestore');
    return readFirestoreOwnerEditorIssuanceContext(getFirestoreInstallationStore(), ownerId);
  }
  const { readPostgresOwnerEditorIssuanceContext } = await import('@assistant/db');
  return withPostgresMemoryBrowseRead(async (tx) => {
    if ((await assertPostgresInstallationOwner(tx)) !== ownerId) return null;
    return readPostgresOwnerEditorIssuanceContext(tx, ownerId);
  });
}

/** Snapshot and current editor epoch/privacy context from one driver transaction/lease. */
export async function loadOwnerMemoryCorrectionAuthorizationState(
  ownerId: string,
  memoryId: string,
) {
  const [
    { readPostgresOwnerEditorIssuanceContext, readPostgresOwnerMemoryEditorSnapshot },
    { readFirestoreOwnerEditorIssuanceContext, readFirestoreOwnerMemoryEditorSnapshot },
  ] = await Promise.all([import('@assistant/db'), import('@assistant/firestore')]);
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return withPostgresMemoryBrowseRead(async (tx) => {
      const currentOwnerId = await assertPostgresInstallationOwner(tx);
      if (currentOwnerId !== ownerId) throw new Error('Memory correction owner changed');
      const snapshot = await readPostgresOwnerMemoryEditorSnapshot(tx, ownerId, memoryId);
      if (!snapshot) return null;
      const context = await readPostgresOwnerEditorIssuanceContext(tx, ownerId);
      return { snapshot, context };
    });

  if (validateAgentPersistenceConfig(config).length || config.FIRESTORE_AGENT_ID !== ownerId)
    throw new Error('Memory correction persistence is unavailable');
  const store = getFirestoreInstallationStore();
  return store.db.runTransaction(async (tx) => {
    const snapshot = await readFirestoreOwnerMemoryEditorSnapshot(store, ownerId, memoryId, tx);
    if (!snapshot) return null;
    const context = await readFirestoreOwnerEditorIssuanceContext(store, ownerId, tx);
    return { snapshot, context };
  });
}

export async function householdMailRuntime() {
  const config = loadConfig();
  const epoch = config.GOOGLE_HOUSEHOLD_MAIL_EPOCH;
  const clientId = config.GOOGLE_HOUSEHOLD_MAIL_OAUTH_CLIENT_ID;
  const clientSecret = config.GOOGLE_HOUSEHOLD_MAIL_OAUTH_CLIENT_SECRET;
  if (
    !config.GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    !epoch ||
    !clientId ||
    !clientSecret ||
    [config.GOOGLE_OAUTH_CLIENT_ID, config.AUTH_GOOGLE_ID].includes(clientId) ||
    !/^[a-f0-9]{64}$/i.test(config.MCP_ENC_KEY)
  )
    return null;
  const callback = URL.parse(config.GOOGLE_HOUSEHOLD_MAIL_OAUTH_CALLBACK_URL);
  if (
    callback?.protocol !== 'https:' ||
    callback.username ||
    callback.password ||
    callback.pathname !== '/api/household-mail-sharing' ||
    callback.search ||
    callback.hash ||
    callback.origin !== URL.parse(config.AUTH_URL)?.origin
  )
    return null;
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  if (firestore && validateAgentPersistenceConfig(config).length) return null;
  const store = firestore ? getFirestoreInstallationStore() : null;
  const ownerId = store
    ? config.FIRESTORE_AGENT_ID
    : await assertPostgresInstallationOwner(getDb());
  if (store) await assertFirestoreInstallationOwner(store, ownerId);
  return createHouseholdMailConsentService({
    ownerId,
    ownerEmail: config.OWNER_EMAIL,
    assistantEmail: config.ASSISTANT_EMAIL,
    installation: JSON.stringify([
      config.ASSISTANT_WORKSPACE_ID,
      config.PERSISTENCE_DRIVER,
      ...(store ? [config.GCP_PROJECT, config.FIRESTORE_DATABASE_ID] : []),
    ]),
    epoch,
    secret: config.MCP_ENC_KEY,
    oauth: { clientId, clientSecret, callbackUrl: callback.href },
    repository: store
      ? createFirestoreHouseholdMailConsentRepository(store)
      : createPostgresHouseholdMailConsentRepository(getDb()),
  });
}

export async function householdCalendarConsentRuntime(expectedOwnerId?: string) {
  const config = loadConfig();
  // Other consumers need their own consent integration before deployment.
  const epoch = config.GOOGLE_HOUSEHOLD_CONSENT_EPOCH;
  if (
    !householdCalendarProtectionEnabled(config) ||
    !epoch ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED
  )
    return null;
  const oauth = googleCalendarOAuthConfig(config);
  if (!oauth) return null;
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  if (firestore && (validateAgentPersistenceConfig(config).length || !config.FIRESTORE_AGENT_ID))
    return null;
  const ownerId = firestore
    ? config.FIRESTORE_AGENT_ID
    : await assertPostgresInstallationOwner(getDb());
  if (expectedOwnerId && ownerId !== expectedOwnerId) throw new Error('Calendar owner changed');
  const store = firestore ? getFirestoreInstallationStore() : null;
  if (store) await assertFirestoreInstallationOwner(store, ownerId);
  const repository = store
    ? createFirestoreHouseholdCalendarConsentRepository(store, epoch)
    : createPostgresHouseholdCalendarConsentRepository(getDb(), epoch);
  const ownerCalendar = googleCalendarConnectionRuntime().repository;
  return createHouseholdCalendarConsentService({
    ownerId,
    authority: householdCalendarAuthority(config),
    ownerEmail: config.OWNER_EMAIL,
    assistantEmail: config.ASSISTANT_EMAIL,
    ownerCalendarIdentity: async () =>
      (await ownerCalendar.get(ownerId))?.connection?.account ?? null,
    ownerCalendar,
    readOwnerWorkBusy: (expected, window, assertSharing) =>
      getGoogleHouseholdCalendarService().workBusy(ownerId, expected, window, assertSharing),
    oauth,
    repository,
    sealKey: config.MCP_ENC_KEY,
  });
}

function googleCalendarConnectionRuntime() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore' && validateAgentPersistenceConfig(config).length)
    throw new Error('Calendar connection unavailable');
  const repository =
    config.PERSISTENCE_DRIVER === 'firestore'
      ? createFirestoreGoogleCalendarConnectionRepository(
          getFirestoreInstallationStore(),
          calendarChangeDigestEnabled(config),
        )
      : createPostgresGoogleCalendarConnectionRepository(
          getDb(),
          calendarChangeDigestEnabled(config),
        );
  return { repository, oauth: googleCalendarOAuthConfig(config) };
}

/** Current, owner-scoped Calendar changes for the ordinary Notifications view. */
export async function getCalendarChangeDigest() {
  if (!calendarChangeDigestEnabled(loadConfig())) return [];
  try {
    const { id } = await getAgentIdentity();
    const { repository } = googleCalendarConnectionRuntime();
    const result = await repository.readCalendarDigest?.(id);
    const now = Date.now();
    return (result?.state.changes ?? []).filter((change) =>
      calendarDigestChangeInHorizon(change, now),
    );
  } catch {
    // A withdrawn or unavailable source must not block the Notifications view.
    return [];
  }
}

/** Optional personal Calendar onboarding, using the installation's existing store. */
export function getGoogleCalendarConnectionService() {
  const { repository, oauth } = googleCalendarConnectionRuntime();
  return createGoogleCalendarConnectionService({
    repository,
    config: oauth,
    writeContractReady: googleCalendarWriteContractReady(),
  });
}

export function getGoogleHouseholdCalendarService() {
  const { repository, oauth } = googleCalendarConnectionRuntime();
  const config = loadConfig();
  const ownSourcesOnly = householdCalendarProtectionEnabled(config);
  if (!oauth) throw new Error('Personal Calendar unavailable');
  return createGoogleHouseholdCalendarService(
    repository,
    (ownerId, connectionId, assertCurrent) => {
      const client = new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        tokenProvider: {
          // This client exposes no provider cursor.
          cursorSecret: '',
          authorizeRequest: assertCurrent,
          accessToken: (forceRefresh, rejectedAccessToken) =>
            getGoogleCalendarAccessToken({
              config: oauth,
              repository,
              ownerId,
              expectedConnectionId: connectionId,
              forceRefresh,
              rejectedAccessToken,
            }),
          requestFailed: (failure) =>
            reportGoogleCalendarReadFailure({
              repository,
              ownerId,
              connectionId,
              ...failure,
              // The free/busy endpoint uses POST for a read.
              method: undefined,
            }),
        },
      });
      const verifySources = async (sources: { id: string }[]) => {
        if (!ownSourcesOnly) return;
        await assertCurrent();
        const connection = (await repository.get(ownerId))?.connection;
        if (!connection || connection.id !== connectionId)
          throw new Error('Calendar connection changed.');
        const owned = await Promise.all(
          sources.map(({ id }) =>
            isVerifiedOwnedGoogleCalendar(client, connection.account.email, id),
          ),
        );
        if (owned.some((entry) => !entry))
          throw new Error('Calendar source authority is unavailable.');
        await assertCurrent();
      };
      return {
        roster: () => fetchHouseholdCalendarRoster(client),
        readOnCall: (calendarId, accountEmail, window, now) =>
          readGoogleOnCallRota(client, { calendarId, accountEmail, ...window, now, assertCurrent }),
        details: async (source, window, includeAttendees, preserveCivilDates) => {
          await verifySources([source]);
          const preview = await fetchHouseholdCalendarDetails(
            client,
            source,
            window,
            includeAttendees,
            preserveCivilDates,
          );
          await verifySources([source]);
          return preview;
        },
        busy: async (sources, window) => {
          await verifySources(sources);
          const preview = await fetchHouseholdCalendarBusy(client, sources, window);
          await verifySources(sources);
          return preview;
        },
      };
    },
    googleHouseholdExtendedPurposesReady(config),
    listOwnerHouseholdContacts,
    ownSourcesOnly,
    googleOnCallRotaReady(config),
  );
}

/** Today reads the current owner's existing local records and explicit Calendar selections. */
export async function getTodayPorts(ownerId: string) {
  const owner = await getPhoneCalendarPorts();
  if (owner.agentId !== ownerId) throw new Error('Today owner is unavailable');
  const config = loadConfig();
  const store = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const occasions = store
    ? new FirestoreOccasionToolRepository(store, ownerId)
    : createPostgresOccasionToolReadRepository(getDb());
  const commitments = store
    ? new FirestoreOwnerContextRepository(store)
    : createPostgresOwnerContextRepository(getDb());
  return {
    timeZone: owner.timeZone,
    occasions,
    commitments,
    sharing: owner.cache.phoneCalendarSharing,
    googleCalendar: (window: ReturnType<typeof todayWindow>) => {
      if (!googleCalendarOAuthConfig(config))
        return Promise.resolve({ state: 'not_configured', rows: [] } as const);
      return getGoogleHouseholdCalendarService().selectedDay(
        ownerId,
        { timeMin: window.timeMin, timeMax: window.timeMax },
        googleHouseholdExtendedPurposesReady(config),
        config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED,
      );
    },
  };
}

/** B2's current personal connection and Household settings are the read authority. */
/** Owner-initiated exact read using the existing personal Calendar connection. */
export async function getReconnectEncounterEvent(calendarId: string, eventId: string) {
  const config = loadConfig();
  if (!isModuleEnabled(config, 'google') && !isModuleEnabled(config, 'calendar')) return null;
  const { repository, oauth } = googleCalendarConnectionRuntime();
  if (!oauth) return null;
  const ownerId =
    config.PERSISTENCE_DRIVER === 'firestore'
      ? config.FIRESTORE_AGENT_ID
      : await assertPostgresInstallationOwner(getDb());
  const checked = await readSelectedGoogleEncounter(
    repository,
    (connectionId, assertCurrent) =>
      new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        tokenProvider: {
          cursorSecret: '',
          authorizeRequest: assertCurrent,
          accessToken: (forceRefresh, rejectedAccessToken) =>
            getGoogleCalendarAccessToken({
              config: oauth,
              repository,
              ownerId,
              expectedConnectionId: connectionId,
              forceRefresh,
              rejectedAccessToken,
            }),
        },
      }),
    { ownerId, calendarId, eventId },
  );
  return checked.status === 'event_read' ? checked.event : null;
}

export async function getFamilyOccasionCalendarClaims(ownerId: string) {
  const { repository, oauth } = googleCalendarConnectionRuntime();
  if (!oauth) return { events: [], status: 'unavailable' } as const;
  return readFamilyOccasionCalendar(
    repository,
    (connectionId, assertCurrent) =>
      new GoogleClient({
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        tokenProvider: {
          cursorSecret: '',
          authorizeRequest: assertCurrent,
          accessToken: async (forceRefresh, rejectedAccessToken) => {
            await assertCurrent();
            return getGoogleCalendarAccessToken({
              config: oauth,
              repository,
              ownerId,
              expectedConnectionId: connectionId,
              forceRefresh,
              rejectedAccessToken,
            });
          },
        },
      }),
    ownerId,
  );
}

async function listOwnerHouseholdContacts(ownerId: string) {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (config.FIRESTORE_AGENT_ID !== ownerId) return [];
    const people = await new FirestoreProfilePeopleReadRepository(
      getFirestoreInstallationStore(),
      ownerId,
    ).listContacts();
    return people.filter((person) => !('agentId' in person) || person.agentId === ownerId);
  }
  const db = getDb();
  if ((await assertPostgresInstallationOwner(db)) !== ownerId) return [];
  return createPostgresProfilePeopleReadRepository(db, ownerId).listContacts();
}

export function getSchoolRhythmService() {
  const config = loadConfig();
  if (!config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED) throw new Error('School planning unavailable');
  const store = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const places = store
    ? createFirestoreSavedPlacesRepository(store)
    : createPostgresSavedPlacesRepository(getDb());
  return createSchoolRhythmService({
    repository: store
      ? createFirestoreSchoolRhythmRepository(store)
      : createPostgresSchoolRhythmRepository(getDb()),
    connections: googleCalendarConnectionRuntime().repository,
    contacts: listOwnerHouseholdContacts,
    schoolSources: (ownerId) => getGoogleHouseholdCalendarService().schoolSources(ownerId),
    schoolPlaces: async (ownerId) =>
      (await places.list(ownerId)).places
        .filter(({ details }) => details.category === 'school')
        .map(({ id, details }) => ({ id, name: details.label })),
  });
}

export function getWeeklyCarePlanService() {
  const school = getSchoolRhythmService();
  const config = loadConfig();
  const repository =
    config.PERSISTENCE_DRIVER === 'firestore'
      ? createFirestoreWeeklyCarePlanRepository(getFirestoreInstallationStore())
      : createPostgresWeeklyCarePlanRepository(getDb());
  return createWeeklyCarePlanService({
    repository,
    primaryDutyPolicyEnabled: googleOnCallRotaReady(config),
    readSchool: async (...args) => (await school.readDay(...args)).care,
    caregiverCoverage: async (ownerId) => {
      const service = await householdCalendarConsentRuntime(ownerId);
      return (await service?.confirmedCareSource())?.fence ?? null;
    },
  });
}

/** Read one configured-owner MCP reference. Credentials are never returned to diagnostics. */
export async function readOwnerMcpAuthorizationConnection(
  ownerId: string,
  id: string,
): Promise<{ id: string; ownerId: string; endpoint: string; enabled: boolean } | null> {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (validateAgentPersistenceConfig(config).length)
      throw new Error('MCP diagnostics unavailable');
    if (ownerId !== config.FIRESTORE_AGENT_ID) return null;
    const repo = new FirestoreMcpConnectionReadRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
    );
    const row = await repo.getForTools(ownerId, id);
    return row ? { id: row.id, ownerId, endpoint: row.endpoint, enabled: row.enabled } : null;
  }
  const db = getDb();
  if ((await assertPostgresInstallationOwner(db)) !== ownerId) return null;
  const [row] = await db
    .select({
      id: mcpConnections.id,
      ownerId: mcpConnections.agentId,
      endpoint: mcpConnections.endpoint,
      enabled: mcpConnections.enabled,
    })
    .from(mcpConnections)
    .where(and(eq(mcpConnections.id, id), eq(mcpConnections.agentId, ownerId)))
    .limit(1);
  return row ?? null;
}

/** The facade's declared wire type checks compatibility with the browser-safe DTO. */
export async function inspectMcpAuthorizationEndpoint(
  endpoint: string,
  options: { signal?: AbortSignal },
): Promise<McpAuthorizationDiagnostic> {
  return inspectMcpAuthorization(endpoint, options);
}
export function unavailableMcpAuthorizationDiagnostic(
  reason: 'connection_disabled',
): McpAuthorizationDiagnostic {
  return unavailableMcpAuthorization(reason);
}

/** Owner-facing MCP inventory for either store; no credential ciphertext is exposed. */
export async function listOwnerMcpConnections() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (validateAgentPersistenceConfig(config).length) throw new Error('MCP inventory unavailable');
    return new FirestoreMcpConnectionReadRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
    ).list(config.FIRESTORE_AGENT_ID);
  }
  const db = getDb();
  await assertPostgresInstallationOwner(db);
  return listMcpConnections(db);
}

function configuredMcpOAuth(config: ReturnType<typeof loadConfig>) {
  if (
    !mcpOAuthReleaseReady(config, 'web') ||
    !/^[a-f0-9]{64}$/i.test(config.MCP_ENC_KEY) ||
    (config.PERSISTENCE_DRIVER === 'firestore' && validateAgentPersistenceConfig(config).length)
  ) {
    return null;
  }
  const metadata = mcpOAuthClientMetadata(config.AUTH_URL);
  if (!metadata) return null;
  try {
    return { metadata, registrations: parseMcpOAuthRegistrations(config.MCP_OAUTH_REGISTRATIONS) };
  } catch {
    return null;
  }
}

export function isMcpOAuthConfigured(): boolean {
  return configuredMcpOAuth(loadConfig()) !== null;
}

type McpOAuthOptions = Parameters<typeof createMcpOAuthService>[0];

function composeMcpOAuthManagement(options: McpOAuthOptions): McpOAuthManagementService {
  const service = createMcpOAuthService(options);
  return {
    ...service,
    async verifyProvider(ownerId, connectionId) {
      const status = await service.status(ownerId, connectionId);
      if (!status?.signInAvailable) return status;
      const connection = await options.readConnection(ownerId, connectionId);
      const redirectUri = options.metadata.redirect_uris[0];
      if (!connection?.enabled || !redirectUri) return { ...status, providerAvailable: false };
      let providerAvailable: boolean;
      try {
        const servers = await discoverMcpOAuthServers(connection.endpoint);
        providerAvailable = servers.some(
          (server) =>
            !!resolveMcpOAuthClient(server, {
              hostedClientId: options.metadata.client_id,
              redirectUri,
              registrations: options.registrations,
            }),
        );
      } catch (error) {
        if (!(error instanceof McpOAuthError) || error.reason !== 'unsupported_client') throw error;
        providerAvailable = false;
      }
      const latest = await options.readConnection(ownerId, connectionId);
      if (!latest?.enabled || latest.endpoint !== connection.endpoint) return null;
      const currentStatus = await service.status(ownerId, connectionId);
      return currentStatus ? { ...currentStatus, providerAvailable } : null;
    },
  };
}

export function getMcpOAuthManagementService(): McpOAuthManagementService | null {
  const config = loadConfig();
  const configured = configuredMcpOAuth(config);
  if (!configured) return null;
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    const ownerId = config.FIRESTORE_AGENT_ID;
    const connections = new FirestoreMcpConnectionReadRepository(store, ownerId);
    return composeMcpOAuthManagement({
      repo: createFirestoreMcpOAuthRepository(store, ownerId),
      ...configured,
      resolveOwner: async () => ownerId,
      readConnection: (requestedOwner, connectionId) =>
        connections.getForTools(requestedOwner, connectionId),
    });
  }
  const db = getDb();
  return composeMcpOAuthManagement({
    repo: createPostgresMcpOAuthRepository(db),
    ...configured,
    resolveOwner: () => assertPostgresInstallationOwner(db),
    readConnection: async (ownerId, connectionId) => {
      if ((await assertPostgresInstallationOwner(db)) !== ownerId) return null;
      const [connection] = await db
        .select({
          id: mcpConnections.id,
          name: mcpConnections.name,
          status: mcpConnections.status,
          enabled: mcpConnections.enabled,
          serverName: mcpConnections.serverName,
          tools: mcpConnections.tools,
          endpoint: mcpConnections.endpoint,
          bearerTokenEncrypted: mcpConnections.bearerTokenEncrypted,
        })
        .from(mcpConnections)
        .where(and(eq(mcpConnections.id, connectionId), eq(mcpConnections.agentId, ownerId)))
        .limit(1);
      return connection ?? null;
    },
  });
}

export async function getPostgresResearchAssignments() {
  const db = getDb();
  return createPostgresResearchAssignmentRepository(db, (await getAgent(db)).id);
}

/** The caller authenticates the owner before reading or changing trip permission. */
export async function leaveTripSettingsPorts() {
  const config = loadConfig();
  const { agentId, repository: places } = await savedPlacesSettingsPorts();
  const trips =
    config.PERSISTENCE_DRIVER === 'firestore'
      ? createFirestoreLeaveTripRepository(getFirestoreInstallationStore())
      : createPostgresLeaveTripRepository(getDb());
  const { repository } = googleCalendarConnectionRuntime();
  const calendar = leaveTripCalendar(config, { googleCalendarConnection: repository });
  const enabled = leaveTripsEnabled(config);
  const enqueue =
    enabled && config.QUEUE_DRIVER === 'cloudtasks'
      ? (revision: string, dueAt: string) => getTaskQueue().enqueueLeaveTrip(revision, dueAt)
      : undefined;
  return { agentId, places, trips, calendar, enabled, enqueue };
}

async function weeklyAuditSettingsPorts(family?: WeeklyAuditFamily) {
  const config = loadConfig();
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  if (firestore && validateAgentPersistenceConfig(config).length)
    throw new Error('Weekly audit owner is unavailable');
  const db = firestore ? null : getDb();
  const agentId = db ? await assertPostgresInstallationOwner(db) : config.FIRESTORE_AGENT_ID;
  const repository = db
    ? createPostgresWeeklySignalCollection(db, family)
    : createFirestoreWeeklySignalCollection(getFirestoreInstallationStore(), family);
  const accountKey =
    (isModuleEnabled(config, 'google') || isModuleEnabled(config, 'calendar')) &&
    config.GOOGLE_OAUTH_CLIENT_SECRET &&
    weeklyPulseAccountKey(
      config.ASSISTANT_EMAIL,
      config.GOOGLE_OAUTH_CLIENT_ID,
      config.BOT_GOOGLE_REFRESH_TOKEN,
    );
  const scheduleRepository = db
    ? createPostgresScheduleRepository(db)
    : new FirestoreScheduleRepository(getFirestoreInstallationStore());
  return {
    agentId,
    repository,
    config,
    accountKey,
    briefing: () => scheduleRepository.getByName(agentId, 'daily-briefing'),
    evening: () => scheduleRepository.getByName(agentId, TOMORROW_CHECK_SCHEDULE.name),
    pulse: () => scheduleRepository.getByName(agentId, 'pulse').then(supportedWeeklyAuditPulse),
  };
}

export async function weeklyAuditSettings() {
  const { agentId, repository, config, accountKey, pulse } = await weeklyAuditSettingsPorts();
  const [revision, authority] = await Promise.all([
    repository.revision(agentId),
    repository.current(agentId),
  ]);
  return {
    revision,
    enabled: Boolean(authority),
    calendarId: accountKey && (await pulse()) ? config.ASSISTANT_EMAIL : null,
  };
}

export async function changeWeeklyAuditSettings(input: {
  revision: string | null;
  calendarId: string | null;
}): Promise<boolean> {
  const { agentId, repository, config, accountKey, pulse } = await weeklyAuditSettingsPorts();
  if (input.calendarId === null)
    return repository.change(agentId, input.revision, null, new Date());
  if (
    !accountKey ||
    input.calendarId !== config.ASSISTANT_EMAIL ||
    input.revision !== (await repository.revision(agentId)) ||
    (await repository.current(agentId))
  )
    return false;
  const pulseBinding = await pulse();
  if (!pulseBinding) return false;
  const client = new GoogleClient({
    clientId: config.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
    refreshToken: config.BOT_GOOGLE_REFRESH_TOKEN,
  });
  const allowed = await weeklyAuditCalendarOptions(
    client,
    config.ASSISTANT_EMAIL,
    async () => input.revision === (await repository.revision(agentId)),
  );
  if (!allowed.some((option) => option.id === input.calendarId)) return false;
  const settings = await getWorkspaceSettings();
  const now = new Date();
  return repository.change(
    agentId,
    input.revision,
    {
      ...pulseBinding,
      revision: randomUUID(),
      accountId: accountKey,
      calendarId: input.calendarId,
      enrolledAt: now.toISOString(),
      timeZone: settings.agent.timezone,
    },
    now,
  );
}

export async function weeklyCommitmentAuditSettings() {
  const { agentId, repository, pulse } = await weeklyAuditSettingsPorts('commitment');
  const [revision, authority, pulseBinding] = await Promise.all([
    repository.revision(agentId),
    repository.current(agentId),
    pulse(),
  ]);
  return { revision, enabled: Boolean(authority), available: Boolean(pulseBinding) };
}

export async function changeWeeklyCommitmentAuditSettings(input: {
  revision: string | null;
  enabled: boolean;
}): Promise<boolean> {
  const { agentId, repository, config, pulse } = await weeklyAuditSettingsPorts('commitment');
  const now = new Date();
  if (config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED) return false;
  if (!input.enabled) return repository.change(agentId, input.revision, null, now);
  const pulseBinding = await pulse();
  if (!pulseBinding || (await repository.current(agentId))) return false;
  const settings = await getWorkspaceSettings();
  return repository.change(
    agentId,
    input.revision,
    {
      ...pulseBinding,
      family: 'commitment',
      revision: randomUUID(),
      accountId: WEEKLY_COMMITMENT_SOURCE,
      calendarId: WEEKLY_COMMITMENT_SOURCE,
      enrolledAt: now.toISOString(),
      timeZone: settings.agent.timezone,
    },
    now,
  );
}

export async function weeklyShipmentAuditSettings() {
  const { agentId, repository, briefing } = await weeklyAuditSettingsPorts('shipment');
  const [revision, grant, schedule] = await Promise.all([
    repository.revision(agentId),
    repository.current(agentId),
    briefing(),
  ]);
  return { revision, enabled: Boolean(grant), available: Boolean(schedule?.enabled) };
}

export async function changeWeeklyShipmentAuditSettings(input: {
  revision: string | null;
  enabled: boolean;
}) {
  const { agentId, repository, config, briefing } = await weeklyAuditSettingsPorts('shipment');
  const now = new Date();
  if (config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED) return false;
  if (!input.enabled) return repository.change(agentId, input.revision, null, now);
  const schedule = await briefing();
  if (
    !schedule?.enabled ||
    schedule.seedReviewRequired ||
    (schedule.taskTemplate as { job?: string } | null)?.job !== 'briefing.compose' ||
    (await repository.current(agentId))
  )
    return false;
  const settings = await getWorkspaceSettings();
  return repository.change(
    agentId,
    input.revision,
    {
      family: 'shipment',
      revision: randomUUID(),
      accountId: WEEKLY_SHIPMENT_SOURCE,
      calendarId: WEEKLY_SHIPMENT_SOURCE,
      briefingScheduleId: schedule.id,
      enrolledAt: now.toISOString(),
      timeZone: settings.agent.timezone,
    },
    now,
  );
}

export async function weeklySchoolAuditSettings() {
  if (loadConfig().PERSISTENCE_DRIVER !== 'firestore') return null;
  const { agentId, repository, briefing, evening } = await weeklyAuditSettingsPorts('school');
  const [revision, grant, morning, night] = await Promise.all([
    repository.revision(agentId),
    repository.current(agentId),
    briefing(),
    evening(),
  ]);
  return {
    revision,
    enabled: Boolean(grant),
    available: Boolean(
      morning?.enabled &&
        !morning.seedReviewRequired &&
        night?.enabled &&
        !night.seedReviewRequired &&
        isBuiltInTomorrowCheck(night.name, night.taskTemplate),
    ),
  };
}

export async function changeWeeklySchoolAuditSettings(input: {
  revision: string | null;
  enabled: boolean;
}) {
  const config = loadConfig();
  if (
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED
  )
    return false;
  const { agentId, repository, briefing, evening } = await weeklyAuditSettingsPorts('school');
  const now = new Date();
  if (!input.enabled) return repository.change(agentId, input.revision, null, now);
  const [morning, night, current, settings] = await Promise.all([
    briefing(),
    evening(),
    repository.current(agentId),
    getWorkspaceSettings(),
  ]);
  if (
    current ||
    !morning?.enabled ||
    morning.seedReviewRequired ||
    (morning.taskTemplate as { job?: string } | null)?.job !== 'briefing.compose' ||
    !night?.enabled ||
    night.seedReviewRequired ||
    !isBuiltInTomorrowCheck(night.name, night.taskTemplate)
  )
    return false;
  return repository.change(
    agentId,
    input.revision,
    {
      family: 'school',
      revision: randomUUID(),
      accountId: WEEKLY_OWNER_SCHOOL_SOURCE,
      calendarId: WEEKLY_OWNER_SCHOOL_SOURCE,
      briefingScheduleId: morning.id,
      eveningScheduleId: night.id,
      timeZone: settings.agent.timezone,
      enrolledAt: now.toISOString(),
    },
    now,
  );
}

export function weeklyAuditConfiguredAccountKey() {
  const config = loadConfig();
  return isModuleEnabled(config, 'google') || isModuleEnabled(config, 'calendar')
    ? weeklyPulseAccountKey(
        config.ASSISTANT_EMAIL,
        config.GOOGLE_OAUTH_CLIENT_ID,
        config.BOT_GOOGLE_REFRESH_TOKEN,
      )
    : null;
}

/** Shared composition for the authenticated Settings panel and the adult’s scoped invitation. */
export async function householdHandoffSettingsPorts() {
  const config = loadConfig();
  const { repository: googleCalendarConnection, oauth } = googleCalendarConnectionRuntime();
  if (!oauth) return null;
  const [{ createHouseholdHandoffSettings }, { householdHandoffCalendar }, pg, fs] =
    await Promise.all([
      import('@assistant/application/household-handoff'),
      import('@assistant/tools/modules/google'),
      import('@assistant/db'),
      import('@assistant/firestore'),
    ]);
  const store = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const agentId = store
    ? config.FIRESTORE_AGENT_ID
    : await assertPostgresInstallationOwner(getDb());
  const repository = store
    ? fs.createFirestoreHouseholdHandoffRepository(store)
    : pg.createPostgresHouseholdHandoffRepository(getDb());
  const readCalendar = householdHandoffCalendar(config, {
    googleCalendarConnection,
    listHouseholdCalendarContacts: (ownerId) => {
      if (ownerId !== agentId) return Promise.resolve([]);
      return store
        ? new fs.FirestoreProfilePeopleReadRepository(store, agentId).listContacts()
        : pg.createPostgresProfilePeopleReadRepository(getDb(), agentId).listContacts();
    },
  });
  return {
    agentId,
    repository,
    readCalendar,
    settings: createHouseholdHandoffSettings({
      repository,
      config: oauth,
      sealKey: config.MCP_ENC_KEY,
    }),
  };
}

export async function householdHandoffSettingsView() {
  const ports = await householdHandoffSettingsPorts();
  if (!ports) return null;
  const now = new Date();
  const calendar = await ports
    .readCalendar(ports.agentId, now, new Date(+now + 36 * 3600_000))
    .catch(() => null);
  const record = await ports.repository.read(ports.agentId);
  return {
    plan: record?.plan
      ? {
          revision: record.revision,
          sharing: !!record.plan.sharing,
          expired: Date.parse(record.plan.availabilityEnd) <= +now,
          invitation: ports.settings.link(ports.agentId, record.plan.id),
        }
      : null,
    appointments:
      calendar?.appointments.map((item) => ({
        id: JSON.stringify([item.calendarId, item.eventId]),
        title: item.title,
        start: item.start,
      })) ?? [],
    adults:
      calendar?.adults.flatMap(({ id, name, emails, phones }) => {
        const email = emails[0]?.toLowerCase();
        return emails.length === 1 && email
          ? phones
              .filter((phone) => /^\+[1-9]\d{7,14}$/.test(phone))
              .map((phone) => ({ id: JSON.stringify([id, phone]), name, phone }))
          : [];
      }) ?? [],
    calendars: calendar?.calendars ?? [],
    ready: !!calendar?.owner && !!calendar?.appointments.length,
  };
}

export async function saveHouseholdHandoffFromSettings(form: FormData) {
  const ports = await householdHandoffSettingsPorts();
  if (!ports) throw new Error('Connect your personal Google Calendar first.');
  const previous = await ports.repository.read(ports.agentId);
  if (form.get('remove') === 'yes') {
    if (!previous?.plan || form.get('revision') !== previous.revision)
      throw new Error('The driving plan changed. Reopen Settings.');
    await ports.settings.remove(ports.agentId, previous.revision);
    return;
  }
  if (previous?.plan) throw new Error('Remove the current plan before choosing another.');
  const now = new Date();
  const calendar = await ports.readCalendar(ports.agentId, now, new Date(+now + 36 * 3600_000));
  if (!calendar?.owner || !calendar.account.connectionId)
    throw new Error('Confirm household roles in People and Calendar first.');
  const kept = calendar.appointments.filter(
    ({ calendarId, eventId }) => JSON.stringify([calendarId, eventId]) === form.get('keeps'),
  );
  const handed = calendar.appointments.filter(
    ({ calendarId, eventId }) =>
      JSON.stringify([calendarId, eventId]) === form.get('currentlyCovers'),
  );
  const adult = calendar.adults.find(({ id, phones }) =>
    phones.some((phone) => JSON.stringify([id, phone]) === form.get('recipient')),
  );
  const recipientEmail = adult?.emails[0]?.toLowerCase();
  const recipientPhone = adult?.phones.find(
    (phone) => JSON.stringify([adult.id, phone]) === form.get('recipient'),
  );
  if (
    kept.length !== 1 ||
    handed.length !== 1 ||
    !kept[0] ||
    !handed[0] ||
    !adult ||
    adult.emails.length !== 1 ||
    !recipientEmail ||
    !recipientPhone ||
    calendar.calendars.length === 0 ||
    calendar.adults.some(
      (other) =>
        other.id !== adult.id &&
        other.emails.some((email) => email.toLowerCase() === recipientEmail),
    ) ||
    calendar.account.email.toLowerCase() === recipientEmail ||
    calendar.calendars.some((id) => id.toLowerCase() === recipientEmail) ||
    form.get('confirmOwner') !== 'yes' ||
    Date.parse(kept[0].start) >= Date.parse(handed[0].end) ||
    Date.parse(handed[0].start) >= Date.parse(kept[0].end)
  )
    throw new Error(
      'Choose overlapping appointments, your availability calendar, and one confirmed adult.',
    );
  const { title: _keptTitle, subjectLabel: _keptLabel, ...keeps } = kept[0];
  const { title: _handedTitle, subjectLabel: _handedLabel, ...currentlyCovers } = handed[0];
  await ports.settings.save(ports.agentId, previous?.revision ?? null, {
    connectionId: calendar.account.connectionId,
    ownerContactId: calendar.owner.id,
    recipientId: adult.id,
    recipientEmail,
    recipientPhone,
    ownerCalendarIds: calendar.calendars,
    ownerOrigin: form.get('ownerOrigin'),
    keeps,
    currentlyCovers,
    availabilityStart: new Date(
      Math.min(Date.parse(keeps.start), Date.parse(currentlyCovers.start)) - 20 * 60_000,
    ).toISOString(),
    availabilityEnd: new Date(
      Math.max(Date.parse(keeps.end), Date.parse(currentlyCovers.end)) + 30 * 60_000,
    ).toISOString(),
  });
}
