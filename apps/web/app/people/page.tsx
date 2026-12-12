import {
  listPeopleDirectory,
  matchesPersonSearch,
  type PersonSummary,
} from '@assistant/application/people';
import {
  birthdayLabel,
  PERSON_GROUP_LABELS,
  PERSON_GROUPS,
  type PersonGroup,
  personRelationshipLabel,
} from '@assistant/application/people-presentation';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleReadRepository,
  readFirestoreOwnerEditorIssuanceContext,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { CalendarDays, MapPin, Search } from 'lucide-react';
import Link from 'next/link';
import {
  OwnerEditorControls,
  type OwnerEditorControlsProps,
} from '@/app/people/owner-editor-controls';
import { PersonAvatar } from '@/app/people/person-avatar';
import { WeeklyReconnect } from '@/app/people/weekly-reconnect';
import { MemoryNavigation } from '@/app/profile/memory-navigation';
import { requireOwner } from '@/auth';
import { listFirestorePeopleDirectory } from '@/lib/firestore-people';
import { memoryNoteReturnTo } from '@/lib/memory-note-context';
import { ownerEditorAvailability } from '@/lib/owner-editor-availability';
import { buildOwnerEditorView } from '@/lib/owner-editor-view';
import { readPeopleLastContactLabels } from '@/lib/people-last-contact';
import {
  assertPostgresInstallationOwner,
  createPostgresProfilePeopleReadRepository,
  getFirestoreInstallationStore,
  getRelationshipCadence,
  readPostgresOwnerEditorViewInputs,
  withPostgresMemoryBrowseRead,
} from '@/lib/server';
import {
  Badge,
  btn,
  EmptyState,
  inputClass,
  MetaLine,
  PageHeader,
  PageShell,
  SectionHeading,
} from '@/lib/ui';
import { FamilyOccasionReview } from './family-occasion-review';

export const metadata = { title: 'People' };
export const dynamic = 'force-dynamic';

/** Soonest-first, so an upcoming birthday is visible without opening anyone. */
const BIRTHDAY_HORIZON_DAYS = 30;

async function loadPeopleDirectory(
  now: Date,
  formSessionScope: string | undefined,
): Promise<{
  data: PersonSummary[];
  self: { id: string; name: string } | null;
  editor: OwnerEditorControlsProps | null;
}> {
  const config = loadConfig();
  const enabled =
    !config.ASSISTANT_RELEASE_WRITES_PAUSED &&
    !config.RESTORE_REHEARSAL &&
    !(config.PERSISTENCE_DRIVER !== 'firestore' && config.POSTGRES_SOURCE_WRITES_FENCED);
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    return withPostgresMemoryBrowseRead(async (db) => {
      const ownerId = await assertPostgresInstallationOwner(db);
      const data = await listPeopleDirectory(db, { now, browseOnly: true });
      // A failed PostgreSQL statement aborts the leased transaction unless the
      // optional lookup is rolled back to a savepoint before the final fence check.
      const self = await db
        .transaction((tx) =>
          createPostgresProfilePeopleReadRepository(
            tx as unknown as typeof db,
            ownerId,
          ).getOwnerContact(),
        )
        .catch(() => null);
      let editor: OwnerEditorControlsProps | null = null;
      if (enabled && formSessionScope && config.AUTH_SECRET) {
        try {
          const inputs = await readPostgresOwnerEditorViewInputs(db, {});
          if (inputs)
            editor = buildOwnerEditorView({
              ...inputs,
              enabled,
              formSessionScope,
              secret: config.AUTH_SECRET,
            });
        } catch {
          /* Editor availability never substitutes an empty browse result. */
        }
      }
      return { data, self, editor };
    });
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const store = getFirestoreInstallationStore();
  await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID);
  const fence = await readPrivacyErasureFence(store, config.FIRESTORE_AGENT_ID);
  const [data, self] = await Promise.all([
    listFirestorePeopleDirectory(store, config.FIRESTORE_AGENT_ID, now),
    new FirestoreProfilePeopleReadRepository(store, config.FIRESTORE_AGENT_ID)
      .getOwnerContact()
      .catch(() => null),
  ]);
  let editor: OwnerEditorControlsProps | null = null;
  if (enabled && formSessionScope && config.AUTH_SECRET) {
    try {
      const context = await readFirestoreOwnerEditorIssuanceContext(
        store,
        config.FIRESTORE_AGENT_ID,
      );
      editor = buildOwnerEditorView({
        enabled,
        context,
        snapshot: { ownerId: config.FIRESTORE_AGENT_ID },
        formSessionScope,
        secret: config.AUTH_SECRET,
      });
    } catch {
      /* Keep the valid fenced directory usable when issuance is unavailable. */
    }
  }
  await assertFirestoreInstallationOwner(store, config.FIRESTORE_AGENT_ID);
  await assertPrivacyErasureFenceUnchanged(store, config.FIRESTORE_AGENT_ID, fence);
  return { data, self, editor };
}

export default async function PeoplePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await requireOwner();
  const { q, addNote, returnTo: rawNoteReturnTo } = await searchParams;
  const addingPersonNote = addNote === '1';
  const noteReturnTo = addingPersonNote ? memoryNoteReturnTo(rawNoteReturnTo) : null;
  const query = (typeof q === 'string' ? q : '').trim().slice(0, 120);
  const personHref = (id: string) => {
    const params = [
      query ? `q=${encodeURIComponent(query)}` : '',
      addingPersonNote ? 'addNote=1' : '',
      noteReturnTo ? `returnTo=${encodeURIComponent(noteReturnTo)}` : '',
    ]
      .filter(Boolean)
      .join('&');
    return `/people/${id}${params ? `?${params}` : ''}`;
  };

  const now = new Date();
  let everyone: PersonSummary[];
  let self: Awaited<ReturnType<typeof loadPeopleDirectory>>['self'];
  let editor: OwnerEditorControlsProps | null = null;
  try {
    const loaded = await loadPeopleDirectory(now, session.formSessionScope);
    everyone = loaded.data;
    self = loaded.self;
    editor = loaded.editor;
  } catch {
    return (
      <PageShell size="reading">
        <PageHeader back={{ href: '/profile', label: 'Memory' }} title="People" />
        <p role="alert" className="mt-4 text-muted">
          Could not load this view. Your search is preserved.
        </p>
        <Link
          href={`/people${query ? `?q=${encodeURIComponent(query)}` : ''}`}
          className={btn.outline}
        >
          Try again
        </Link>
      </PageShell>
    );
  }
  const reconnect =
    addingPersonNote || query
      ? null
      : await Promise.resolve()
          .then(() => getRelationshipCadence())
          .then((repo) => repo.readWeekly(now))
          .catch(() => null);
  const contactLabels = addingPersonNote ? null : await readPeopleLastContactLabels(now);
  const selfEntry =
    self &&
    !addingPersonNote &&
    (!query ||
      query.toLowerCase() === 'you' ||
      self.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
      ? self
      : null;
  const people = everyone.filter((person) => matchesPersonSearch(person, query));

  const shownCount = people.length + (selfEntry ? 1 : 0);
  const byGroup = PERSON_GROUPS.map((group) => ({
    group,
    people: people.filter((person) => person.group === group),
  })).filter((section) => section.people.length > 0);

  const upcoming = everyone
    .filter((person) => person.birthday && person.birthday.daysUntil <= BIRTHDAY_HORIZON_DAYS)
    .sort((a, b) => (a.birthday?.daysUntil ?? 0) - (b.birthday?.daysUntil ?? 0));
  const editorAvailability = ownerEditorAvailability({
    formSessionScope: session.formSessionScope,
    editorAvailable: Boolean(editor?.createGrant),
    currentPath: '/people',
  });

  return (
    <PageShell size="reading">
      <PageHeader
        back={{ href: '/profile', label: 'Memory' }}
        title="People"
        intro="Find a person to edit their details and manage their connections."
      />
      <MemoryNavigation current="people" />
      {!addingPersonNote && !query ? <WeeklyReconnect initial={reconnect} /> : null}
      {!addingPersonNote ? <FamilyOccasionReview /> : null}

      {addingPersonNote ? (
        <p
          role="status"
          className="mt-4 rounded-xl border border-edge bg-raised p-4 text-sm text-muted"
        >
          Choose an existing person. The note will be saved about that person.
        </p>
      ) : null}

      <section className="mt-8">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <SectionHeading
            title={query ? `Matching “${query}”` : 'People in this view'}
            count={shownCount}
            hint={`${shownCount} shown in this view`}
          />
          {editor ? <OwnerEditorControls {...editor} /> : null}
        </div>

        {editor?.createGrant ? (
          <p className="mt-3 text-sm text-muted">
            Add people here, then open a person to connect them with someone else.
          </p>
        ) : editorAvailability.kind === 'sign_in_again' ? (
          <p role="status" className="mt-3 text-sm text-muted">
            {editorAvailability.message}
          </p>
        ) : (
          <p className="mt-3 text-sm text-muted">
            Changes are unavailable in this view. You can still browse saved people and connections.
          </p>
        )}

        {/* A GET form, so a search is a URL the owner can bookmark or share
            with themselves, and the page stays a server component. */}
        <form method="get" className="mt-4 flex min-w-0 flex-wrap items-center gap-2">
          {addingPersonNote ? <input type="hidden" name="addNote" value="1" /> : null}
          {noteReturnTo ? <input type="hidden" name="returnTo" value={noteReturnTo} /> : null}
          <label htmlFor="people-search" className="sr-only">
            Search people
          </label>
          <span className="relative min-w-0 flex-1 basis-48">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="people-search"
              name="q"
              maxLength={120}
              defaultValue={query}
              placeholder="Name, relationship, or place"
              className={`${inputClass} w-full pl-9`}
            />
          </span>
          <button type="submit" className={btn.outline}>
            Search
          </button>
          {query ? (
            <Link
              href={
                addingPersonNote
                  ? `/people?addNote=1${noteReturnTo ? `&returnTo=${encodeURIComponent(noteReturnTo)}` : ''}`
                  : '/people'
              }
              className={btn.outline}
            >
              Clear
            </Link>
          ) : null}
        </form>

        {selfEntry ? (
          <Link
            href={`/people/${encodeURIComponent(selfEntry.id)}?self=1`}
            prefetch={false}
            className="mobile-touch-target mt-6 flex min-w-0 items-center gap-3 rounded-xl bg-raised p-3.5 ring-1 ring-edge/60 motion-safe:transition-colors hover:bg-sunken/50"
          >
            <PersonAvatar name={selfEntry.name} />
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-strong">
                {selfEntry.name}
              </span>
              <span className="block text-sm text-muted">You</span>
            </span>
          </Link>
        ) : null}

        {everyone.length === 0 && !selfEntry ? (
          <EmptyState>
            {editor?.createGrant
              ? 'No people are available in this view yet. Add a person to start recording their connections.'
              : 'No people are available in this view yet.'}
          </EmptyState>
        ) : people.length === 0 && !selfEntry ? (
          <EmptyState>No people match “{query}” in this view.</EmptyState>
        ) : people.length > 0 ? (
          <div className="mt-6 flex flex-col gap-8">
            {byGroup.map((section) => (
              <div key={section.group}>
                <SectionHeading
                  title={PERSON_GROUP_LABELS[section.group as PersonGroup]}
                  count={section.people.length}
                />
                <ul className="mt-3 flex flex-col gap-2">
                  {section.people.map((person) => (
                    <li key={person.id}>
                      <Link
                        href={personHref(person.id)}
                        className="mobile-touch-target flex min-w-0 items-center gap-3 rounded-xl bg-raised p-3.5 ring-1 ring-edge/60 motion-safe:transition-colors hover:bg-sunken/50"
                      >
                        <PersonAvatar name={person.name} />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-sm font-medium text-strong">
                              {person.name}
                            </span>
                            {person.trust === 'unknown' ? (
                              <Badge
                                tone="amber"
                                size="xs"
                                title="The assistant doesn't know who this is yet. Saving a relationship marks them as known."
                              >
                                Unverified
                              </Badge>
                            ) : null}
                          </span>
                          <MetaLine
                            segments={[
                              `Relationship to you: ${personRelationshipLabel(person) || 'not recorded'}`,
                              person.location ? (
                                <>
                                  <MapPin className="size-3" aria-hidden="true" />
                                  {person.location}
                                </>
                              ) : null,
                              contactLabels?.get(person.id) ?? null,
                              person.birthday ? birthdayLabel(person.birthday, now) : null,
                            ]}
                          />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : null}
      </section>
      {/* Upcoming dates follow the people management controls. */}
      {upcoming.length > 0 && !query ? (
        <section className="mt-6">
          <SectionHeading title="Coming up in this view" count={upcoming.length} />
          <ul className="mt-3 flex flex-col gap-2">
            {upcoming.map((person) => (
              <li key={person.id}>
                <Link
                  href={personHref(person.id)}
                  className="mobile-touch-target flex min-w-0 items-center gap-3 rounded-xl border border-accent/25 bg-accent/[0.06] p-3.5 motion-safe:transition-colors hover:bg-accent/10"
                >
                  <CalendarDays className="size-4 shrink-0 text-accent" aria-hidden="true" />
                  <span className="min-w-0 flex-1 text-sm text-strong">
                    <span className="font-medium">{person.name}</span>
                    {person.birthday ? ` · ${birthdayLabel(person.birthday, now)}` : null}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </PageShell>
  );
}
