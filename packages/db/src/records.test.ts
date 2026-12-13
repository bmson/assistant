import type { Records } from '@assistant/persistence';
import { expectTypeOf, it } from 'vitest';
import type * as schema from './schema.js';

it('keeps portable record types compatible with all PostgreSQL tables', () => {
  type SchemaTables = {
    [Key in keyof typeof schema]: (typeof schema)[Key] extends { $inferSelect: unknown }
      ? Key
      : never;
  }[keyof typeof schema];
  expectTypeOf<keyof Records>().toEqualTypeOf<SchemaTables>();
  expectTypeOf<Records['derivedHealth']>().toEqualTypeOf<
    typeof schema.derivedHealth.$inferSelect
  >();
  expectTypeOf<Records['newsFeedback']>().toEqualTypeOf<typeof schema.newsFeedback.$inferSelect>();
  expectTypeOf<Records['newsProfiles']>().toEqualTypeOf<typeof schema.newsProfiles.$inferSelect>();
  expectTypeOf<Records['householdCalendarConsents']>().toEqualTypeOf<
    typeof schema.householdCalendarConsents.$inferSelect
  >();
  expectTypeOf<Records['signals']>().toEqualTypeOf<typeof schema.signals.$inferSelect>();
  expectTypeOf<Records['estimatedCostRequests']>().toEqualTypeOf<
    typeof schema.estimatedCostRequests.$inferSelect
  >();
  expectTypeOf<Records['estimatedCostBaselines']>().toEqualTypeOf<
    typeof schema.estimatedCostBaselines.$inferSelect
  >();
  expectTypeOf<Records['estimatedCostQuoteRequests']>().toEqualTypeOf<
    typeof schema.estimatedCostQuoteRequests.$inferSelect
  >();
  expectTypeOf<Records['estimatedCostDecisions']>().toEqualTypeOf<
    typeof schema.estimatedCostDecisions.$inferSelect
  >();
  expectTypeOf<Records['estimatedCostGrants']>().toEqualTypeOf<
    typeof schema.estimatedCostGrants.$inferSelect
  >();

  expectTypeOf<Records['calendarAccounts']>().toEqualTypeOf<
    typeof schema.calendarAccounts.$inferSelect
  >();
  expectTypeOf<Records['maintenanceCursors']>().toEqualTypeOf<
    typeof schema.maintenanceCursors.$inferSelect
  >();
  expectTypeOf<Records['situationPacks']>().toEqualTypeOf<
    typeof schema.situationPacks.$inferSelect
  >();
  expectTypeOf<Records['situationPreviews']>().toEqualTypeOf<
    typeof schema.situationPreviews.$inferSelect
  >();
  expectTypeOf<Records['agents']>().toEqualTypeOf<typeof schema.agents.$inferSelect>();
  // Existing Firestore documents omit this field; PostgreSQL materializes NULL.
  expectTypeOf<Omit<Records['mcpConnections'], 'oauthState'>>().toEqualTypeOf<
    Omit<typeof schema.mcpConnections.$inferSelect, 'oauthState'>
  >();
  expectTypeOf<Records['goals']>().toEqualTypeOf<typeof schema.goals.$inferSelect>();
  expectTypeOf<Records['conversations']>().toEqualTypeOf<
    typeof schema.conversations.$inferSelect
  >();
  expectTypeOf<Records['channelBindings']>().toEqualTypeOf<
    typeof schema.channelBindings.$inferSelect
  >();
  expectTypeOf<Records['messages']>().toEqualTypeOf<typeof schema.messages.$inferSelect>();
  // Firestore records the exact email publication without adding a PostgreSQL column.
  expectTypeOf<Omit<Records['generatedCards'], 'emailPublication'>>().toEqualTypeOf<
    typeof schema.generatedCards.$inferSelect
  >();
  expectTypeOf<Records['generatedCardRevisions']>().toEqualTypeOf<
    typeof schema.generatedCardRevisions.$inferSelect
  >();
  // PostgreSQL always returns the nullable receipt column. Legacy Firestore rows may omit it.
  expectTypeOf<Required<Records['commitments']>>().toEqualTypeOf<
    typeof schema.commitments.$inferSelect
  >();
  expectTypeOf<Records['commitmentSnoozeReceipts']>().toEqualTypeOf<
    typeof schema.commitmentSnoozeReceipts.$inferSelect
  >();
  expectTypeOf<Records['conversationSegments']>().toEqualTypeOf<
    typeof schema.conversationSegments.$inferSelect
  >();
  expectTypeOf<Records['tasks']>().toEqualTypeOf<typeof schema.tasks.$inferSelect>();
  expectTypeOf<Records['toolCalls']>().toEqualTypeOf<typeof schema.toolCalls.$inferSelect>();
  expectTypeOf<Records['approvals']>().toEqualTypeOf<typeof schema.approvals.$inferSelect>();
  expectTypeOf<Records['applicationConfirmations']>().toEqualTypeOf<
    typeof schema.applicationConfirmations.$inferSelect
  >();
  expectTypeOf<Records['approvalPolicies']>().toEqualTypeOf<
    typeof schema.approvalPolicies.$inferSelect
  >();
  expectTypeOf<Records['ownerCallGrantOperations']>().toEqualTypeOf<
    typeof schema.ownerCallGrantOperations.$inferSelect
  >();
  expectTypeOf<Records['ownerCallGrantOperationSlots']>().toEqualTypeOf<
    typeof schema.ownerCallGrantOperationSlots.$inferSelect
  >();
  expectTypeOf<Records['ownerCallGrantUsage']>().toEqualTypeOf<
    typeof schema.ownerCallGrantUsage.$inferSelect
  >();
  expectTypeOf<Records['anomalies']>().toEqualTypeOf<typeof schema.anomalies.$inferSelect>();
  expectTypeOf<Records['assistantHealthAlerts']>().toEqualTypeOf<
    typeof schema.assistantHealthAlerts.$inferSelect
  >();
  expectTypeOf<Records['skills']>().toEqualTypeOf<typeof schema.skills.$inferSelect>();
  expectTypeOf<Records['skillLibraryRevisions']>().toEqualTypeOf<
    typeof schema.skillLibraryRevisions.$inferSelect
  >();
  expectTypeOf<Records['improvementProposals']>().toEqualTypeOf<
    typeof schema.improvementProposals.$inferSelect
  >();
  // Historical portable rows may omit the additive marker; native SQL rows
  // always expose its nullable column after schema 131.
  // Firestore keeps the source rejection fence as additive portable metadata;
  // it is not a PostgreSQL column. All actual SQL fields still match exactly.
  expectTypeOf<
    Omit<
      Records['memories'],
      'ownerCorrection' | 'memoryWriteWitness' | 'ownerFamilyRejectedContentHash'
    >
  >().toEqualTypeOf<
    Omit<typeof schema.memories.$inferSelect, 'ownerCorrection' | 'memoryWriteWitness'>
  >();
  expectTypeOf<NonNullable<Records['memories']['ownerCorrection']> | null>().toEqualTypeOf<
    typeof schema.memories.$inferSelect.ownerCorrection
  >();
  // Portable legacy rows may omit the additive witness; SQL materializes null.
  expectTypeOf<Records['memories']['memoryWriteWitness']>().toEqualTypeOf<
    typeof schema.memories.$inferSelect.memoryWriteWitness | undefined
  >();
  expectTypeOf<NonNullable<Records['memories']['memoryWriteWitness']> | null>().toEqualTypeOf<
    typeof schema.memories.$inferSelect.memoryWriteWitness
  >();
  expectTypeOf<Records['memoryEmbeddingRefreshes']>().toEqualTypeOf<
    typeof schema.memoryEmbeddingRefreshes.$inferSelect
  >();
  expectTypeOf<Records['memoryTombstones']>().toEqualTypeOf<
    typeof schema.memoryTombstones.$inferSelect
  >();
  expectTypeOf<Records['ownerCard']>().toEqualTypeOf<typeof schema.ownerCard.$inferSelect>();
  type PortableContact = Records['contacts'];
  type SqlContact = typeof schema.contacts.$inferSelect;
  expectTypeOf<
    Omit<
      PortableContact,
      | 'identityAuthority'
      | 'relationshipCadence'
      | 'relationshipEncounter'
      | 'relationshipTextReceipt'
      | 'phoneImportReceipts'
    >
  >().toEqualTypeOf<
    Omit<
      SqlContact,
      | 'identityAuthority'
      | 'relationshipCadence'
      | 'relationshipEncounter'
      | 'relationshipTextReceipt'
      | 'phoneImportReceipts'
    >
  >();
  // Legacy Firestore/import rows may omit protected unknown authority; SQL materializes null.
  expectTypeOf<PortableContact['identityAuthority']>().toEqualTypeOf<
    SqlContact['identityAuthority'] | undefined
  >();
  expectTypeOf<NonNullable<PortableContact['identityAuthority']>>().toEqualTypeOf<
    NonNullable<SqlContact['identityAuthority']>
  >();
  expectTypeOf<Required<Pick<PortableContact, 'identityAuthority'>>>().toEqualTypeOf<
    Pick<SqlContact, 'identityAuthority'>
  >();
  expectTypeOf<PortableContact['relationshipCadence']>().toEqualTypeOf<
    SqlContact['relationshipCadence'] | undefined
  >();
  expectTypeOf<PortableContact['relationshipEncounter']>().toEqualTypeOf<
    SqlContact['relationshipEncounter'] | undefined
  >();
  expectTypeOf<PortableContact['relationshipTextReceipt']>().toEqualTypeOf<
    SqlContact['relationshipTextReceipt'] | undefined
  >();
  expectTypeOf<SqlContact>().toExtend<PortableContact>();
  expectTypeOf<Records['knowledgeGraphEntities']>().toEqualTypeOf<
    typeof schema.knowledgeGraphEntities.$inferSelect
  >();
  expectTypeOf<Records['knowledgeGraphEntityAliases']>().toEqualTypeOf<
    typeof schema.knowledgeGraphEntityAliases.$inferSelect
  >();
  expectTypeOf<Records['knowledgeGraphSources']>().toEqualTypeOf<
    typeof schema.knowledgeGraphSources.$inferSelect
  >();
  expectTypeOf<Records['knowledgeGraphRelations']>().toEqualTypeOf<
    typeof schema.knowledgeGraphRelations.$inferSelect
  >();
  expectTypeOf<Records['knowledgeGraphAssertions']>().toEqualTypeOf<
    typeof schema.knowledgeGraphAssertions.$inferSelect
  >();
  expectTypeOf<Records['knowledgeGraphAssertionEvidence']>().toEqualTypeOf<
    typeof schema.knowledgeGraphAssertionEvidence.$inferSelect
  >();
  expectTypeOf<Required<Records['occasions']>>().toEqualTypeOf<
    typeof schema.occasions.$inferSelect
  >();
  expectTypeOf<Records['importSources']>().toEqualTypeOf<
    typeof schema.importSources.$inferSelect
  >();
  expectTypeOf<Records['memoryImportLineage']>().toEqualTypeOf<
    typeof schema.memoryImportLineage.$inferSelect
  >();
  expectTypeOf<Records['occasionImportLineage']>().toEqualTypeOf<
    typeof schema.occasionImportLineage.$inferSelect
  >();
  expectTypeOf<Records['models']>().toEqualTypeOf<typeof schema.models.$inferSelect>();
  expectTypeOf<Records['callSessions']>().toEqualTypeOf<typeof schema.callSessions.$inferSelect>();
  expectTypeOf<Records['modelConnections']>().toEqualTypeOf<
    typeof schema.modelConnections.$inferSelect
  >();
  expectTypeOf<Records['modelRoles']>().toEqualTypeOf<typeof schema.modelRoles.$inferSelect>();
  expectTypeOf<Records['modelRoleRevisions']>().toEqualTypeOf<
    typeof schema.modelRoleRevisions.$inferSelect
  >();
  expectTypeOf<Records['modelCalls']>().toEqualTypeOf<typeof schema.modelCalls.$inferSelect>();
  expectTypeOf<Records['costEvents']>().toEqualTypeOf<typeof schema.costEvents.$inferSelect>();
  expectTypeOf<Records['costReservations']>().toEqualTypeOf<
    typeof schema.costReservations.$inferSelect
  >();
  expectTypeOf<Records['rateTable']>().toEqualTypeOf<typeof schema.rateTable.$inferSelect>();
  expectTypeOf<Records['budgets']>().toEqualTypeOf<typeof schema.budgets.$inferSelect>();
  expectTypeOf<Records['toolCache']>().toEqualTypeOf<typeof schema.toolCache.$inferSelect>();
  expectTypeOf<Records['phoneCalendarSharing']>().toEqualTypeOf<
    typeof schema.phoneCalendarSharing.$inferSelect
  >();
  expectTypeOf<Records['rateLimits']>().toEqualTypeOf<typeof schema.rateLimits.$inferSelect>();
  expectTypeOf<Records['writingSamples']>().toEqualTypeOf<
    typeof schema.writingSamples.$inferSelect
  >();
  expectTypeOf<Records['voiceProfile']>().toEqualTypeOf<typeof schema.voiceProfile.$inferSelect>();
  expectTypeOf<Records['gmailSyncState']>().toEqualTypeOf<
    typeof schema.gmailSyncState.$inferSelect
  >();
  expectTypeOf<Records['emailIngest']>().toEqualTypeOf<typeof schema.emailIngest.$inferSelect>();
  expectTypeOf<Records['suggestions']>().toEqualTypeOf<typeof schema.suggestions.$inferSelect>();
  expectTypeOf<Records['schedules']>().toEqualTypeOf<typeof schema.schedules.$inferSelect>();
  expectTypeOf<Records['watches']>().toEqualTypeOf<typeof schema.watches.$inferSelect>();
  expectTypeOf<Records['watchFires']>().toEqualTypeOf<typeof schema.watchFires.$inferSelect>();
  // Legacy Firestore settings omit the Pulse kind preference.
  expectTypeOf<Required<Records['notificationPrefs']>>().toEqualTypeOf<
    typeof schema.notificationPrefs.$inferSelect
  >();
  expectTypeOf<Records['weeklySignalEvidence']>().toEqualTypeOf<
    typeof schema.weeklySignalEvidence.$inferSelect
  >();
  // Legacy Firestore receipts omit the association, while PostgreSQL materializes NULL.
  expectTypeOf<Required<Records['proactivePings']>>().toEqualTypeOf<
    typeof schema.proactivePings.$inferSelect
  >();
  // Firestore records the saved notice beside the occurrence; the frozen PostgreSQL table has no column.
  expectTypeOf<Omit<Records['proactiveMoments'], 'messageId'>>().toEqualTypeOf<
    typeof schema.proactiveMoments.$inferSelect
  >();
  expectTypeOf<Records['calendarChangeDigests']>().toEqualTypeOf<
    typeof schema.calendarChangeDigests.$inferSelect
  >();
  expectTypeOf<Records['calendarEventSnapshots']>().toEqualTypeOf<
    typeof schema.calendarEventSnapshots.$inferSelect
  >();
  expectTypeOf<Records['canaryRuns']>().toEqualTypeOf<typeof schema.canaryRuns.$inferSelect>();
  expectTypeOf<Records['files']>().toEqualTypeOf<typeof schema.files.$inferSelect>();
  expectTypeOf<Records['documents']>().toEqualTypeOf<typeof schema.documents.$inferSelect>();
  expectTypeOf<Records['documentChunks']>().toEqualTypeOf<
    typeof schema.documentChunks.$inferSelect
  >();
  expectTypeOf<Records['locationPings']>().toEqualTypeOf<
    typeof schema.locationPings.$inferSelect
  >();
  expectTypeOf<Records['ambientSnapshots']>().toEqualTypeOf<
    typeof schema.ambientSnapshots.$inferSelect
  >();
  expectTypeOf<Records['dreamNotes']>().toEqualTypeOf<typeof schema.dreamNotes.$inferSelect>();
  expectTypeOf<Records['deviceTokens']>().toEqualTypeOf<typeof schema.deviceTokens.$inferSelect>();
  expectTypeOf<Records['selfRepairIssues']>().toEqualTypeOf<
    typeof schema.selfRepairIssues.$inferSelect
  >();
  expectTypeOf<Records['selfMaintenance']>().toEqualTypeOf<
    typeof schema.selfMaintenance.$inferSelect
  >();
  expectTypeOf<Records['responseChecks']>().toEqualTypeOf<
    typeof schema.responseChecks.$inferSelect
  >();
  expectTypeOf<Records['recallMetrics']>().toEqualTypeOf<
    typeof schema.recallMetrics.$inferSelect
  >();
  expectTypeOf<Records['pulseCardRatings']>().toEqualTypeOf<
    typeof schema.pulseCardRatings.$inferSelect
  >();
  expectTypeOf<Records['pulseMailFeedback']>().toEqualTypeOf<
    typeof schema.pulseMailFeedback.$inferSelect
  >();
  expectTypeOf<Records['recallFeedback']>().toEqualTypeOf<
    typeof schema.recallFeedback.$inferSelect
  >();
});
