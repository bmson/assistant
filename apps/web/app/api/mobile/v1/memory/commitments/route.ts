import { commitmentReminderDecision } from '@assistant/application/commitments';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  FirestoreCommitmentMutationRepository,
  FirestoreOwnerContextRepository,
  FirestoreProfilePeopleReadRepository,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  createPostgresOwnerContextRepository,
  createPostgresProfilePeopleReadRepository,
  getApplication,
  getCommitmentReminderService,
  getDb,
  getFirestoreInstallationStore,
  getRelationshipCadence,
  postgresPrivacyObservationFence,
  setPostgresCommitmentPerson,
} from '@/lib/server';
import {
  authenticateMobileBearer,
  authenticateMobileOwner,
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
  resolveMobileOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const ACTIONS = 'resolve, resolve-reminder, snooze, snooze-reminder, dismiss, correct, or reopen';
/** Matches the web hub's snooze: one day, chosen by the action rather than the caller. */
const SNOOZE_MS = 24 * 3600 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PERSON_ITEMS_LIMIT = 30;

async function readPersonReconnect(ownerId: string, personId: string, now: Date) {
  try {
    const repository = await getRelationshipCadence(ownerId);
    const view = await repository.readWeekly(now);
    if (view.enabled && !view.available) return { state: 'unavailable' } as const;
    const suggestion =
      view.available && view.enabled
        ? view.suggestions.find((row) => row.personId === personId && row.actionable)
        : undefined;
    return {
      state: 'available',
      suggestion: suggestion ? { reconnectEveryDays: suggestion.reconnectEveryDays } : null,
    } as const;
  } catch {
    return { state: 'unavailable' } as const;
  }
}

async function readPersonItems(request: Request, personId: string): Promise<Response> {
  const principal = await authenticateMobileBearer(request);
  if (!principal) return mobileUnauthorized();
  const owner = await resolveMobileOwner(principal);
  if (!owner.ok) return mobileJson({ error: 'Open items unavailable' }, { status: 503 });
  if (!UUID.test(personId)) return mobileJson({ error: 'invalid person id' }, { status: 400 });
  const { ownerId } = owner;
  try {
    const store =
      loadConfig().PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
    const fence = store ? await readPrivacyErasureFence(store, ownerId) : null;
    const postgresFence = store ? null : await postgresPrivacyObservationFence(getDb(), ownerId);
    if (store) await assertFirestoreInstallationOwner(store, ownerId);
    const people = store
      ? new FirestoreProfilePeopleReadRepository(store, ownerId)
      : createPostgresProfilePeopleReadRepository(getDb(), ownerId, undefined, {
          browseOnly: true,
        });
    const commitments = store
      ? new FirestoreOwnerContextRepository(store)
      : createPostgresOwnerContextRepository(getDb());
    const person = await people.getContact(personId);
    if (
      !person ||
      person.id !== personId ||
      person.trust === 'owner' ||
      ('agentId' in person && person.agentId !== undefined && person.agentId !== ownerId)
    )
      return mobileJson({ error: 'person not found' }, { status: 404 });
    const now = new Date();
    const [rows, reconnect] = await Promise.all([
      commitments.listOpenCommitments({
        agentId: ownerId,
        personId,
        now,
        limit: PERSON_ITEMS_LIMIT + 1,
      }),
      readPersonReconnect(ownerId, personId, now),
    ]);
    const current = await people.getContact(personId);
    if (!current || current.identityRevision !== person.identityRevision)
      throw new Error('Person changed during the read');
    if (store) {
      await assertFirestoreInstallationOwner(store, ownerId);
      await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    } else if ((await postgresPrivacyObservationFence(getDb(), ownerId)) !== postgresFence) {
      throw new Error('Privacy erasure changed during the read');
    }
    return mobileJson({
      personId,
      name: person.name,
      relationship: person.relationship ?? '',
      hasMore: rows.length > PERSON_ITEMS_LIMIT,
      reconnect,
      commitments: rows
        .slice(0, PERSON_ITEMS_LIMIT)
        .map(({ id, kind, title, details, nextAction, dueAt, status }) => ({
          id,
          kind,
          title,
          details,
          nextAction,
          dueAt: dueAt?.toISOString() ?? null,
          status,
        })),
    });
  } catch {
    return mobileJson({ error: 'Open items unavailable' }, { status: 503 });
  }
}

async function commitmentReminderResponse(
  input: unknown,
  apply: boolean,
  action: 'resolve-reminder' | 'snooze-reminder',
): Promise<Response> {
  const parsed = commitmentReminderDecision.safeParse(input);
  if (!parsed.success)
    return mobileJson({ error: 'Invalid commitment reminder decision' }, { status: 400 });
  const owner = await resolveAuthenticatedInstallationOwner();
  if (!owner.ok) return mobileJson({ error: 'Commitment unavailable' }, { status: 503 });

  const receipt = await getCommitmentReminderService(owner.ownerId).decide(
    action,
    parsed.data,
    apply,
  );
  return receipt
    ? mobileJson(receipt)
    : mobileJson({ error: 'Commitment reminder unavailable' }, { status: apply ? 409 : 404 });
}

/**
 * Open loops the assistant is tracking. The memory desk has always had these on
 * the web; the phone had no way to reach them at all, so a commitment could be
 * raised in conversation and then only ever be resolved from a browser.
 */
export async function GET(request: Request): Promise<Response> {
  const personId = new URL(request.url).searchParams.get('personId');
  if (personId !== null) return readPersonItems(request, personId);
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { searchParams } = new URL(request.url);
  if (searchParams.has('operationId'))
    return commitmentReminderResponse(
      Object.fromEntries(searchParams),
      false,
      searchParams.get('action') === 'snooze-reminder' ? 'snooze-reminder' : 'resolve-reminder',
    );
  const config = loadConfig();
  const { commitments, closedCommitments } = await (async () => {
    if (config.PERSISTENCE_DRIVER !== 'firestore') {
      const application = getApplication();
      return {
        commitments: await application.listCommitments(),
        closedCommitments: await application.listClosedCommitments(),
      };
    }
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const store = getFirestoreInstallationStore();
    const [open, closed] = await Promise.all([
      getFirestoreCommitmentOverview(store, config.FIRESTORE_AGENT_ID, new Date()),
      getFirestoreClosedCommitmentOverview(store, config.FIRESTORE_AGENT_ID),
    ]);
    return { commitments: open, closedCommitments: closed };
  })();
  return mobileJson({
    commitments: commitments.map((row) => ({
      ...row,
      // Dates cross the wire as strings everywhere else in this API.
      dueAt: row.dueAt ? row.dueAt.toISOString() : null,
    })),
    closedCommitments: closedCommitments.map((row) => ({
      ...row,
      dueAt: row.dueAt ? row.dueAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
  });
}

export async function POST(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const mutationBody = await readMobileMutationBody(request, [
    'action',
    'details',
    'id',
    'nextAction',
    'expectedUpdatedAt',
    'dueAt',
    'operationId',
    'title',
    'personId',
    'expectedPersonId',
  ]);
  if (!mutationBody.ok) return mutationBody.response;
  const action = mutationBody.value?.action;
  if (action === 'resolve-reminder' || action === 'snooze-reminder')
    return commitmentReminderResponse(mutationBody.value, true, action);
  const config = loadConfig();
  const body = mutationBody.value as {
    action?: unknown;
    id?: unknown;
    title?: unknown;
    details?: unknown;
    nextAction?: unknown;
    expectedUpdatedAt?: unknown;
    operationId?: unknown;
    personId?: unknown;
    expectedPersonId?: unknown;
  } | null;
  const id = typeof body?.id === 'string' ? body.id : '';
  if (!id) return mobileJson({ error: 'id is required' }, { status: 400 });
  const text = (value: unknown) => (typeof value === 'string' ? value : '');

  /**
   * Every one of these reports "nothing matched" by returning false rather than
   * throwing — the loop was closed by someone else, already resolved, or the id
   * is stale. Ignoring that told the phone a correction had saved when no row
   * had changed, and the editor closed over the unsaved edit.
   */
  const settled = (changed: boolean) =>
    changed
      ? mobileJson({ ok: true })
      : mobileJson({ error: 'That loop is no longer open.' }, { status: 409 });

  let firestoreMutations: FirestoreCommitmentMutationRepository | null = null;
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) return mobileJson({ error: problems.join('; ') }, { status: 503 });
    firestoreMutations = new FirestoreCommitmentMutationRepository(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
    );
  }
  const firestore = firestoreMutations;
  const operations = firestore
    ? {
        resolve: (commitmentId: string, resolution: string) =>
          firestore.resolve(commitmentId, resolution),
        snooze: (commitmentId: string, until: Date) => firestore.snooze(commitmentId, until),
        dismiss: (commitmentId: string) => firestore.dismiss(commitmentId),
        correct: (
          commitmentId: string,
          patch: { title: string; details: string; nextAction: string },
        ) => firestore.correct(commitmentId, patch),
        reopen: (commitmentId: string, expectedUpdatedAt: Date, operationId: string) =>
          firestore.reopen(commitmentId, expectedUpdatedAt, operationId),
      }
    : {
        resolve: (commitmentId: string, resolution: string) =>
          getApplication().resolveCommitment(commitmentId, resolution),
        snooze: (commitmentId: string, until: Date) =>
          getApplication().snoozeCommitment(commitmentId, until),
        dismiss: (commitmentId: string) => getApplication().dismissCommitment(commitmentId),
        correct: (
          commitmentId: string,
          patch: { title: string; details: string; nextAction: string },
        ) => getApplication().correctCommitment(commitmentId, patch),
        reopen: (commitmentId: string, expectedUpdatedAt: Date, operationId: string) =>
          getApplication().reopenCommitment(commitmentId, expectedUpdatedAt, operationId),
      };

  try {
    switch (body?.action) {
      case 'link-person':
      case 'unlink-person': {
        const owner = await authenticateMobileOwner(request);
        if (!owner) return mobileUnauthorized();
        const personId = body.action === 'link-person' ? body.personId : null;
        const expected = body.expectedPersonId ?? null;
        if (
          !UUID.test(id) ||
          (body.action === 'link-person' &&
            (typeof personId !== 'string' || !UUID.test(personId))) ||
          (expected !== null && (typeof expected !== 'string' || !UUID.test(expected))) ||
          (body.action === 'unlink-person' && expected === null)
        )
          return mobileJson({ error: 'invalid commitment or person id' }, { status: 400 });
        const target = typeof personId === 'string' ? personId : null;
        const previous = typeof expected === 'string' ? expected : null;
        const changed = firestore
          ? await firestore.setPerson(id, target, previous)
          : await setPostgresCommitmentPerson(getDb(), owner.ownerId, id, target, previous);
        return changed
          ? mobileJson({ ok: true })
          : mobileJson({ error: 'The person or open item changed.' }, { status: 409 });
      }
      case 'resolve':
        return settled(await operations.resolve(id, 'Owner confirmed this loop is resolved.'));
      case 'snooze':
        return settled(await operations.snooze(id, new Date(Date.now() + SNOOZE_MS)));
      case 'dismiss':
        return settled(await operations.dismiss(id));
      case 'correct': {
        // The web form requires a title; an empty one would blank the loop's
        // only identifying text rather than correct it.
        const title = text(body.title).trim();
        if (!title) return mobileJson({ error: 'title is required' }, { status: 400 });
        return settled(
          await operations.correct(id, {
            title,
            details: text(body.details),
            nextAction: text(body.nextAction),
          }),
        );
      }
      case 'reopen': {
        const expectedUpdatedAt =
          typeof body.expectedUpdatedAt === 'string' ? new Date(body.expectedUpdatedAt) : null;
        const operationId = typeof body.operationId === 'string' ? body.operationId : '';
        if (!expectedUpdatedAt || !Number.isFinite(expectedUpdatedAt.getTime()))
          return mobileJson({ error: 'expectedUpdatedAt is required' }, { status: 400 });
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            operationId,
          )
        )
          return mobileJson({ error: 'operationId must be a UUID' }, { status: 400 });
        const reopened = await operations.reopen(id, expectedUpdatedAt, operationId);
        return reopened
          ? mobileJson({ ok: true, commitmentId: reopened.commitmentId, replay: reopened.replay })
          : mobileJson(
              { error: 'That closed loop changed or newer evidence is already open.' },
              { status: 409 },
            );
      }
      default:
        return mobileJson({ error: `action must be ${ACTIONS}` }, { status: 400 });
    }
  } catch (error) {
    return mobileJson(
      { error: error instanceof Error ? error.message : 'That loop could not be updated.' },
      { status: 409 },
    );
  }
}
