import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProviderBilling } from '@assistant/application/provider-billing';
import type { WeeklyAuditReport } from '@assistant/persistence';
import type { UIMessage } from 'ai';
import { type ComponentType, createElement, type ReactNode } from 'react';
import { renderToReadableStream, renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import {
  createProductVisualData,
  visualId,
  visualNow,
  visualSecondId,
} from './product-visual-data';

/** Actual retained pages, with only their authenticated I/O seams replaced. */
type RepairVisualState =
  | 'pr-recorded'
  | 'deployment-observed'
  | 'failed-retry-eligible'
  | 'failed-pr-recorded';

const state = vi.hoisted(() => ({
  empty: false,
  ownerDenied: false,
  path: '/goals',
  search: '',
  firestore: false,
  chatState: null as 'stage' | 'paper' | null,
  costScenario: null as 'mixed' | 'gcp-unconfigured' | null,
  repairState: null as RepairVisualState | null,
}));
const data = () => createProductVisualData(state.empty);
const savedNoteContent = 'Synthetic saved note for visual route coverage.';
const billingForVisualFixture = (): ProviderBilling[] => {
  if (state.costScenario === 'gcp-unconfigured')
    return [
      {
        id: 'google-cloud',
        label: 'Google Cloud',
        status: 'not_configured',
        period: '2026-10',
        scope: 'Project: assistant',
        source: 'Cloud Billing export',
        message: 'Connect a Cloud Billing BigQuery export to see Google Cloud costs.',
        fetchedAt: null,
        latestExportAt: null,
        latestUsageAt: null,
        lines: [],
      },
    ];

  if (state.costScenario === 'mixed')
    return [
      {
        id: 'google-cloud',
        label: 'Google Cloud',
        status: 'reported',
        period: '2026-10',
        scope: 'Project: assistant',
        source: 'Cloud Billing export',
        message: 'Latest usage is not a completeness guarantee.',
        fetchedAt: '2026-10-22T08:00:00Z',
        latestExportAt: '2026-10-21T03:00:00Z',
        latestUsageAt: '2026-10-20T00:00:00Z',
        lines: [
          {
            service: 'Cloud Run',
            detail: 'regional compute',
            currency: 'USD',
            cost: 12,
            credits: -3,
            net: 9,
          },
          {
            service: 'Vertex AI',
            detail: 'project model usage',
            currency: 'USD',
            cost: 3,
            credits: 0,
            net: 3,
            projectId: 'assistant',
          },
          {
            service: 'Cloud Storage',
            detail: 'regional storage',
            currency: 'EUR',
            cost: 4,
            credits: 0,
            net: 4,
          },
        ],
        forecast: {
          through: '2026-10-20T00:00:00Z',
          throughBasis: 'provider_reported_usage',
          observedDays: 19,
          daysInMonth: 31,
          totals: [
            { currency: 'USD', spent: 12, dailyAverage: 0.63, projected: 19.58 },
            { currency: 'EUR', spent: 4, dailyAverage: 0.21, projected: 6.53 },
          ],
          message: 'Run rate assumes similar use; not an invoice forecast.',
        },
      },
      {
        id: 'openrouter',
        label: 'OpenRouter',
        status: 'stale',
        period: '2026-10',
        scope: 'Connected API key',
        source: 'Provider key endpoint',
        message: 'Stale snapshot; usage for this key may include other apps.',
        fetchedAt: '2026-10-22T08:00:00Z',
        latestExportAt: '2026-10-21T03:00:00Z',
        latestUsageAt: '2026-10-20T00:00:00Z',
        lines: [
          {
            service: 'Key usage',
            detail: 'reported monthly spend',
            currency: 'USD',
            cost: 0.0004,
            credits: 0,
            net: 0.0004,
          },
        ],
      },
      {
        id: 'vertex',
        label: 'Google Vertex AI',
        status: 'included',
        period: '2026-10',
        scope: 'Project: assistant',
        source: 'Google Cloud export',
        message: 'Matching project usage is included above.',
        fetchedAt: null,
        latestExportAt: null,
        latestUsageAt: null,
        lines: [],
        includedIn: 'google-cloud',
      },
    ];

  return data().billing;
};
const chatMessages = (): UIMessage[] => {
  const messages = data().messages;
  const cardMode = process.env.PRODUCT_VISUAL_QA_CARD_CHAT ?? '';
  const long = process.env.PRODUCT_VISUAL_QA_LONG_CHAT === '1';
  if ((!long && !cardMode) || state.empty) return messages;
  const longText = [
    'Here is the weekend plan, from the first detail to the final reminder.',
    ...Array.from(
      { length: 20 },
      (_, index) =>
        `Plan detail ${index + 1}: leave time for an easy walk, check the travel arrangements, and confirm the next step before booking.`,
    ),
    'Final reminder: bring the hotel confirmation and leave time for the journey home.',
  ].join('\n\n');
  const facts = [
    {
      id: 'context',
      value: 'Weekend card context: check the travel plan and leave time for an easy walk. '.repeat(
        6,
      ),
    },
    { id: 'latest', value: 'Latest card ends here: bring the hotel confirmation.' },
  ];
  const cardData: Record<string, unknown> =
    cardMode === 'agenda'
      ? {
          kind: 'agenda',
          title: 'Latest weekend agenda',
          items: [
            ...Array.from({ length: 8 }, (_, index) => ({
              time: `${index + 9} AM`,
              title: `Weekend agenda item ${index + 1}`,
            })),
            {
              time: '5 PM',
              title: 'Hotel confirmation',
              detail: 'Latest card ends here: bring the hotel confirmation.',
            },
          ],
        }
      : {
          kind: 'generated-card',
          id: 'synthetic-latest-card',
          grounding: cardMode === 'with-prose' ? 'answer' : 'evidence',
          spec:
            cardMode === 'image'
              ? {
                  version: 1,
                  title: 'Latest visual card',
                  sourceLabel: 'Synthetic review',
                  accessibilityLabel: 'Latest visual card',
                  facts: [
                    { id: 'url', value: 'https://visual-qa.invalid/late-image.svg' },
                    { id: 'alt', value: 'Latest visual card' },
                  ],
                  blocks: [{ type: 'image', urlFact: 'url', altFact: 'alt' }],
                  actions: [],
                }
              : {
                  version: 1,
                  title: 'Latest weekend card',
                  sourceLabel: 'Synthetic review',
                  accessibilityLabel: 'Latest weekend card',
                  facts,
                  blocks: facts.map((fact) => ({ type: 'note', factId: fact.id })),
                  actions: [],
                },
        };
  const card = { type: 'data-card' as const, data: cardData };
  const rendered = messages.map((message) =>
    message.role === 'assistant'
      ? {
          ...message,
          parts: cardMode
            ? [
                ...(cardMode === 'with-prose' ? [{ type: 'text' as const, text: longText }] : []),
                card,
              ]
            : [{ type: 'text' as const, text: longText }],
        }
      : message,
  );
  return cardMode
    ? [
        {
          id: '00000000-0000-4000-8000-000000000003',
          role: 'assistant',
          parts: [{ type: 'text', text: `Earlier discussion.\n\n${longText}` }],
          metadata: { createdAt: '2026-10-02T18:00:00.000Z' },
        },
        ...rendered,
      ]
    : rendered;
};
const recalledMessages = (): UIMessage[] =>
  [
    {
      id: visualId,
      role: 'user',
      parts: [{ type: 'text', text: 'Keep planning our weekend.' }],
      metadata: { createdAt: visualNow },
    },
    {
      id: '00000000-0000-4000-8000-000000000002',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Sam prefers an easy walk. I’ll keep that in the plan.' },
        {
          type: 'recall',
          sources: [
            { date: '2026-09-12', label: 'Weekend preferences', kind: 'knowledge_graph', hops: 2 },
            { date: '2026-09-20', label: 'Earlier trip chat', kind: 'chat' },
          ],
        },
      ],
      metadata: { createdAt: visualNow },
    },
  ] as unknown as UIMessage[];
function clientPreview<Props extends object>(
  name: string,
  component: ComponentType<Props>,
  props: Props,
) {
  return createElement('div', {
    'data-qa-product': name,
    'data-qa-props': JSON.stringify(props),
    // A hydration host must not replace the chat's flex relationship with main.
    style: name === 'chat' ? { display: 'contents' } : undefined,
    // biome-ignore lint/security/noDangerouslySetInnerHtml: actual component markup with an isolated React useId prefix
    dangerouslySetInnerHTML: {
      __html: renderToString(createElement(component, props), {
        identifierPrefix: `qa-product-${name}-`,
      }),
    },
  });
}
const disabledActions = vi.hoisted(
  () => () =>
    new Proxy(
      {},
      {
        has: () => true,
        get: (_target, name) =>
          name === 'then'
            ? undefined
            : async () => {
                throw new Error('Synthetic visual fixture: writes are disabled.');
              },
      },
    ),
);
vi.mock('@/auth', () => ({
  requireOwner: async () => {
    if (state.ownerDenied) throw new Error('QA_REDIRECT:/signin');
    return {
      user: { name: 'Synthetic owner', email: 'owner@example.test' },
      formSessionScope: 'synthetic-owner-session',
    };
  },
  isAuthed: async () => ({ user: { name: 'Synthetic owner', email: 'owner@example.test' } }),
  authMode: 'passkey',
}));
vi.mock('next/navigation', async () => {
  const { ReadonlyURLSearchParams } =
    await vi.importActual<typeof import('next/navigation')>('next/navigation');
  return {
    usePathname: () => state.path,
    useSearchParams: () => new ReadonlyURLSearchParams(state.search),
    useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
    notFound: () => {
      throw new Error('QA_NOT_FOUND');
    },
    redirect: (href: string) => {
      throw new Error(`QA_REDIRECT:${href}`);
    },
  };
});
vi.mock('@assistant/config', async () => ({
  ...(await vi.importActual('@assistant/config')),
  loadConfig: () => ({
    PERSISTENCE_DRIVER: state.firestore ? 'firestore' : 'postgres',
    FIRESTORE_AGENT_ID: visualId,
    GCP_PROJECT: 'synthetic-preview',
    ASSISTANT_WORKSPACE_ID: 'qa',
    MODULES: ['documents'],
    PUBLIC_URL: 'https://assistant.example',
  }),
  validateAgentPersistenceConfig: () => [],
  isModuleEnabled: () => true,
}));
vi.mock('@/lib/ui', async () => {
  // Ignored baseline files are optional; ordinary tests and CI import the real current primitives.
  if (process.env.PRODUCT_VISUAL_QA_BEFORE === '1')
    return vi.importActual(
      path.resolve(process.cwd(), '.workspace/ui-review-2026-10-03/baseline/ui.tsx'),
    );
  return vi.importActual('@/lib/ui');
});
vi.mock('@/app/actions', disabledActions);
vi.mock('@/app/chat/actions', disabledActions);
vi.mock('@/app/tasks/actions', disabledActions);
vi.mock('@/app/goals/actions', disabledActions);
vi.mock('@/app/approvals/actions', disabledActions);
vi.mock('@/app/anomalies/actions', disabledActions);
vi.mock('@/app/improvements/actions', disabledActions);
vi.mock('@/app/improvements/repair-actions', disabledActions);
vi.mock('@/app/profile/actions', disabledActions);
vi.mock('@/app/profile/knowledge/actions', disabledActions);
vi.mock('@/app/people/actions', disabledActions);
vi.mock('@/app/cards/actions', disabledActions);
vi.mock('@/app/calls/actions', disabledActions);
vi.mock('@/app/costs/actions', disabledActions);
vi.mock('@/app/documents/actions', disabledActions);
vi.mock('@/app/import/actions', disabledActions);
vi.mock('@/app/skills/actions', disabledActions);
vi.mock('@/app/suggestions/actions', disabledActions);
vi.mock('@/app/auto-refresh', () => ({ AutoRefresh: () => null }));
vi.mock('@/app/skills/skills-panel', async () => {
  const actual = await vi.importActual<typeof import('./skills/skills-panel')>(
    '@/app/skills/skills-panel',
  );
  return {
    ...actual,
    SkillsPanel: (props: Parameters<typeof actual.SkillsPanel>[0]) =>
      clientPreview('skills', actual.SkillsPanel, props),
  };
});
vi.mock('@/app/profile/voice-profile-form', async () => {
  const actual = await vi.importActual<typeof import('./profile/voice-profile-form')>(
    '@/app/profile/voice-profile-form',
  );
  return {
    ...actual,
    VoiceProfileForm: (props: Parameters<typeof actual.VoiceProfileForm>[0]) =>
      clientPreview('voice', actual.VoiceProfileForm, props),
  };
});
vi.mock('@/app/improvements/repair-panel', async () => {
  const actual = await vi.importActual<typeof import('./improvements/repair-panel')>(
    '@/app/improvements/repair-panel',
  );
  return {
    ...actual,
    RepairPanel: (props: Parameters<typeof actual.RepairPanel>[0]) =>
      clientPreview('repairs', actual.RepairPanel, props),
  };
});
vi.mock('@/app/chat/[id]/chat-client', async () => {
  const actual = await vi.importActual<typeof import('./chat/[id]/chat-client')>(
    '@/app/chat/[id]/chat-client',
  );
  return {
    ...actual,
    ChatClient: (props: Parameters<typeof actual.ChatClient>[0]) =>
      process.env.PRODUCT_VISUAL_QA_CHAT === '1'
        ? clientPreview('chat', actual.ChatClient, props)
        : createElement(actual.ChatClient, props),
  };
});
vi.mock('@/lib/approval-store', () => ({
  getApprovalStore: () => ({}),
  getApprovalPolicyStore: () => ({}),
}));
vi.mock('@assistant/application/settings', () => ({ getApprovalPolicySettings: async () => [] }));
vi.mock('@/lib/server', () => ({
  getEmailObligationRepository: () => ({
    mailbox: async () => ({
      agentId: 'fixture-agent',
      name: 'Fixture',
      email: 'fixture@example.test',
    }),
    listEmailObligations: async () => [],
  }),
  // Page query seams receive an opaque handle; any unexpected actual query fails closed.
  getDb: () =>
    new Proxy(
      {},
      {
        get: () => {
          throw new Error('Visual fixtures must not query a database.');
        },
      },
    ),
  loadOwnerMemoryEditorView: async () => ({
    snapshot: {
      ownerId: visualId,
      memoryId: visualId,
      content: savedNoteContent,
      contentHash: createHash('sha256').update(savedNoteContent).digest('hex'),
      revision: 'a'.repeat(64),
      sourceLabel: 'Synthetic saved source',
      ownerCorrection: null,
      eligible: true,
    },
    session: null,
    grant: null,
    unavailableReason: 'editing_not_enabled',
  }),
  getAgentTimezone: async () => 'America/Los_Angeles',
  getAgentIdentity: async () => ({ id: visualId, name: 'Assistant' }),
  getGeneratedCards: () => ({}),
  getCallsPorts: async () => ({}),
  getBillingOverview: async () => billingForVisualFixture(),
  getFirestoreInstallationStore: () => visualInstallationStore(),
  getWorkspace: () => ({}),
  getChatApplication: () => ({
    getPrimaryConversationId: async () => visualId,
    getChatConversation: async (id: string) => ({
      conversation: {
        id,
        title: state.chatState === 'paper' ? 'Notifications' : 'Family weekend',
        modelOverride: null,
        archivedAt: null,
        isPrimary: state.path === '/chat',
      },
      agentName: 'Assistant',
      agentTimezone: 'America/Los_Angeles',
      messages: state.chatState ? recalledMessages() : chatMessages(),
      models: [{ id: 'synthetic-model', label: 'Assistant default' }],
      goalTitle: undefined,
      canArchive: true,
      asyncTurn: state.chatState ? { taskId: visualId, cursor: 'synthetic-cursor' } : undefined,
      cursor: null,
    }),
    listChatHistory: async () => ({
      conversations: state.empty
        ? []
        : [
            {
              id: visualId,
              title: 'Main thread',
              isPrimary: true,
              createdAt: new Date(visualNow),
              updatedAt: new Date(visualNow),
              lastReadAt: new Date(visualNow),
            },
            {
              id: '00000000-0000-4000-8000-000000000002',
              title: 'Plan the family weekend',
              isPrimary: false,
              createdAt: new Date('2026-10-02T19:00:00Z'),
              updatedAt: new Date(visualNow),
              lastReadAt: null,
            },
          ],
      archivedCount: state.empty ? 0 : 2,
      totalInScope: state.empty ? 0 : 2,
      activeConversationIds: ['00000000-0000-4000-8000-000000000002'],
    }),
  }),
}));
vi.mock('@assistant/application/approvals', () => ({
  listApprovalInbox: async () => data().approval,
}));
vi.mock('@assistant/application/imports', () => ({
  getImportOverview: async () => visualImportOverview(),
}));
vi.mock('@/lib/firestore-documents', () => ({
  getFirestoreDocumentsOverview: async () => visualDocumentsOverview(),
}));
vi.mock('@assistant/firestore/skill-library', () => ({
  FirestoreSkillLibraryRepository: class {},
}));
vi.mock('@assistant/application/cards', () => ({
  listSavedCards: async () => data().cards,
}));
vi.mock('@assistant/application/calls', () => ({
  listCalls: async () => data().calls,
  getCall: async () =>
    data().calls[0] ?? {
      ...createProductVisualData(false).calls[0],
      transcript: [],
      notes: [],
      checkins: [],
      summary: null,
    },
}));
vi.mock('@assistant/application/costs', async () => {
  const { classifyDailyBudgetHolds } = await vi.importActual<
    typeof import('@assistant/application/costs')
  >('@assistant/application/costs');
  return { classifyDailyBudgetHolds };
});
vi.mock('@assistant/application/provider-billing', async () => {
  const actual = await vi.importActual<
    typeof import('../../../packages/application/src/provider-billing.js')
  >('../../../packages/application/src/provider-billing.js');
  return { billingCoverageProjection: actual.billingCoverageProjection };
});
vi.mock('@assistant/application/goals', () => ({
  listGoalsDashboardWithRepository: async () => data().goals,
}));
vi.mock('@/lib/firestore-people', () => ({
  listFirestorePeopleDirectory: async () => data().people,
  getFirestorePersonDossier: async (_store: unknown, _owner: string, id: string) =>
    id === data().dossier.profile.contact.id ? data().dossier : null,
}));
vi.mock('@/lib/firestore-knowledge', () => ({
  loadFirestoreMemoryLibrary: async () => [
    data().library,
    { subjects: [data().owner], domains: ['home', 'preferences'], sources: [] },
  ],
  getFirestoreKnowledgeWorkspace: () => ({
    load: async () => ({ map: async () => data().map }),
  }),
}));
vi.mock('@assistant/application/profile', () => ({
  getMemoryHubOverview: async () => data().hub,
  getOwnerFactsView: async () => data().about,
  getVoiceOverview: async () => data().voice,
  listMemoryLibrary: async () => data().library,
  listMemoryLibraryFilters: async () => ({
    subjects: [data().owner],
    domains: ['home', 'preferences'],
    sources: [],
  }),
}));
vi.mock('@assistant/application/commitments', () => ({
  listCommitmentOverview: async () => data().commitments,
}));
vi.mock('@assistant/application', async () => ({
  ...(await vi.importActual('@assistant/core/memory/predicate-vocabulary')),
  ...(await vi.importActual('../../../packages/application/src/workspace-improvements')),
  asGraphEntityKind: (value: string) => value || undefined,
  visibleWorkspaceCapabilityModules: (modules: unknown[]) => modules,
  getKnowledgeGraphOverview: async () => data().graph,
  getKnowledgeCleanupFindings: async () => data().findings,
  getKnowledgeWorkspaceOverview: async () => data().workspace,
  getKnowledgeMapSnapshot: async () => data().map,
  listMobileWorkspaceSkills: async () => visualSkillRows(),
}));
vi.mock('@assistant/firestore', () => ({
  createInstallationStore: () => visualInstallationStore(),
  assertFirestoreInstallationOwner: async () => {},
  FirestoreProfilePeopleReadRepository: class {
    async getOwnerContact() {
      return data().owner;
    }
  },
  FirestoreProfileVoiceOverviewRepository: class {},
  readPrivacyErasureFence: async () => null,
  assertPrivacyErasureFenceUnchanged: async () => {},
  getFirestoreMobileCosts: async () => data().costs,
  FirestoreGoalReadRepository: class {},
  FirestoreImportOverviewRepository: class {},
  FirestoreProfileMemoryHubRepository: class {},
}));
vi.mock('@assistant/application/tasks', () => ({
  terminalTaskStatuses: ['done', 'failed', 'cancelled'],
}));
vi.mock('@/lib/proactive-publication-evidence', () => ({
  readFirestoreProactivePublicationEvidence: async () => ({
    publications: null,
    pulseClaims: [],
    missingKinds: [],
  }),
}));
vi.mock('@/lib/task-activity', () => ({
  listTaskActivity: async () => data().activity,
  getActivityProactivePublications: vi.fn(async () => ({
    publishingCosts: null,
    morningSuggestionFeedback: state.empty
      ? []
      : [
          {
            label: 'Booking suggestions',
            saved: 1,
            dismissed: 1,
            unknown: 0,
            useful: 1,
            notUseful: 0,
            voteUnknown: 0,
          },
          {
            label: 'Payment reminder suggestions',
            saved: 2,
            dismissed: 1,
            unknown: 1,
            useful: 0,
            notUseful: 1,
            voteUnknown: 1,
          },
          {
            label: 'Booking cancellation suggestions',
            saved: 1,
            dismissed: 0,
            unknown: 0,
            useful: 0,
            notUseful: 0,
            voteUnknown: 0,
          },
        ],
    morningPhoneOutcomes: state.empty
      ? { saved: 0, acknowledged: 0, skipped: 0, failed: 0, unknown: 0 }
      : { saved: 3, acknowledged: 1, skipped: 1, failed: 0, unknown: 1 },
    pulsePhoneOutcomes: state.empty
      ? []
      : [
          {
            label: 'Commitments due',
            saved: 5,
            acknowledged: 1,
            skipped: 1,
            failed: 1,
            unknown: 2,
          },
        ],
    deliveries: state.empty
      ? { delivered: 0, recordOnly: 0, byKind: [] }
      : {
          delivered: 7,
          recordOnly: 0,
          byKind: [
            { label: 'Commitments due', delivered: 1, recordOnly: 0 },
            { label: 'Vehicle maintenance', delivered: 1, recordOnly: 0 },
            { label: 'Evening travel conflicts', delivered: 1, recordOnly: 0 },
            { label: 'Booking suggestions', delivered: 1, recordOnly: 0 },
            { label: 'Payment reminder suggestions', delivered: 2, recordOnly: 0 },
            { label: 'Booking cancellation suggestions', delivered: 1, recordOnly: 0 },
          ],
        },
  })),
  getActivityMorningStackCandidates: async () => [
    { label: 'Booking suggestions', produced: 1 },
    { label: 'Household driving handoffs', produced: 1 },
    { label: 'Birthday gift plans', produced: 1 },
    { label: 'Payment reminder suggestions', produced: 3, publicationHeld: 1 },
    { label: 'Booking cancellation suggestions', produced: 1 },
    {
      label: 'Delivery expected today',
      produced: 5,
      capacityHeld: 0,
      scoreHeld: 0,
      priorReceiptHeld: 2,
      publicationHeld: 2,
    },
    { label: 'Morning calendar cards', produced: 8, capacityHeld: 1, scoreHeld: 0 },
    {
      label: 'Gift shipping reminders',
      produced: 8,
      birthdayLimitHeld: 2,
      capacityHeld: 1,
      scoreHeld: 0,
      publicationHeld: 1,
    },
    {
      label: 'Personal news from saved search',
      produced: 2,
      capacityHeld: 0,
      scoreHeld: 0,
      authorityHeld: 1,
    },
  ],
  getActivityEveningCandidates: async () =>
    state.empty
      ? []
      : [{ label: 'Evening commitments', produced: 3, sectionLimitHeld: 1, sourceChangedHeld: 1 }],
  getActivityLeaveByCandidates: async () =>
    state.empty
      ? []
      : [
          {
            label: 'Leave-by alerts',
            produced: 2,
            held: [{ label: 'Daily Pulse limit', count: 1 }],
            invalid: 0,
            unresolved: 0,
          },
        ],
  getActivityPulseCandidates: async () =>
    state.empty
      ? []
      : [
          {
            label: 'Commitments due',
            produced: 5,
            invalid: 1,
            unresolved: 2,
            held: [{ label: 'Kind turned off', count: 1 }],
          },
        ],
  getActivityWatchTelemetry: async () => ({
    matches: state.empty
      ? []
      : [
          {
            kind: 'email',
            produced: 3,
            delivered: 2,
            holds: { 'quiet-hours': 1, 'sleep-window': 0, 'daily-cap': 0 },
            push: { acknowledged: 1, skipped: 1, failed: 0, unknown: 1 },
          },
        ],
    suggestions: state.empty
      ? null
      : {
          produced: 3,
          delivered: 2,
          dismissed: 1,
          useful: 1,
          notUseful: 0,
          voteUnknown: 1,
          knownCost: 1,
          reportedMicros: 17_000,
          estimatedMicros: 0,
          unknownCost: 1,
        },
  }),
  getActivityPulsePhoneHolds: async () => ({ total: 0, byKind: [] }),
  getActivityReminderPhoneOutcomes: async () =>
    state.empty
      ? { saved: 0, acknowledged: 0, sleepWindowSkipped: 0, failedOrSkipped: 0, unknown: 0 }
      : { saved: 5, acknowledged: 2, sleepWindowSkipped: 1, failedOrSkipped: 0, unknown: 2 },
  getActivityPulseCardRatings: vi.fn(async () => []),
  getActivityPlanReviewDismissals: async () =>
    state.empty
      ? { eligible: 0, dismissed: 0 }
      : {
          eligible: 2,
          dismissed: 1,
          scheduledKinds: [
            {
              label: 'Household driving handoffs',
              eligible: 3,
              dismissed: 1,
              useful: 1,
              notUseful: 1,
              unverifiedRatings: 1,
            },
            {
              label: 'Birthday gift plans',
              eligible: 1,
              dismissed: 0,
              useful: 1,
              notUseful: 0,
              unverifiedRatings: 0,
            },
          ],
          mailCards: {
            label: 'Saved email cards',
            useful: 1,
            notUseful: 0,
            unverifiedRatings: 1,
            produced: 3,
            eligible: 2,
            dismissed: 1,
            observer: { observerCap: 1, modelBudget: 2, unresolved: 4 },
          },
        },
  getTaskActivityDetail: async () => data().task,
}));
vi.mock('@/lib/workspace-reviews', () => ({
  listWeeklyMissedSignalReports: async (): Promise<WeeklyAuditReport[]> =>
    state.empty
      ? []
      : [
          {
            scheduleId: visualId,
            grantRevision: visualId,
            scopeKey: 'fictional-weekly-calendar',
            startDate: '2026-10-12',
            endDate: '2026-10-18',
            timeZone: 'UTC',
            coverage: 'complete',
            eligible: 1,
            delivered: 0,
            quiet: 0,
            misses: 1,
            unresolved: 0,
            top: [
              {
                key: 'fictional-event-occurrence',
                sourceRef: 'fictional-event-source',
                deadline: '2026-10-15T12:00:00Z',
                stage: 'timing',
              },
            ],
          },
        ],
  listOpenAnomalies: async () =>
    state.empty
      ? []
      : [
          {
            id: visualId,
            kind: 'volume_spike',
            toolName: 'gmail.send',
            detail: 'This policy approved more messages than usual overnight.',
            observed: '12',
            expected: '2',
            toolCallIds: [visualId],
            policyId: visualId,
            createdAt: new Date(visualNow),
          },
        ],
  listOpenImprovements: async () =>
    state.empty
      ? []
      : [
          {
            id: visualId,
            kind: 'behavior',
            title: 'Use a shorter summary for routine updates',
            rationale: 'Recent updates repeated details that were already visible in the card.',
            change: { suggestion: 'Lead with what changed and the decision needed.' },
            evidenceIds: [visualId],
            createdAt: new Date(visualNow),
          },
        ],
}));
vi.mock('@/lib/self-repair-server', () => ({
  getSelfRepairOverview: async () => ({
    enabled: true,
    configured: true,
    dailyLimit: 2,
    issues: state.empty
      ? []
      : [
          {
            id: visualId,
            title: 'Keep a hotel card after a partial lookup failure',
            summary:
              'A completed calendar read should remain visible when another source is unavailable.',
            status:
              state.repairState === 'pr-recorded'
                ? 'pr_open'
                : state.repairState === 'deployment-observed'
                  ? 'monitoring'
                  : state.repairState?.startsWith('failed-')
                    ? 'failed'
                    : 'testing',
            diagnosis: 'Preserve validated source cards in the recovery path.',
            lastError: state.repairState?.startsWith('failed-')
              ? 'The coding attempt stopped before the fix was confirmed.'
              : '',
            workerProvider: 'github',
            prNumber:
              state.repairState === 'pr-recorded' || state.repairState === 'deployment-observed'
                ? 1042
                : state.repairState === 'failed-pr-recorded'
                  ? 1043
                  : null,
            sourceTaskId: null,
            prUrl:
              state.repairState === 'pr-recorded' || state.repairState === 'deployment-observed'
                ? 'https://github.com/visual-qa-fixtures/assistant/pull/1042'
                : state.repairState === 'failed-pr-recorded'
                  ? 'https://github.com/visual-qa-fixtures/assistant/pull/1043'
                  : null,
            runUrl: state.repairState?.startsWith('failed-')
              ? 'https://github.com/visual-qa-fixtures/assistant/actions/runs/2048'
              : null,
            mergeSha: state.repairState === 'deployment-observed' ? 'a'.repeat(40) : null,
            updatedAt: visualNow,
            codeReview:
              state.repairState === 'pr-recorded'
                ? {
                    commitSha: 'b'.repeat(40),
                    approved: true,
                    modelId: 'visual-review-fixture',
                    summary:
                      'The saved review approved this older revision. Verify the current pull request before merging.',
                    reviewedAt: '2026-10-02T17:00:00.000Z',
                  }
                : null,
            outcome:
              state.repairState === 'deployment-observed'
                ? undefined
                : state.repairState?.startsWith('failed-')
                  ? {
                      message: 'The fix attempt failed before a verified result was recorded.',
                      nextStep: 'Review the saved evidence before choosing another action.',
                    }
                  : undefined,
            deploymentConfirmed: state.repairState === 'deployment-observed',
            history: state.repairState
              ? [
                  {
                    status: 'investigating',
                    at: '2026-10-02T16:10:00.000Z',
                    detail: 'Reviewed the synthetic issue evidence.',
                  },
                  {
                    status:
                      state.repairState === 'pr-recorded'
                        ? 'pr_open'
                        : state.repairState === 'deployment-observed'
                          ? 'monitoring'
                          : 'failed',
                    at: visualNow,
                    detail:
                      state.repairState === 'pr-recorded'
                        ? 'Recorded synthetic pull request #1042 for owner review.'
                        : state.repairState === 'deployment-observed'
                          ? 'Observed the synthetic deployment; behavior still needs owner confirmation.'
                          : state.repairState === 'failed-pr-recorded'
                            ? 'Attempt stopped after recording pull request #1043.'
                            : 'Attempt stopped before recording a pull request.',
                  },
                ]
              : [],
          },
        ],
  }),
}));
vi.mock('@/lib/capabilities', async () => ({
  ...(await vi.importActual('@/lib/capabilities')),
  getCapabilityDiagnostics: async () => ({
    statusAvailable: true,
    diagnostics: [
      {
        module: 'documents',
        enabled: !state.empty,
        ready: !state.empty,
        detail: state.empty ? 'Enable document reading in Settings.' : 'Document reading is ready.',
      },
    ],
  }),
}));
vi.mock('@/app/packs/actions', () => ({
  changePack: async () => ({ ok: false, error: 'Synthetic preview only.' }),
  loadPacks: async () => ({
    packs: state.empty
      ? []
      : [
          {
            id: visualId,
            title: 'Family weekend',
            version: 1,
            affectedIds: [],
            changes: [],
            data: {
              items: [
                {
                  id: 'hotel',
                  lane: 'plan',
                  title: 'Confirm our hotel arrival',
                  details: 'The front desk can hold our room until 10 PM.',
                  dependsOn: [],
                  needsReview: false,
                },
              ],
              decisions: [],
            },
          },
        ],
    sources: [],
  }),
}));

type PageEntry = {
  name: string;
  route: string;
  module: string;
  query?: Record<string, string>;
  empty?: boolean;
  chatState?: 'stage' | 'paper';
  costMode?: 'mixed' | 'gcp-unconfigured';
  repairState?: RepairVisualState;
};
const products: PageEntry[] = [
  { name: 'anomalies', route: '/anomalies', module: './anomalies/page' },
  { name: 'approvals', route: '/approvals', module: './approvals/page' },
  { name: 'calls', route: '/calls', module: './calls/page' },
  { name: 'call-detail', route: `/calls/${visualId}`, module: './calls/[id]/page', empty: false },
  { name: 'capabilities', route: '/capabilities', module: './capabilities/page', empty: false },
  { name: 'cards', route: '/cards', module: './cards/page' },
  { name: 'chat', route: '/chat', module: './chat/page' },
  { name: 'side-chat', route: `/chat/${visualId}`, module: './chat/[id]/page' },
  { name: 'chats', route: '/chat/all', module: './chat/all/page' },
  { name: 'costs', route: '/costs', module: './costs/page' },
  {
    name: 'spending-request',
    route: `/costs/requests/${visualId}`,
    module: './costs/requests/[operationId]/page',
    empty: false,
  },
  { name: 'documents', route: '/documents', module: './documents/page' },
  { name: 'goals', route: '/goals', module: './goals/page' },
  { name: 'import', route: '/import', module: './import/page' },
  { name: 'improvements', route: '/improvements', module: './improvements/page' },
  {
    name: 'improvements-weekly',
    route: '/improvements/weekly',
    module: './improvements/weekly/page',
  },
  { name: 'packs', route: '/packs', module: './packs/page' },
  { name: 'people', route: '/people', module: './people/page' },
  {
    name: 'person-detail',
    route: `/people/${visualSecondId}`,
    module: './people/[id]/page',
    empty: false,
  },
  { name: 'memory', route: '/profile', module: './profile/page' },
  {
    name: 'saved-note',
    route: `/profile/knowledge/notes/${visualId}`,
    module: './profile/knowledge/notes/[id]/page',
    empty: false,
  },
  { name: 'about', route: '/profile/about', module: './profile/about/page' },
  { name: 'data', route: '/profile/data', module: './profile/data/page', empty: false },
  {
    name: 'knowledge',
    route: '/profile/knowledge',
    module: './profile/knowledge/page',
    query: { view: 'library' },
  },
  {
    name: 'knowledge-map',
    route: '/profile/knowledge?view=map',
    module: './profile/knowledge/page',
    query: { view: 'map' },
  },
  {
    name: 'knowledge-cleanup',
    route: '/profile/knowledge?view=cleanup',
    module: './profile/knowledge/page',
    query: { view: 'cleanup' },
  },
  { name: 'memory-read-only', route: '/profile/memories', module: './profile/memories/page' },
  { name: 'writing-voice', route: '/profile/voice', module: './profile/voice/page' },
  { name: 'skills', route: '/skills', module: './skills/page' },
  { name: 'activity', route: '/tasks', module: './tasks/page' },
  {
    name: 'activity-detail',
    route: `/tasks/${visualId}`,
    module: './tasks/[id]/page',
    empty: false,
  },
];

async function fixtureLayout(children: ReactNode) {
  if (process.env.PRODUCT_VISUAL_QA_BEFORE === '1') {
    const base = path.resolve(process.cwd(), '.workspace/ui-review-2026-10-03/baseline');
    // Resolve copied local imports without changing any frozen JSX or style class.
    const original = readFileSync(path.join(base, 'layout.tsx'), 'utf8');
    const resolved = original
      .replaceAll("'./admin-navigation'", "'@/app/admin-navigation'")
      .replaceAll("'./appearance-control'", "'@/app/appearance-control'")
      .replaceAll("'./globals.css'", "'@/app/globals.css'");
    writeFileSync(path.join(base, 'layout-resolved.tsx'), resolved);
    const module = await import(/* @vite-ignore */ path.join(base, 'layout-resolved.tsx'));
    return module.default({ children });
  }
  const { default: Layout } = await import('./layout');
  return Layout({ children });
}

const afterOnlyChatStates: PageEntry[] =
  process.env.PRODUCT_VISUAL_QA_CHAT_STATES === '1'
    ? [
        {
          name: 'chat-recall-failure',
          route: '/chat',
          module: './chat/page',
          empty: false,
          chatState: 'stage',
        },
        {
          name: 'notification-recall-failure',
          route: `/chat/${visualId}`,
          module: './chat/[id]/page',
          empty: false,
          chatState: 'paper',
        },
      ]
    : [];
const afterOnlyCostStates: PageEntry[] =
  process.env.PRODUCT_VISUAL_QA_COSTS === '1'
    ? [
        {
          name: 'costs-mixed',
          route: '/costs',
          module: './costs/page',
          empty: false,
          costMode: 'mixed',
        },
        {
          name: 'costs-gcp-unconfigured',
          route: '/costs',
          module: './costs/page',
          empty: false,
          costMode: 'gcp-unconfigured',
        },
      ]
    : [];
const afterOnlyRepairStates: PageEntry[] =
  process.env.PRODUCT_VISUAL_QA_REPAIR_STATES === '1'
    ? [
        {
          name: 'improvements-pr-recorded',
          route: '/improvements',
          module: './improvements/page',
          empty: false,
          repairState: 'pr-recorded',
        },
        {
          name: 'improvements-deployment-observed',
          route: '/improvements',
          module: './improvements/page',
          empty: false,
          repairState: 'deployment-observed',
        },
        {
          name: 'improvements-failed-retry-eligible',
          route: '/improvements',
          module: './improvements/page',
          empty: false,
          repairState: 'failed-retry-eligible',
        },
        {
          name: 'improvements-failed-pr-recorded',
          route: '/improvements',
          module: './improvements/page',
          empty: false,
          repairState: 'failed-pr-recorded',
        },
      ]
    : [];
const fixtureStates = [
  ...products,
  ...afterOnlyChatStates,
  ...afterOnlyCostStates,
  ...afterOnlyRepairStates,
].flatMap((page) =>
  (page.empty === false ? [false] : [false, true]).map((empty) => ({
    ...page,
    empty,
    name: page.repairState ? page.name : `${page.name}${empty ? '-empty' : ''}`,
    productName:
      page.route === '/improvements' ? 'improvements' : page.costMode ? 'costs' : page.name,
  })),
);

it.each(fixtureStates)(
  'renders $name without accounts or persistence',
  async (page) => {
    const directory = process.env.PRODUCT_VISUAL_QA_DIR;
    state.empty = page.empty;
    state.path = page.route.split('?')[0];
    state.search = new URLSearchParams(page.query ?? {}).toString();
    state.firestore = [
      'about',
      'costs',
      'knowledge',
      'knowledge-cleanup',
      'knowledge-map',
      'memory-read-only',
      'people',
      'person-detail',
      'writing-voice',
    ].includes(page.productName);
    state.chatState = page.chatState ?? null;
    state.costScenario = page.costMode ?? null;
    state.repairState = page.repairState ?? null;
    if (directory) process.stdout.write(`Rendering ${page.name}\n`);
    const { default: Page } = await import(page.module);
    const child = await Page({
      params: Promise.resolve({
        id: page.productName === 'person-detail' ? visualSecondId : visualId,
        operationId: visualId,
      }),
      searchParams: Promise.resolve(page.query ?? {}),
    });
    const html = renderToString(await fixtureLayout(child));
    // These pages read Firestore only, so the synthetic rows must arrive through that path.
    const firestoreRow = {
      documents: 'Apartment lease',
      goals: 'Plan a relaxed family weekend',
      import: 'Old work email',
      skills: 'Plan a weekend away',
      about: 'Use plain language and show what needs my decision.',
      knowledge: 'Alex lives in San Francisco and prefers a short, practical answer.',
      'knowledge-cleanup': 'Alex lives in San Francisco and prefers a short, practical answer.',
      'knowledge-map': 'Sam Rivera',
      'memory-read-only': 'In use by the assistant',
      people: 'Jordan Lee',
      'person-detail': 'Sam enjoys hiking and vegetarian cooking.',
      'writing-voice': 'Warm, direct, and concise. Lead with the point.',
    }[page.productName as string];
    if (firestoreRow && !page.empty) expect(html).toContain(firestoreRow);
    if (page.productName === 'activity') {
      expect(html).toContain('Plan needs review suggestions');
      if (!page.empty) {
        const activity = html.replaceAll('<!-- -->', '');
        expect(activity).toContain(
          'Household driving handoffs · 1 of 3 dismissed · 1 useful · 1 not useful · 1 rating unverified',
        );
        expect(activity).toContain(
          'Birthday gift plans · 0 of 1 dismissed · 1 useful · 0 not useful',
        );
        expect(activity).not.toContain('0 ratings unverified');
      }
      expect(html).toContain('Proactive in-app deliveries');
      expect(html).toContain(
        page.empty ? 'saved Chat deliveries in the last 24 hours.' : 'Commitments due',
      );
      expect(html).toContain(
        page.empty
          ? 'Plan changes · No linked suggestions in the last 24 hours.'
          : 'Plan changes · 1 of 2 dismissed',
      );
    }
    if (page.productName === 'improvements-weekly') {
      if (page.empty) {
        expect(html).toContain('No weekly reports are available.');
        expect(html).not.toContain('fictional-event-source');
      } else {
        expect(html.replaceAll('<!-- -->', '')).toContain('Week of 2026-10-12');
        expect(html).toContain('In-app notice arrived after the lead window');
        expect(html).toContain('fictional-event-source');
      }
    }
    if (page.productName === 'spending-request') {
      expect(html).toContain('Review spending request');
      expect(html).toContain('href="/costs"');
      expect(html).toContain('Checking this request…');
      expect(html).not.toMatch(/>Approve |>Decline</);
    }
    if (page.productName === 'costs' && page.costMode === 'mixed') {
      expect(html).toContain('Run rate and service details');
      expect(html).toContain(
        'Current feeds: OpenRouter stale. Missing costs remain unknown, not zero.',
      );
      expect(html).toContain('Google Cloud');
      expect(html).toContain('OpenRouter');
      expect(html).toContain('Google Vertex AI');
      expect(html).toContain('By model evidence this month');
      expect(html).toContain('Provider connection');
      expect(html).toContain('vertex/gemini-2.5-flash');
      expect(html).toContain('Unknown connection');
      expect(html).toContain('Unknown model');
      expect(html).toContain('Unverified / historical');
      expect(html).toContain('128</td>');
      expect(html).toContain('Recorded model cost events in USD.');
      expect(html).toContain('$12.00');
      expect(html).toContain('€4.00');
      expect(html).toContain('$0.0004');
      expect(html).toContain('Latest usage is not a completeness guarantee.');
      expect(html).toContain('Stale snapshot; usage for this key may include other apps.');
      expect(html.replaceAll(/<!--.*?-->/g, '')).toContain(
        'Latest export: Oct 20, 2026, 8:00 PM GMT-7',
      );
      expect(html.replaceAll(/<!--.*?-->/g, '')).toContain(
        'Latest usage: Oct 19, 2026, 5:00 PM GMT-7',
      );
      expect(html).toContain('In Google Cloud report');
      expect(html).toContain('Their amounts are not combined');
      expect(html).toContain('-$3.00');
      expect(html).toContain('Run rate assumes similar use; not an invoice forecast.');
      expect(html).toContain('Cost sources and usage breakdown');
    }
    if (page.productName === 'costs' && page.costMode === 'gcp-unconfigured') {
      expect(html).toContain(
        'Current feeds: Google Cloud not configured. Missing costs remain unknown, not zero.',
      );
      expect(html).toContain('Open Google Cloud Billing');
      expect(html).toContain('Export setup steps and guide');
      expect(html).toContain('Missing costs are unknown, not zero.');
      expect(html).toContain('Cost sources and usage breakdown');
    }
    if (page.productName === 'saved-note') {
      expect(html).toContain(savedNoteContent);
      expect(html).toContain('Editing has not been enabled for this installation.');
      expect(html).toContain('A direct source link is unavailable');
      expect(html).not.toContain('Save correction');
    }
    expect(html, page.name).toContain('id="main-content"');
    if (
      process.env.PRODUCT_VISUAL_QA_CHAT === '1' &&
      (['chat', 'side-chat'].includes(page.productName) || page.chatState)
    )
      expect(html, page.name).toContain('data-qa-product="chat"');
    // Chat uses its actual conversational header and accessible composer instead of an h1.
    if (page.productName !== 'chat') expect(html, page.name).toMatch(/<h1|aria-label="Message/);
    if (page.chatState) {
      if (page.chatState === 'paper') {
        expect(html).toContain('Drawing on knowledge graph and earlier chats');
        expect(html).toContain('2-hop connection');
        expect(html).toContain('Earlier trip chat');
        expect(html).toContain('data-decision-card="true"');
      } else {
        expect(html).toContain('Context for this reply');
        expect(html).not.toContain('Drawing on knowledge graph and earlier chats');
      }
      expect(html).toContain('Stop this task');
    }
    if (directory) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, `${page.name}.html`), `<!doctype html>${html}`);
    }
  },
  30_000,
);

it('requires an owner before rendering a spending request', async () => {
  const { default: Page } = await import('./costs/requests/[operationId]/page');
  state.ownerDenied = true;
  try {
    await expect(Page({ params: Promise.resolve({ operationId: visualId }) })).rejects.toThrow(
      'QA_REDIRECT:/signin',
    );
  } finally {
    state.ownerDenied = false;
  }
});

it('accounts for all 37 source routes and asserts the legacy person redirect', async () => {
  const directory = process.env.PRODUCT_VISUAL_QA_DIR;
  const manifest: Array<Record<string, unknown>> = fixtureStates.map((page) => ({
    name: page.name,
    route: page.route,
    source: `apps/web/app/${page.module.slice(2)}.tsx`,
    state: page.chatState
      ? `${page.chatState}-recall-with-failed-stop`
      : page.productName === 'spending-request'
        ? 'checking-request'
        : (page.repairState ?? (page.empty ? 'empty' : 'loaded')),
    availability: page.route.startsWith('/chat')
      ? 'owner-chat-route'
      : page.productName === 'spending-request'
        ? 'owner-spending-review-route'
        : page.productName === 'improvements-weekly'
          ? 'owner-weekly-improvements-route'
          : 'retained-product-redirected-by-proxy',
    evidence:
      'Actual source component with synthetic read dependencies; route admission and live account behavior are not exercised.',
    persistenceFixture:
      page.productName === 'memory-read-only'
        ? 'Firestore read-only branch'
        : 'PostgreSQL presentation branch',
  }));
  const { default: LegacyPerson } = await import('./profile/people/[id]/page');
  await expect(LegacyPerson({ params: Promise.resolve({ id: visualId }) })).rejects.toThrow(
    `QA_REDIRECT:/people/${visualId}`,
  );
  manifest.push({
    name: 'legacy-person',
    route: '/profile/people/[id]',
    source: 'apps/web/app/profile/people/[id]/page.tsx',
    availability: 'retained-redirect-only-alias',
    destination: '/people/[id]',
    evidence: 'Redirect source asserted; destination screenshots are person-detail.',
  });
  const pageFiles = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? pageFiles(path.join(folder, entry.name))
        : entry.name === 'page.tsx'
          ? [path.join(folder, entry.name)]
          : [],
    );
  const all = pageFiles(path.resolve(process.cwd(), 'apps/web/app'));
  expect(all).toHaveLength(37);
  const rendered = new Set(
    products.map((entry) => path.resolve('apps/web/app', `${entry.module.slice(2)}.tsx`)),
  );
  const consoleFiles = [
    'page.tsx',
    'settings/page.tsx',
    'security/page.tsx',
    'signin/page.tsx',
    'setup/page.tsx',
    'audit/page.tsx',
    'audit/[id]/page.tsx',
  ];
  const covered = new Set([
    ...rendered,
    ...consoleFiles.map((file) => path.resolve('apps/web/app', file)),
    path.resolve('apps/web/app/profile/people/[id]/page.tsx'),
  ]);
  expect(all.filter((file) => !covered.has(file))).toEqual([]);
  if (directory)
    writeFileSync(
      path.join(directory, 'manifest.json'),
      `${JSON.stringify(
        {
          sourcePageCount: all.length,
          reachableConsolePages: 6,
          reachableChatPages: 3,
          reachableWeeklyImprovementsPages: 1,
          rootRedirect: '/settings',
          retainedProductSourcePages: 25,
          before: process.env.PRODUCT_VISUAL_QA_BEFORE === '1',
          pages: manifest,
        },
        null,
        2,
      )}\n`,
    );
}, 30_000);

// Activity can include asynchronous server components for owner-only reads.
async function renderActivityPage() {
  const { default: Page } = await import('./tasks/page');
  const stream = await renderToReadableStream(await Page({ searchParams: Promise.resolve({}) }));
  await stream.allReady;
  return new Response(stream).text();
}

it('shows verified grouped closure and weekly capacity holds in Activity', async () => {
  state.firestore = true;
  state.path = '/tasks';
  const { getActivityProactivePublications } = await import('@/lib/task-activity');
  vi.mocked(getActivityProactivePublications).mockResolvedValueOnce({
    deliveries: null,
    publishingCosts: null,
    pulsePhoneOutcomes: null,
    morningPhoneOutcomes: null,
    morningSuggestionFeedback: [
      {
        label: 'Booking suggestions',
        saved: 0,
        dismissed: 0,
        unknown: 0,
        useful: 0,
        notUseful: 0,
        voteUnknown: 0,
      },
    ],
    weeklyRenewalCandidates: { produced: 8, capacityHeld: 1 },
    commitmentClosureCandidates: { produced: 2, held: 1, unresolved: 0 },
    catchUpCandidates: {
      candidates: 11,
      saved: 6,
      alreadyReported: 1,
      calendarOverlap: 1,
      sameMailThread: 1,
      digestLimit: 2,
    },
    weekdayRenewalCandidates: { produced: 8, capacityHeld: 1 },
    monthlyRenewalCandidates: {
      produced: 3,
      saved: 2,
      previouslyReported: 1,
      held: { sourceChanged: 1, permission: 0, dailyCap: 0, minGap: 0 },
    },
    weeklyBirthdayShippingCandidates: { produced: 7, capacityHeld: 1 },
    weeklyHolidayShippingCandidates: { produced: 1, capacityHeld: 0 },
    weeklyOnCallCandidates: { produced: 8, capacityHeld: 3 },
    weeklyConflictCandidates: { produced: 4, capacityHeld: 2 },
    weeklyVehicleCandidates: { produced: 3, capacityHeld: 2 },
    weeklySchoolCandidates: {
      'school-day-change': { produced: 5, capacityHeld: 2 },
      'break-coverage': null,
    },
    calendarReconnectCandidates: { produced: 4, saved: 1, duplicate: 2, changed: 1 },
    weeklyReconnectCandidates: {
      produced: 4,
      saved: 3,
      capacityHeld: 1,
      suggestionModelCostMicros: 0,
      feedback: { eligible: 3, rated: 2, useful: 1, dismissed: 1 },
      dispositions: { accepted: 1, snoozed: 1, never: 1 },
    },
  });
  const html = await renderActivityPage();
  expect(html.replaceAll('<!-- -->', '')).toContain('11 candidates · 6 saved in catch-up digests');
  expect(html).not.toContain('Morning Briefing suggestion feedback');
  expect(html).toContain('2 held (digest limit)');
  expect(html).toContain('1 held (matching Calendar change)');
  expect(html.replace(/<!-- -->/g, '').replace(/\s+/g, ' ')).toContain(
    '2 reply groups produced · 1 held (kind turned off)',
  );
  expect(html).toContain('Monthly renewal digest candidates');
  expect(html.replace(/<!-- -->/g, '')).toContain(
    '3 produced · 2 saved · 1 held · 1 source changed',
  );
  expect(html.replaceAll('<!-- -->', '')).toContain('Previously reported · 1 (counted separately)');
  expect(html.replace(/<!-- -->/g, '')).toContain(
    'School closures · 5 produced · 3 saved · 2 held (shared weekly limit)',
  );
  expect(html.replace(/<!-- -->/g, '')).toContain(
    'School break care gaps · No verified counts in the last 24 hours.',
  );
  expect(html).toContain('Weekly Review renewal candidates');
  expect(html).toContain('Weekday T−3 renewal candidates');
  expect(html.replace(/<!-- -->/g, '')).toContain('8 produced · 7 saved · 1 held (section limit)');
  expect(html.replace(/<!-- -->/g, '')).toContain('8 produced · 1 held (review capacity)');
  expect(html).toContain('Weekly holiday shipping');
  expect(html.replace(/<!-- -->/g, '')).toContain('1 eligible · 1 saved · 0 held');
  expect(html).toContain('Weekly on-call shifts');
  expect(html).toContain('Weekly calendar conflicts');
  expect(html.replaceAll('<!-- -->', '')).toContain(
    '4 eligible · 2 saved · 2 held (shared weekly limit)',
  );
  expect(html).toContain('Weekly vehicle maintenance');
  expect(html.replaceAll('<!-- -->', '')).toContain(
    '3 eligible · 1 saved · 2 held (shared weekly limit)',
  );
  expect(html.replace(/<!-- -->/g, '')).toContain(
    '8 eligible · 5 saved · 3 held (shared weekly limit)',
  );
  expect(html.replaceAll('<!-- -->', '')).toContain(
    '4 connections checked · 1 saved · 2 held (duplicate notice) · 1 held (connection changed)',
  );
  expect(html).toContain('Weekly Reconnect candidates');
  expect(html).toContain('Explicit feedback · 2 rated · 1 useful · 1 dismissed this week');
  expect(html).toContain('$0.00 in model costs for creating this saved batch.');
  expect(html.replace(/<!-- -->/g, '')).toContain(
    '4 produced · 3 saved · 1 held (three-person limit)',
  );
  expect(html.replace(/<!-- -->/g, '')).toContain(
    'Latest saved decisions · 1 accepted · 1 snoozed · 1 marked Never',
  );
  expect(html).toContain('Weekly birthday shipping candidates');
  expect(html.replace(/<!-- -->/g, '')).toContain('7 produced · 1 held (section limit)');
});

const unavailablePublications = {
  deliveries: null,
  publishingCosts: null,
  pulsePhoneOutcomes: null,
  morningPhoneOutcomes: null,
  morningSuggestionFeedback: null,
  weeklyRenewalCandidates: null,
  monthlyRenewalCandidates: null,
  weekdayRenewalCandidates: null,
  weeklyBirthdayShippingCandidates: null,
  weeklyHolidayShippingCandidates: null,
  weeklyOnCallCandidates: null,
  weeklyConflictCandidates: null,
  weeklyVehicleCandidates: null,
  weeklySchoolCandidates: null,
  calendarReconnectCandidates: null,
  weeklyReconnectCandidates: null,
  commitmentClosureCandidates: null,
  catchUpCandidates: null,
};

it.each([
  { produced: 0, previouslyReported: 2, expected: '2 (counted separately)' },
  { produced: 1, previouslyReported: 0, expected: '0 (counted separately)' },
  { produced: 1, previouslyReported: null, expected: 'Unavailable' },
])(
  'keeps monthly repeat counts separate in Activity ($expected)',
  async ({ produced, previouslyReported, expected }) => {
    state.firestore = true;
    state.path = '/tasks';
    const { getActivityProactivePublications } = await import('@/lib/task-activity');
    vi.mocked(getActivityProactivePublications).mockResolvedValueOnce({
      ...unavailablePublications,
      monthlyRenewalCandidates: {
        produced,
        saved: produced,
        held: { sourceChanged: 0, permission: 0, dailyCap: 0, minGap: 0 },
        previouslyReported,
      },
    });
    const html = (await renderActivityPage()).replaceAll('<!-- -->', '');
    const monthly = html.split('id="monthly-renewal-candidates"')[1]?.split('</section>')[0];
    expect(html).not.toContain('Weekly vehicle maintenance');
    expect(monthly).toContain(`${produced} produced · ${produced} saved · 0 held`);
    expect(monthly).toContain(`Previously reported · ${expected}`);
    expect(monthly).not.toContain('No verified monthly renewal candidate counts');
  },
);

it.each([
  { counts: null, expected: 'No verified weekly calendar conflict counts in the last 24 hours.' },
  {
    counts: { produced: 2, capacityHeld: 2 },
    expected: '2 eligible · 0 saved · 2 held (shared weekly limit)',
  },
])(
  'distinguishes weekly calendar conflict evidence in Activity ($expected)',
  async ({ counts, expected }) => {
    state.path = '/tasks';
    state.firestore = true;
    const { getActivityProactivePublications } = await import('@/lib/task-activity');
    vi.mocked(getActivityProactivePublications).mockResolvedValueOnce({
      ...unavailablePublications,
      weeklyConflictCandidates: counts,
    });
    const html = (await renderActivityPage()).replaceAll('<!-- -->', '');
    const section = html.split('id="weekly-conflict-candidates"')[1]?.split('</section>')[0];
    expect(section).toContain(expected);
    expect(section).not.toContain(counts ? 'No verified' : '0 saved');
  },
);

it('keeps unavailable Pulse delivery data separate from zero in Activity', async () => {
  state.path = '/tasks';
  state.empty = true;
  state.firestore = false;
  const { getActivityProactivePublications } = await import('@/lib/task-activity');
  vi.mocked(getActivityProactivePublications).mockResolvedValueOnce(unavailablePublications);
  const html = await renderActivityPage();
  expect(html).not.toContain('Monthly renewal digest candidates');
  expect(html).not.toContain('Previously reported ·');
  expect(html).not.toContain('Weekly Review renewal candidates');
  expect(html).not.toContain('Weekday T−3 renewal candidates');
  expect(html).not.toContain('Weekly holiday shipping');
  expect(html).not.toContain('Weekly on-call shifts');
  expect(html).not.toContain('Weekly calendar conflicts');
  expect(html).not.toContain('Weekly vehicle maintenance');
  expect(html).not.toContain('Weekly Review school candidates');
  expect(html).not.toContain('calendar-reconnect-candidates');
  expect(html).not.toContain('Weekly Reconnect candidates');
  expect(html).toContain('Pulse delivery counts are unavailable.');
  expect(html).not.toContain('Morning Briefing suggestion feedback');
  expect(html).toContain('Morning Briefing push results are unavailable.');
  expect(html).not.toContain('0 saved Chat deliveries');
});

it('shows Calendar reconnect publishing separately from provider and delivery costs', async () => {
  state.path = '/tasks';
  state.empty = false;
  state.firestore = true;
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { getActivityProactivePublications } = await import('@/lib/task-activity');
  const key = 'a'.repeat(64);
  const publishingCosts = proactivePublishingCostsView(
    [{ kind: 'calendar-reconnect', momentKey: key, hasSavedNotice: true }],
    [
      {
        kind: 'calendar-reconnect',
        publicationKey: key,
        taskId: 'health-task',
        messageId: 'private-notice',
        cardKeys: [],
        canonicalPublication: true,
        taskDone: true,
        noModelDispatch: true,
        events: [],
        attempts: [],
      },
    ],
  );
  vi.mocked(getActivityProactivePublications).mockResolvedValueOnce({
    ...unavailablePublications,
    deliveries: { delivered: 1, recordOnly: 0, byKind: [] },
    scheduledCoverageUnavailable: false,
    missingPublicationKinds: [],
    publishingCosts,
  });
  const html = (await renderActivityPage()).replaceAll('<!-- -->', '');
  expect(html).toContain(
    'Calendar reconnect notices</th><td>1</td><td>1</td><td>0</td><td>0</td><td>$0.000000</td>',
  );
  expect(html).toContain('Calendar reconnect costs cover the saved notice only');
  expect(html).not.toContain(key);
  expect(html).not.toContain('private-notice');
});

it('shows the school care task once and leaves older cards unpriced in Activity', async () => {
  state.path = '/tasks';
  state.empty = false;
  state.firestore = true;
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { getActivityProactivePublications } = await import('@/lib/task-activity');
  const gap = `break-coverage:${'a'.repeat(64)}`;
  const closure = `school-closure:${'b'.repeat(64)}`;
  const publishingCosts = proactivePublishingCostsView(
    [
      { kind: 'break-coverage', momentKey: gap, hasSavedNotice: true },
      { kind: 'school-day-change', momentKey: closure, hasSavedNotice: true },
      {
        kind: 'school-day-change',
        momentKey: `school-closure:${'c'.repeat(64)}`,
        hasSavedNotice: true,
      },
    ],
    [
      {
        kind: 'school-care-lead',
        publicationKey: 'school-care-lead:schedule:school:2026-11-09T16:00:00.000Z',
        taskId: 'care-task',
        messageId: 'care-message',
        cardKeys: [gap, closure],
        canonicalPublication: true,
        taskDone: true,
        noModelDispatch: true,
        events: [],
        attempts: [],
      },
    ],
  );
  vi.mocked(getActivityProactivePublications).mockResolvedValueOnce({
    ...unavailablePublications,
    deliveries: { delivered: 3, recordOnly: 0, byKind: [] },
    scheduledCoverageUnavailable: false,
    missingPublicationKinds: [],
    publishingCosts,
  });
  const html = (await renderActivityPage()).replaceAll('<!-- -->', '');
  expect(html).toContain(
    'School care briefings</th><td>1</td><td>1</td><td>0</td><td>0</td><td>$0.000000</td>',
  );
  expect(html).toContain(
    'School closure leads</th><td>2</td><td>1</td><td>0</td><td>1</td><td>$0.000000</td>',
  );
  expect(html).toContain('School closure leads · 1 of 2 saved');
  expect(html).toContain('School break coverage · 1 of 1 saved');
  expect(html).toContain('School closure leads</span><span>$0.000000 per card');
  expect(html).toContain('1 of 2 saved cards covered · 1 job');
  expect(html).toContain('Known school care briefing totals');
  expect(html).not.toContain(gap);
});

it('renders proven zero and separately retains curiosity questions without task evidence', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const saved = {
    kind: 'curiosity',
    publicationKey: 'curiosity:recorded',
    messageId: 'recorded',
    taskId: 'scheduled',
    cardKeys: [],
    canonicalPublication: true,
    taskDone: true,
    noModelDispatch: true,
    events: [],
    attempts: [],
  } as const;
  const costs = proactivePublishingCostsView(
    [{ kind: 'curiosity', momentKey: 'curiosity:older', hasSavedNotice: true }],
    [{ ...saved, cardKeys: [], events: [], attempts: [] }],
  );
  const html = renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
    '<!-- -->',
    '',
  );
  expect(html).toContain('Curiosity questions');
  expect(html).toContain('Curiosity questions without task evidence');
  expect(html).toContain('$0.000000');
  expect(html).toContain('1 with no model dispatch');
});

it('shows model-free publishing for only the supported subset of a shared card kind', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const render = (proof: boolean) => {
    const costs = proactivePublishingCostsView(
      [],
      [true, false].map((known, i) => ({
        kind: 'evening-look-ahead' as const,
        publicationKey: 'evening:' + i,
        messageId: 'message:' + i,
        taskId: 'task:' + i,
        canonicalPublication: true,
        taskDone: true,
        noModelDispatch: proof && known,
        cardKeys: ['evening-school-closure:' + i],
        events: [],
        attempts: [],
      })),
    );
    return renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
      '<!-- -->',
      '',
    );
  };
  expect(render(true)).toContain('School closures · 1 of 2 saved');
  expect(render(true)).toContain(
    'School closures</th><td>2</td><td>1</td><td>1</td><td>0</td><td>$0.000000</td>',
  );
  expect(render(false)).toContain(
    'School closures</th><td>2</td><td>0</td><td>2</td><td>0</td><td>—</td>',
  );
  expect(render(false)).not.toContain('Cards published without a model call');
});

it('keeps a billed review whole alongside a verified model-free Pulse card', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const claims = ['free', 'billed', 'older'].map((id) => ({
    kind: 'commitment-due',
    momentKey: 'commitment-due:private-' + id,
    hasSavedNotice: true,
  }));
  const costs = proactivePublishingCostsView(
    claims,
    claims.slice(0, 2).map(({ momentKey, kind }, i) => ({
      kind: 'pulse-execution' as const,
      publicationKey: 'pulse-execution:' + i,
      taskId: 'task:' + i,
      messageId: 'm:' + i,
      cardKeys: [momentKey],
      canonicalPublication: true,
      taskDone: true,
      noModelDispatch: i === 0,
      ...(i === 0 ? { verifiedPulseKind: kind } : {}),
      events:
        i === 0
          ? []
          : [
              {
                id: 'cost',
                reservationId: null,
                usd: '0.003000',
                evidence: { basis: 'provider_reported' as const },
              },
            ],
      attempts: [],
    })),
  );
  const html = renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
    '<!-- -->',
    '',
  );
  expect(html).toContain(
    'Pulse review executions</th><td>2</td><td>2</td><td>0</td><td>0</td><td>$0.001500</td>',
  );
  expect(html).toContain(
    'Commitments due</th><td>3</td><td>1</td><td>1</td><td>1</td><td>$0.000000</td>',
  );
  expect(html).toContain('Commitments due · 1 of 3 saved');
  expect(html).toContain('Known Pulse execution totals · $0.003000 provider-reported');
  expect(html).toContain('Publishing job cost per covered card');
  expect(html).toContain('Commitments due</span><span>$0.001500 per card');
  expect(html).toContain('2 of 3 saved cards covered · 2 jobs');
  expect(html).toContain('Job totals · $0.003000 provider-reported · $0.000000 estimated');
  expect(html).toContain('A job can appear in several rows');
  expect(html).not.toContain('commitment-due:private-');
});

it('separates publishing model costs from Maps and phone delivery', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const costs = proactivePublishingCostsView(
    [],
    [true, false].map((noModelDispatch, i) => ({
      kind: 'leave-by' as const,
      publicationKey: 'leave-by:' + i,
      messageId: 'saved-' + i,
      taskId: null,
      cardKeys: [],
      canonicalPublication: true,
      taskDone: true,
      noModelDispatch,
      events: [],
      attempts: [],
    })),
  );
  const html = renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
    '<!-- -->',
    '',
  );
  expect(html).toContain(
    'Leave-by alerts</th><td>2</td><td>1</td><td>0</td><td>1</td><td>$0.000000',
  );
  expect(html).toContain('1 with no model dispatch');
  expect(html).toContain('Maps and phone delivery are excluded');
});

it('shows recovery model cost separately for verified zero and missing evidence', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const publication = {
    taskId: null,
    cardKeys: [],
    canonicalPublication: true,
    taskDone: true,
    events: [],
    attempts: [],
  };
  const costs = proactivePublishingCostsView(
    [],
    [
      {
        ...publication,
        kind: 'sweep-recovery',
        publicationKey: 'sweep-recovery:1',
        messageId: 'catch-up',
        noModelDispatch: false,
      },
      {
        ...publication,
        kind: 'watchdog-outage',
        publicationKey: 'watchdog-outage:1',
        messageId: 'watchdog',
        noModelDispatch: true,
      },
    ],
  );
  const html = renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
    '<!-- -->',
    '',
  );
  expect(html).toMatch(/Outage catch-up<\/th><td>1<\/td><td>0<\/td><td>0<\/td><td>1<\/td><td>—/u);
  expect(html).toMatch(
    /Watchdog alerts<\/th><td>1<\/td><td>1<\/td><td>0<\/td><td>0<\/td><td>\$0\.000000/u,
  );
  expect(html).toContain('1 with no model dispatch');
});

it('separates card dismissals from votes and unreadable receipts in Activity', async () => {
  state.path = '/tasks';
  state.empty = false;
  state.firestore = true;
  const { getActivityPulseCardRatings } = await import('@/lib/task-activity');
  vi.mocked(getActivityPulseCardRatings).mockResolvedValueOnce([
    { label: 'Synthetic digest', eligible: 3, rated: 2, useful: 1, dismissed: 2 },
    { label: 'Unverified source', eligible: 1, rated: 0, useful: 0, dismissed: null },
  ]);
  const html = (await renderActivityPage()).replaceAll('<!-- -->', '');
  expect(html).toContain('Dismissed in Chat');
  expect(html).toContain(
    'Synthetic digest</th><td>3</td><td>2</td><td>1</td><td>1</td><td>33%</td><td>2</td>',
  );
  expect(html).toContain(
    'Unverified source</th><td>1</td><td>0</td><td>0</td><td>0</td><td>0%</td><td>Unavailable</td>',
  );
});

it('shows Pulse candidate holds separately from saved cards in Activity', async () => {
  state.path = '/tasks';
  state.empty = false;
  state.firestore = true;
  const html = await renderActivityPage();
  expect(html).toContain('No verified on-call shift counts in the last 24 hours.');
  expect(html).toContain(
    'No verified Weekly Review renewal candidate counts in the last 24 hours.',
  );
  expect(html).toContain('No verified monthly renewal candidate counts in the last 24 hours.');
  expect(html).not.toContain('Previously reported ·');
  expect(html).toContain('Pulse candidates');
  expect(html.replaceAll('<!-- -->', '').replace(/<\/?span>/g, '')).toContain(
    'Leave-by alerts · 2 produced · 1 held (Daily Pulse limit)',
  );
  expect(html).toContain('produced');
  expect(html.replaceAll('<!-- -->', '').replace(/<\/?span>/g, '')).toContain(
    'Commitments due · 5 produced · 1 invalid · 2 unresolved · 1 held (Kind turned off)',
  );
  expect(html).not.toContain('Another check may have delivered the card');
  expect(html).toContain('Morning Stack candidates');
  expect(html.replaceAll('<!-- -->', '')).toContain(
    'Delivery expected today · 5 produced · 2 held (prior receipt) · 2 no longer eligible at publication',
  );
  expect(html.replaceAll('<!-- -->', '')).toContain(
    'Morning calendar cards · 8 produced · 1 held (briefing limit)',
  );
  expect(html).toContain('Morning Briefing suggestion candidates');
  expect(html.replaceAll('<!-- -->', '')).toContain(
    'Payment reminder suggestions · 3 produced · 1 no longer eligible at publication',
  );
  expect(html.replaceAll('<!-- -->', '')).toContain(
    'Gift shipping reminders · 8 produced · 2 held (birthday limit of 6) · 1 held (briefing limit) · 1 no longer eligible at publication',
  );
  expect(html.replaceAll('<!-- -->', '')).toContain(
    'Personal news from saved search · 2 produced · 1 held (source authority could not be verified before saving)',
  );
  const text = html.replaceAll('<!-- -->', '');
  expect(text).toContain(
    'Evening commitments · 3 produced · 1 held (section limit) · 1 held (source changed before saving)',
  );
  expect(text).toContain('Vehicle maintenance · 1 delivered');
  expect(text).toContain('Evening travel conflicts · 1 delivered');
  expect(text).toContain('Booking suggestions · 1 delivered');
  expect(text).toContain('Household driving handoffs · 1 produced');
  expect(text).toContain('Birthday gift plans · 1 produced');
  expect(text).toContain('Payment reminder suggestions · 2 delivered');
  expect(text).toContain('Booking cancellation suggestions · 1 delivered');
  expect(text).toContain('Morning Briefing suggestion feedback');
  expect(text).toContain('Suggestions saved in Morning Briefings in the last 24 hours.');
  expect(text).toContain('Dismissing a suggestion leaves its rating unchanged.');
  expect(text).toContain(
    'Booking suggestions</p><p>1 saved · 1 dismissed</p><p>1 useful · 0 not useful</p>',
  );
  expect(text).toContain(
    'Payment reminder suggestions</p><p>2 saved · 1 dismissed · 1 with unverified dismissal status</p><p>0 useful · 1 not useful · 1 with unverified ratings</p>',
  );
  expect(text).toContain(
    'Booking cancellation suggestions</p><p>1 saved · 0 dismissed</p><p>0 useful · 0 not useful</p>',
  );
  expect(text).toContain('Email watch suggestions');
  expect(text).toContain('1 acknowledged by Apple Push · 1 skipped at send time · 1 unknown');
  expect(text).toContain('3 produced · 2 delivered in Chat · 1 dismissed');
  expect(text).toContain('1 useful · 0 not useful · 1 with unverified ratings');
  expect(text).toContain('$0.017000 model cost per priced suggestion');
  expect(text).toContain('1 with unknown model cost');
  expect(html).toContain('Phone alerts held');
  expect(html).toContain('Pulse push results');
  expect(html).toContain('Morning Briefing push results');
  expect(html).toContain('Acknowledged by Apple Push');
  expect(html).toContain('Unknown push outcome');
  expect(text).toContain('1 useful · 0 not useful · Ratings unavailable for 1');
  expect(text).toContain('3 created in Cards · 2 verified Chat notices · 1 dismissed');
  expect(text).toContain(
    '1 held by the daily work limit · 2 held by the model budget · 4 without a settled outcome',
  );
});

it('shows exact generated email card costs alongside unknown historical cards', async () => {
  const { proactivePublishingCostsView } = await vi.importActual<
    typeof import('@assistant/application/tasks')
  >('@assistant/application/tasks');
  const { ProactivePublishingCosts } = await import('./tasks/proactive-publications');
  const group = {
    kind: 'generated-email-card',
    taskId: null,
    messageId: null,
    canonicalPublication: true,
    noModelDispatch: false,
    taskDone: true,
    cardKeys: [],
  } as const;
  const costs = proactivePublishingCostsView(
    [],
    [
      {
        ...group,
        cardKeys: [],
        cardId: 'new-card',
        publicationKey: 'generated-email-card:new-card',
        attempts: [{ id: 'attempt', status: 'reconciled', attemptStartedAt: new Date(visualNow) }],
        events: [
          {
            id: 'event',
            reservationId: 'attempt',
            usd: '0.034000',
            evidence: { basis: 'provider_reported' },
          },
        ],
      },
      {
        ...group,
        cardKeys: [],
        cardId: 'earlier-card',
        publicationKey: 'generated-email-card:earlier-card',
        attempts: [],
        events: [],
      },
    ],
  );
  const html = renderToString(<ProactivePublishingCosts publishingCosts={costs} />).replaceAll(
    '<!-- -->',
    '',
  );
  expect(html).toMatch(
    /Generated email cards<\/th><td>2<\/td><td>1<\/td><td>0<\/td><td>1<\/td><td>\$0\.034000/u,
  );
});

function visualInstallationStore() {
  // Supply the same singleton configured owner to the signed-in browse guards.
  return {
    db: { terminate: async () => {} },
    doc: (_table: string, id: string) => ({ id }),
    collection: () => ({
      limit: () => ({
        get: async () => ({ size: 1, docs: [{ id: visualId, get: () => visualId }] }),
      }),
    }),
  };
}

function visualDocumentsOverview() {
  return {
    documents: state.empty
      ? []
      : [
          {
            id: visualId,
            title: 'Apartment lease',
            mime: 'application/pdf',
            source: 'upload',
            trust: 'owner',
            status: 'ready',
            extractor: 'pdf',
            chunkCount: 12,
            bytes: 42800,
            error: null,
            createdAt: new Date(visualNow),
          },
        ],
    stats: {
      total: state.empty ? 0 : 1,
      ready: state.empty ? 0 : 1,
      chunks: state.empty ? 0 : 12,
      pending: 0,
    },
    primaryConversationId: visualId,
  };
}

function visualImportOverview() {
  return {
    sources: state.empty
      ? []
      : [
          {
            id: visualId,
            source: 'Old work email',
            workspacePath: 'import/work-email.mbox',
            kind: 'email',
            status: 'done',
            itemsTotal: 42,
            itemsProcessed: 42,
            memoriesSaved: 18,
            taskId: visualId,
            error: null,
            updatedAt: new Date(visualNow),
          },
        ],
    quarantineBySource: { 'Old work email': 2 },
    unstartedFiles: state.empty ? [] : [{ name: 'family-notes.txt', dir: false }],
    sourcePagination: { consistency: 'live-keyset', hasMore: false, nextCursor: null },
    filesPagination: { consistency: 'process-snapshot', hasMore: false, nextCursor: null },
    sourceAvailability: { status: 'available', version: 1 },
    filesAvailability: { status: 'available', version: 1 },
  };
}

function visualSkillRows() {
  return (
    state.empty
      ? []
      : [
          {
            id: visualId,
            name: 'Plan a weekend away',
            preconditions: 'When the owner asks for a short family trip.',
            steps:
              'Confirm dates and budget. Offer two places with travel times. Ask before booking.',
            gotchas: 'Leave space for rest and unplanned time.',
            ownerAuthored: true,
            deprecated: false,
            useCount: 3,
            successCount: 2,
            failureCount: 0,
            createdAt: new Date(visualNow),
          },
        ]
  ).map(({ createdAt, ...skill }) => ({ ...skill, updatedAt: createdAt.toISOString() }));
}
