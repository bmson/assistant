import { commitmentReminderDecision } from '@assistant/application/commitments';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreCommitmentMutationRepository,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
} from '@assistant/firestore';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  getApplication,
  getCommitmentReminderService,
  getFirestoreInstallationStore,
} from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const ACTIONS = 'resolve, resolve-reminder, snooze, snooze-reminder, dismiss, correct, or reopen';
/** Matches the web hub's snooze: one day, chosen by the action rather than the caller. */
const SNOOZE_MS = 24 * 3600 * 1000;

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
