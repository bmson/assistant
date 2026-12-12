import { getPersonDossier, type PersonDossier } from '@assistant/application/people';
import {
  eventDateLabel,
  PERSON_GROUP_LABELS,
  personRelationshipLabel,
} from '@assistant/application/people-presentation';
import type { MemorySnapshot } from '@assistant/application/profile';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleReadRepository,
  firestoreOwnerEditorViewSnapshot,
  readFirestoreOwnerEditorIssuanceContext,
  readOwnerFamilyRejectionReview,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { Handshake, MapPin, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  OwnerEditorContextTrigger,
  OwnerEditorContextualHost,
  type OwnerEditorControlsProps,
} from '@/app/people/owner-editor-controls';
import { PersonAvatar } from '@/app/people/person-avatar';
import { PersonNoteCreator } from '@/app/people/person-note-creator';
import { personNoteRecoveryPartition } from '@/app/people/person-note-recovery-scope';
import { ReconnectCadenceForm } from '@/app/people/reconnect-cadence-form';
import { ConnectionList, RelationshipList } from '@/app/people/relationship-list';
import { BrowseFact } from '@/app/profile/browse-fact';
import type { FactView } from '@/app/profile/fact-row';
import { MemoryNavigation } from '@/app/profile/memory-navigation';
import { requireOwner } from '@/auth';
import { getFirestorePersonDossier } from '@/lib/firestore-people';
import { memoryMapReturnTo, memoryPersonConnectionHref } from '@/lib/memory-editor-context';
import { memoryNoteHref, memoryNoteReturnTo } from '@/lib/memory-note-context';
import { ownerEditorAvailability } from '@/lib/owner-editor-availability';
import { bindSelectedFamilyRemoval } from '@/lib/owner-editor-removal-view';
import { buildOwnerEditorView } from '@/lib/owner-editor-view';
import { readPeopleLastContactLabels } from '@/lib/people-last-contact';
import { savedNoteCreatedLabel, savedNoteValidityLabel } from '@/lib/saved-note-date-display';
import {
  assertPostgresInstallationOwner,
  createPostgresProfilePeopleReadRepository,
  getAgentTimezone,
  getFirestoreInstallationStore,
  getRelationshipCadence,
  readPostgresOwnerEditorViewInputs,
  withPostgresMemoryBrowseRead,
} from '@/lib/server';
import {
  Badge,
  btnSm,
  EmptyState,
  InfoGrid,
  InfoItem,
  MetaLine,
  PageHeader,
  PageShell,
  Panel,
  SectionHeading,
} from '@/lib/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Person' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONNECTION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FACT_LIMIT = 250;

function toFactView(
  memory: MemorySnapshot,
  now: Date,
  subjectLabel: string,
  personId: string,
): FactView {
  return {
    id: memory.id,
    content: memory.content,
    kind: memory.kind,
    domain: memory.domain ?? '',
    confidence: Number(memory.confidence),
    importance: memory.importance,
    ownerConfirmed: memory.ownerConfirmed,
    pinned: memory.pinned,
    organized: memory.lastConsolidatedAt !== null,
    inCard: false,
    aboutOwner: false,
    originTrust: memory.originTrust,
    sourceTaskId: memory.sourceTaskId,
    subjectLabel,
    createdLabel: savedNoteCreatedLabel(memory.createdAt, now),
    validityLabel: savedNoteValidityLabel(memory.validFrom, memory.validUntil),
    noteHref: memoryNoteHref(memory.id, `/people/${personId}`) ?? undefined,
  };
}

/** "birthday" / "anniversary" / the owner's own word for a custom occasion. */
function occasionNoun(kind: string, label: string): string {
  if (kind === 'custom') return label || 'occasion';
  return kind;
}

async function loadPeopleSelf() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') {
    return withPostgresMemoryBrowseRead(async (db) => {
      const ownerId = await assertPostgresInstallationOwner(db);
      return createPostgresProfilePeopleReadRepository(db, ownerId).getOwnerContact();
    });
  }
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const agentId = config.FIRESTORE_AGENT_ID;
  const store = getFirestoreInstallationStore();
  await assertFirestoreInstallationOwner(store, agentId);
  const fence = await readPrivacyErasureFence(store, agentId);
  const self = await new FirestoreProfilePeopleReadRepository(store, agentId).getOwnerContact();
  await assertFirestoreInstallationOwner(store, agentId);
  await assertPrivacyErasureFenceUnchanged(store, agentId, fence);
  return self;
}

async function loadPersonDossier(
  id: string,
  now: Date,
  formSessionScope: string | undefined,
  selectedRelationId: string | null,
): Promise<{
  data: PersonDossier | null;
  editor: OwnerEditorControlsProps | null;
  ownerId: string | null;
}> {
  const config = loadConfig();
  const enabled =
    !config.ASSISTANT_RELEASE_WRITES_PAUSED &&
    !config.RESTORE_REHEARSAL &&
    !(config.PERSISTENCE_DRIVER !== 'firestore' && config.POSTGRES_SOURCE_WRITES_FENCED);
  const editorInput = (data: PersonDossier) => ({
    contactId: id,
    relationIds: [
      ...new Set(
        data.relations
          .map((relation) => relation.id)
          .filter((relationId) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              relationId,
            ),
          ),
      ),
    ],
  });
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return withPostgresMemoryBrowseRead(async (db) => {
      const data = await getPersonDossier(db, id, {
        factLimit: FACT_LIMIT,
        now,
        includeEditingSuggestions: false,
      });
      let editor: OwnerEditorControlsProps | null = null;
      let ownerId: string | null = null;
      if (data && formSessionScope) {
        // Establish the installation owner before the optional issuance/snapshot
        // read. If that bounded read fails, same-owner recovery can remain
        // visible without deriving identity from the dossier or a cached grant.
        ownerId = await assertPostgresInstallationOwner(db);
        try {
          const inputs = await readPostgresOwnerEditorViewInputs(db, editorInput(data));
          if (inputs) {
            ownerId = inputs.ownerId;
          }
          if (inputs && enabled && config.AUTH_SECRET && inputs.context)
            editor = buildOwnerEditorView({
              ...inputs,
              enabled,
              formSessionScope,
              secret: config.AUTH_SECRET,
              displayedContact: data.profile.contact,
              displayedRelationships: data.relations,
            });
        } catch {
          /* Bounded editor read failure does not erase a valid dossier. */
        }
      }
      return { data, editor, ownerId };
    });
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const store = getFirestoreInstallationStore();
  await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID);
  const ownerId = config.FIRESTORE_AGENT_ID;
  const fence = await readPrivacyErasureFence(store, config.FIRESTORE_AGENT_ID);
  const data = await getFirestorePersonDossier(store, config.FIRESTORE_AGENT_ID, id, {
    factLimit: FACT_LIMIT,
    now,
    includeEditingSuggestions: false,
  });
  let editor: OwnerEditorControlsProps | null = null;
  if (data && enabled && formSessionScope && config.AUTH_SECRET) {
    try {
      const context = await readFirestoreOwnerEditorIssuanceContext(
        store,
        config.FIRESTORE_AGENT_ID,
      );
      if (context) {
        const snapshot = await firestoreOwnerEditorViewSnapshot(
          store,
          config.FIRESTORE_AGENT_ID,
          editorInput(data),
        );
        editor = buildOwnerEditorView({
          enabled,
          removalEnabled: true,
          context,
          snapshot,
          formSessionScope,
          secret: config.AUTH_SECRET,
          displayedContact: data.profile.contact,
          displayedRelationships: data.relations,
        });
        editor = await bindSelectedFamilyRemoval({
          editor,
          selectedRelationId,
          secret: config.AUTH_SECRET,
          review: (scope, eligibility) =>
            readOwnerFamilyRejectionReview({
              store,
              ownerId,
              relationId: eligibility.relationId,
              scope,
              expectedFamilyScopeRevision: eligibility.revision,
              familyFields: eligibility.original,
            }),
        });
      }
    } catch {
      /* Unsupported/malformed/capped editor snapshot stays read-only. */
    }
  }
  await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID);
  await assertPrivacyErasureFenceUnchanged(store, config.FIRESTORE_AGENT_ID, fence);
  return { data, editor, ownerId };
}

export default async function PersonPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{
    q?: string;
    returnTo?: string;
    connectionId?: string;
    addNote?: string;
    self?: string;
  }>;
}) {
  const session = await requireOwner();
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();

  const search = await searchParams;
  if (search?.self === '1') {
    const self = await loadPeopleSelf().catch(() => null);
    if (self?.id !== id) notFound();
    return (
      <PageShell size="reading">
        <PageHeader back={{ href: '/people', label: 'People' }} title={self.name} />
        <MemoryNavigation current="people" />
        <div className="mt-4 flex items-center gap-4">
          <PersonAvatar name={self.name} size="lg" />
          <Badge tone="muted">You</Badge>
        </div>
      </PageShell>
    );
  }
  const rawQuery = search?.q;
  const mapReturnTo = memoryMapReturnTo(search?.returnTo);
  const noteReturnTo = search?.addNote === '1' ? memoryNoteReturnTo(search?.returnTo) : null;
  const query = (typeof rawQuery === 'string' ? rawQuery : '').trim().slice(0, 120);
  const rawConnectionId = search?.connectionId;
  const requestedConnectionId =
    typeof rawConnectionId === 'string' && CONNECTION_UUID_RE.test(rawConnectionId)
      ? rawConnectionId.toLowerCase()
      : null;
  const notePickerParams = [
    query ? `q=${encodeURIComponent(query)}` : '',
    search?.addNote === '1' ? 'addNote=1' : '',
    noteReturnTo ? `returnTo=${encodeURIComponent(noteReturnTo)}` : '',
  ]
    .filter(Boolean)
    .join('&');
  const peopleBack = `/people${notePickerParams ? `?${notePickerParams}` : ''}`;
  const backHref = mapReturnTo ?? peopleBack;
  const retryBase = `/people/${id}${mapReturnTo ? `?returnTo=${encodeURIComponent(mapReturnTo)}` : notePickerParams ? `?${notePickerParams}` : ''}`;
  const retryHref = requestedConnectionId
    ? `${retryBase}${retryBase.includes('?') ? '&' : '?'}connectionId=${requestedConnectionId}#person-connection-${requestedConnectionId}`
    : retryBase;
  const now = new Date();
  let dossier: PersonDossier | null;
  let editor: OwnerEditorControlsProps | null = null;
  let ownerId: string | null = null;
  try {
    const loaded = await loadPersonDossier(
      id,
      now,
      session.formSessionScope,
      requestedConnectionId,
    );
    dossier = loaded.data;
    editor = loaded.editor;
    ownerId = loaded.ownerId;
  } catch {
    return (
      <PageShell size="reading">
        <PageHeader
          back={{
            href: backHref,
            label: mapReturnTo
              ? mapReturnTo.includes('view=connections')
                ? 'Connections'
                : 'Memory map'
              : 'People',
          }}
          title="Person unavailable"
        />
        <p role="alert" className="mt-4 text-muted">
          Could not load this view. Your search is preserved.
        </p>
        <Link href={retryHref} className="mt-4 inline-block underline">
          Try again
        </Link>
      </PageShell>
    );
  }
  if (!dossier)
    return (
      <PageShell size="reading">
        <PageHeader back={{ href: backHref, label: 'People' }} title="Person unavailable" />
        <p className="mt-4 text-sm text-muted">
          This person is no longer available in this view. If a deletion result could not be
          confirmed, open People to check that same request.
        </p>
        <Link
          href={peopleBack}
          className="mt-4 inline-flex min-h-11 items-center text-accent underline"
        >
          Open People
        </Link>
      </PageShell>
    );

  const { profile, location, origins, relations, connections, events } = dossier;
  const { contact, facts, totalFacts, occasions } = profile;
  const cadence =
    contact.trust !== 'owner' && search?.addNote !== '1'
      ? await Promise.resolve()
          .then(() => getRelationshipCadence())
          .then((repo) => repo.getPersonSettings(contact.id, now))
          .catch(() => null)
      : null;
  const encounterTimeZone =
    cadence?.encounter || cadence?.textReceipt
      ? await getAgentTimezone().catch(() => undefined)
      : undefined;
  const selectedRelation = requestedConnectionId
    ? relations.find((relation) => relation.id.toLowerCase() === requestedConnectionId)
    : undefined;
  const selectedNonPersonConnection =
    !selectedRelation && requestedConnectionId
      ? connections.find((connection) => connection.id.toLowerCase() === requestedConnectionId)
      : undefined;
  const selectedConnectionId = (selectedRelation ?? selectedNonPersonConnection)?.id.toLowerCase();
  const unavailableConnectionSelection =
    rawConnectionId !== undefined && !selectedRelation && !selectedNonPersonConnection;
  const detailEditingAvailable = Boolean(
    editor?.identity?.grant || editor?.family?.grant || editor?.corrections?.length,
  );
  const editorAvailability = ownerEditorAvailability({
    formSessionScope: session.formSessionScope,
    editorAvailable: detailEditingAvailable,
    currentPath: `/people/${id}`,
  });
  const lastContact =
    cadence?.saved || cadence?.encounter || cadence?.textReceipt?.confirmed
      ? (await readPeopleLastContactLabels(now)).get(contact.id)
      : null;
  const groupLabel = dossier.group === 'other' ? null : PERSON_GROUP_LABELS[dossier.group];

  const currentPersonNoteSnapshot = {
    contactId: contact.id,
    name: contact.name,
    trust: contact.trust,
    revision: contact.identityRevision ?? '',
  };
  const recoveryPartition = personNoteRecoveryPartition({
    authSecret: loadConfig().AUTH_SECRET,
    ownerEmail: session.user.email,
    ownerId,
    formSessionScope: session.formSessionScope,
    persistenceDriver: loadConfig().PERSISTENCE_DRIVER,
    workspaceId: loadConfig().ASSISTANT_WORKSPACE_ID,
    databaseUrl: loadConfig().DATABASE_URL,
    firestoreProject: loadConfig().GCP_PROJECT,
    firestoreDatabaseId: loadConfig().FIRESTORE_DATABASE_ID,
  });
  const recoverySession =
    recoveryPartition && ownerId && session.formSessionScope
      ? { ownerId, formSessionScope: session.formSessionScope }
      : null;

  return (
    <PageShell size="reading">
      <PageHeader
        back={{
          href: backHref,
          label: mapReturnTo
            ? mapReturnTo.includes('view=connections')
              ? 'Connections'
              : 'Memory map'
            : 'People',
        }}
        title={contact.name}
      />
      <MemoryNavigation current="people" />

      {/* The identity line: who they are to you, where they are, when you last
            spoke. Every segment is dropped when its source is empty, so this
            never renders a dangling separator or an empty claim. */}
      <div className="mt-4 flex min-w-0 items-start gap-4">
        <PersonAvatar name={contact.name} size="lg" />
        <div className="min-w-0 flex-1">
          <MetaLine
            segments={[
              `Relationship to you: ${personRelationshipLabel(contact) || 'not recorded'}`,
              location ? (
                <>
                  <MapPin className="size-3.5" aria-hidden="true" />
                  {location}
                </>
              ) : null,
              lastContact ?? null,
            ]}
            className="text-sm"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {groupLabel ? <Badge tone="muted">{groupLabel}</Badge> : null}
            {contact.trust === 'unknown' ? (
              <Badge
                tone="amber"
                size="xs"
                title="Content from this person is treated as untrusted."
              >
                Unverified
              </Badge>
            ) : null}
          </div>
        </div>
      </div>

      {search?.addNote === '1' ? (
        <PersonNoteCreator
          key={recoveryPartition ?? 'unverified-person-note-scope'}
          session={recoverySession}
          snapshot={editor?.personNoteCreate?.snapshot ?? currentPersonNoteSnapshot}
          grant={recoverySession ? (editor?.personNoteCreate?.grant ?? null) : null}
          unavailableHref={peopleBack}
          returnTo={noteReturnTo}
          recoveryPartition={recoveryPartition}
        />
      ) : null}
      {cadence ? (
        <ReconnectCadenceForm
          key={contact.id}
          personId={contact.id}
          {...cadence}
          timeZone={encounterTimeZone}
        />
      ) : null}
      <OwnerEditorContextualHost editor={editor ? { ...editor, personReturnTo: backHref } : null}>
        <div className="mt-4 flex flex-wrap gap-2">
          <OwnerEditorContextTrigger entry="identity" />
          <OwnerEditorContextTrigger entry={editor?.family ? 'family' : 'create'} />
        </div>
        {!detailEditingAvailable && contact.trust !== 'owner' ? (
          <p className="mt-3 text-sm text-muted">
            {editorAvailability.kind === 'available'
              ? 'Changes are unavailable in this view.'
              : editorAvailability.message}
          </p>
        ) : null}
        {contact.aliases.length ? (
          <p className="mt-3 break-words text-sm text-muted">
            Also known as {contact.aliases.join(', ')}
          </p>
        ) : null}
        {/* Relationships to other people — the section this page exists for, so
            it is on the page rather than behind a disclosure, and adding one
            happens here instead of sending the owner to the knowledge graph to
            look this person up again. */}
        <section id="person-connections" tabIndex={-1} className="mt-8">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <SectionHeading title="Connections" count={relations.length} />
          </div>
          <p className="mt-2 text-sm text-muted">
            {editor?.family && loadConfig().PERSISTENCE_DRIVER === 'firestore'
              ? 'Edit a connection below, or review it before removing it. Both people and the saved source note stay saved.'
              : 'Connections supported by saved notes are shown below.'}
          </p>
          {unavailableConnectionSelection ? (
            <p role="status" className="mt-2 text-sm text-muted">
              The selected connection is unavailable in this view. Return to Connections and refresh
              the list to choose a current connection.
            </p>
          ) : null}
          {relations.length === 0 ? (
            <EmptyState>
              {editor?.family
                ? 'No connections are recorded yet. Choose Add connection to connect this person with someone else.'
                : 'No connections to other people are recorded yet.'}
            </EmptyState>
          ) : (
            <RelationshipList
              relations={relations}
              now={now}
              peopleQuery={query}
              returnTo={mapReturnTo ?? ''}
              selectedRelationId={selectedRelation?.id.toLowerCase()}
              editControls={
                editor
                  ? Object.fromEntries(
                      (editor.corrections ?? []).map((correction) => [
                        correction.eligibility.relationId,
                        <div
                          key={correction.eligibility.relationId}
                          className="flex flex-wrap gap-2"
                        >
                          <OwnerEditorContextTrigger
                            entry={{ correction: correction.eligibility.relationId }}
                          />
                          {(editor.removals ?? []).some(
                            (entry) =>
                              entry.eligibility.relationId === correction.eligibility.relationId,
                          ) ? (
                            <OwnerEditorContextTrigger
                              entry={{ removal: correction.eligibility.relationId }}
                            />
                          ) : loadConfig().PERSISTENCE_DRIVER === 'firestore' ? (
                            requestedConnectionId === correction.eligibility.relationId ? (
                              <span className="text-xs text-muted">
                                Removal could not be reviewed. Refresh the saved details to try
                                again.
                              </span>
                            ) : (
                              <Link
                                className={btnSm.outline}
                                href={
                                  memoryPersonConnectionHref(
                                    id,
                                    correction.eligibility.relationId,
                                    mapReturnTo ?? '',
                                  ) ?? `/people/${id}`
                                }
                              >
                                Review removal…
                              </Link>
                            )
                          ) : null}
                        </div>,
                      ]),
                    )
                  : undefined
              }
              readOnlyReasons={Object.fromEntries(
                relations
                  .filter(
                    (relation) =>
                      !(editor?.corrections ?? []).some(
                        (item) => item.eligibility.relationId === relation.id,
                      ),
                  )
                  .map((relation) => {
                    const reason = editor?.readOnlyCorrections?.find(
                      (item) => item.relationId === relation.id,
                    );
                    return [
                      relation.id,
                      {
                        reason:
                          reason?.reason ?? (editor ? 'source_unverified' : 'editing_unavailable'),
                        sourceMemoryId: reason?.sourceMemoryId ?? relation.sourceMemoryId,
                      },
                    ];
                  }),
              )}
            />
          )}
        </section>

        {origins.length > 0 ? (
          <Panel className="mt-6">
            <InfoGrid columns={1}>
              <InfoItem label="How you met">
                <span className="flex items-start gap-2">
                  <Handshake className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden="true" />
                  <span>
                    {origins.map((origin) => (
                      <span key={origin.id} className="block">
                        {origin.sentence}
                      </span>
                    ))}
                  </span>
                </span>
              </InfoItem>
            </InfoGrid>
          </Panel>
        ) : null}

        {occasions.length ? (
          <section id="important-dates" className="mt-6">
            <SectionHeading title="Saved dates" />
            <ul className="mt-3 space-y-2">
              {occasions.map((occasion) => (
                <li key={occasion.id} className="rounded-xl bg-raised p-3 text-sm">
                  <span className="font-medium">{occasion.label || occasion.kind}</span> ·{' '}
                  {occasion.month}/{occasion.day}
                  {occasion.year ? `/${occasion.year}` : ''}
                  {occasion.quarantined ? ' · Unreviewed' : ''}
                  {occasion.notes ? <p className="mt-1 text-muted">{occasion.notes}</p> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {dossier.entityId ? (
          <p className="mt-6">
            <Link
              className="text-sm text-accent underline"
              href={`/profile/knowledge?view=map&entity=${encodeURIComponent(dossier.entityId)}`}
            >
              Browse this person’s connections
            </Link>
          </p>
        ) : null}

        {/* Everything else the graph knows: employers, places, events. */}
        {connections.length > 0 ? (
          <section className="mt-8">
            <SectionHeading title="Also connected" count={connections.length} />
            <ConnectionList
              connections={connections}
              now={now}
              selectedConnectionId={selectedNonPersonConnection ? selectedConnectionId : undefined}
            />
          </section>
        ) : null}

        {/* What happened, most recent first. */}
        <section className="mt-8">
          <SectionHeading title="Recently" count={events.length} />
          {events.length === 0 ? (
            <EmptyState>
              Nothing has been recorded about time spent with {contact.name}. Mention it in a
              conversation and the assistant will note it here.
            </EmptyState>
          ) : (
            <>
              <ol className="mt-3 flex flex-col gap-2">
                {events.map((event) => (
                  <li
                    key={event.id}
                    className="flex min-w-0 gap-3 rounded-xl bg-raised p-3.5 ring-1 ring-edge/60"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-accent/10 text-accent"
                    >
                      <Sparkles className="size-3.5" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm leading-6 text-pretty text-strong">{event.content}</p>
                      <MetaLine
                        segments={[
                          eventDateLabel(event.occurredAt, now),
                          // A row dated only by when the assistant wrote it must
                          // not be read as the date the thing happened.
                          event.dateIsRecordTime ? 'as recorded' : null,
                          event.originTrust === 'owner' ? null : `from ${event.originTrust}`,
                        ]}
                      />
                    </div>
                  </li>
                ))}
              </ol>
              <p className="mt-2 text-xs text-muted">
                What happened is kept for 90 days; lasting details are saved as facts below.
              </p>
            </>
          )}
        </section>

        {/* A reminder strip, but only ever backed by a real occasion inside its
            own lead window — the same one that reaches the morning brief. */}
        {dossier.upcomingOccasion ? (
          <section className="mt-6 rounded-2xl border border-accent/25 bg-accent/[0.06] p-4">
            <p className="text-sm font-semibold text-strong">
              {contact.name.split(' ')[0]}’s{' '}
              {occasionNoun(dossier.upcomingOccasion.kind, dossier.upcomingOccasion.label)}{' '}
              {dossier.upcomingOccasion.daysUntil === 0
                ? 'is today'
                : dossier.upcomingOccasion.daysUntil === 1
                  ? 'is tomorrow'
                  : `is in ${dossier.upcomingOccasion.daysUntil} days`}
            </p>
            <p className="mt-0.5 text-xs text-muted">Saved upcoming occasion.</p>
          </section>
        ) : null}

        {/* Saved facts: durable knowledge, as distinct from what happened. */}
        <section className="mt-8">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <SectionHeading title="Saved facts" count={totalFacts} />
          </div>
          {totalFacts > FACT_LIMIT ? (
            <p className="mt-1 text-xs text-muted">
              Showing the {FACT_LIMIT} most relevant facts to keep this page quick to open.
            </p>
          ) : null}
          {facts.length === 0 ? (
            <EmptyState>No facts are saved about {contact.name} yet.</EmptyState>
          ) : (
            <div className="mt-3 flex flex-col gap-2">
              {facts.map((fact) => (
                <BrowseFact key={fact.id} fact={toFactView(fact, now, contact.name, id)} />
              ))}
            </div>
          )}
        </section>
        <section className="mt-8 border-t border-edge pt-5" aria-label="Delete person">
          <OwnerEditorContextTrigger entry="remove-person" />
          {!editor?.personRemoval ? (
            <p className="text-sm text-muted">
              {contact.trust === 'owner'
                ? 'Your own profile cannot be deleted here.'
                : (editor?.personRemovalUnavailableReason ??
                  'Deletion is unavailable in this view. Refresh the saved details before trying again.')}
            </p>
          ) : null}
        </section>
      </OwnerEditorContextualHost>
    </PageShell>
  );
}
