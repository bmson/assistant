import { recheckRenewals, runRenewalDigest } from '@assistant/core';
import {
  agents,
  createPostgresPulseAdmissionRepository,
  createPostgresSignalRepository,
  type Db,
  listPostgresSignals,
  readPostgresRenewalSource,
  schedules,
  type TaskRow,
} from '@assistant/db';
import {
  createFirestoreSignalRepository,
  decodeRecord,
  FirestorePulseRepository,
  listFirestoreSignals,
  readFirestoreRenewalSource,
} from '@assistant/firestore';
import { gmailSyncEnabled, googleModule } from '@assistant/modules';
import { type Records, renewalScheduleGrant } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import type { AgentDeps } from './deps.js';

async function readPostgresGrant(
  db: Pick<Db, 'select'>,
  scope: Parameters<typeof renewalScheduleGrant>[1],
) {
  // A settings update and the publication transaction serialize on this row.
  const [row] = await db
    .select()
    .from(schedules)
    .where(eq(schedules.id, scope.scheduleId))
    .for('share');
  return row ? renewalScheduleGrant(row, scope) : false;
}

/** The scheduled code job reads only stored mail and writes only an owner-scoped in-app notice. */
export async function renewalDigestJob(deps: AgentDeps, task: TaskRow, now: Date) {
  const trigger = task.trigger as {
    source?: string;
    payload?: { scheduleId?: string; occurrenceId?: string };
  };
  const scheduleId = trigger.payload?.scheduleId;
  const prefix = `schedule:${scheduleId}:`;
  const occurrence = trigger.payload?.occurrenceId;
  const dueAt = new Date(occurrence?.slice(prefix.length) ?? '');
  const quiet = { done: true, summary: 'Renewal digest quiet (permission unavailable)' };
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.conversationId ||
    trigger.source !== 'schedule' ||
    !scheduleId ||
    occurrence !== task.externalEventId ||
    !occurrence?.startsWith(prefix) ||
    !Number.isFinite(dueAt.getTime()) ||
    !gmailSyncEnabled(deps.config) ||
    deps.config.EMAIL_INGEST_MODE !== 'direct' ||
    !deps.modules.requireExports(googleModule).configured()
  )
    return quiet;

  const { agentId } = task;
  const base = { agentId, scheduleId, dueAt, now };
  const store = deps.firestoreStore;
  const result = await (async () => {
    if (deps.config.PERSISTENCE_DRIVER === 'firestore') {
      if (!store || agentId !== deps.config.FIRESTORE_AGENT_ID) return null;
      const owner = await store.doc('agents', agentId).get();
      const timeZone = owner.get('timezone');
      if (owner.get('id') !== agentId || typeof timeZone !== 'string') return null;
      const schedule = store.doc('schedules', scheduleId);
      const permitted = (data: unknown, timezone: string) =>
        data != null &&
        renewalScheduleGrant(decodeRecord<Records['schedules']>(data), {
          ...base,
          timeZone: timezone,
        });
      // Older or resumed executions have no complete no-dispatch witness.
      const noModelDispatch =
        task.queueGeneration === 0 &&
        task.attempt === 0 &&
        task.reclaimCount === 0 &&
        task.plan === null &&
        task.state !== null &&
        typeof task.state === 'object' &&
        !Array.isArray(task.state) &&
        Object.keys(task.state).length === 0;
      const admission = new FirestorePulseRepository(
        store,
        (tx, current, fence, at) =>
          recheckRenewals(
            {
              mayReadMail: async (id) =>
                id === agentId && permitted((await tx.get(schedule)).data(), current.timeZone),
              signals: { list: (query) => listFirestoreSignals(store, query, tx) },
              source: (id, sourceId) => readFirestoreRenewalSource(store, id, sourceId, tx),
            },
            current,
            fence,
            at,
          ),
        task.externalEventId && task.leaseToken
          ? {
              taskId: task.id,
              leaseToken: task.leaseToken,
              occurrenceId: task.externalEventId,
              noModelDispatch,
            }
          : undefined,
      );
      return runRenewalDigest(
        {
          mayReadMail: async (id) =>
            id === agentId && permitted((await schedule.get()).data(), timeZone),
          signals: createFirestoreSignalRepository(store),
          source: (id, sourceId) => readFirestoreRenewalSource(store, id, sourceId),
        },
        admission,
        { agentId, timeZone, taskId: task.id },
        now,
      );
    }

    const [owner] = await deps.db
      .select({ timeZone: agents.timezone })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) return null;
    const admission = createPostgresPulseAdmissionRepository(deps.db, (tx, current, fence, at) =>
      recheckRenewals(
        {
          mayReadMail: (id) =>
            id === agentId
              ? readPostgresGrant(tx, { ...base, timeZone: current.timeZone })
              : Promise.resolve(false),
          signals: { list: (query) => listPostgresSignals(tx, query) },
          source: (id, sourceId) => readPostgresRenewalSource(tx, id, sourceId),
        },
        current,
        fence,
        at,
      ),
    );
    return runRenewalDigest(
      {
        mayReadMail: (id) =>
          id === agentId
            ? readPostgresGrant(deps.db, { ...base, timeZone: owner.timeZone })
            : Promise.resolve(false),
        signals: createPostgresSignalRepository(deps.db),
        source: (id, sourceId) => readPostgresRenewalSource(deps.db, id, sourceId),
      },
      admission,
      { agentId, timeZone: owner.timeZone, taskId: task.id },
      now,
    );
  })();
  if (
    !result ||
    result.status === 'permission-revoked' ||
    result.outcomes.some(({ status }) => status === 'permission-revoked')
  )
    return quiet;
  const saved = result.outcomes.filter(({ status }) => status === 'persisted').length;
  const dailyCap = result.outcomes.some(({ status }) => status === 'daily-cap');
  const held = dailyCap || result.outcomes.some(({ status }) => status === 'min-gap');
  return {
    done: !held,
    summary: `Renewal digest: ${saved} saved${held ? ', paused by notice pacing' : ''}`,
    ...(held ? { runAfter: new Date(now.getTime() + (dailyCap ? 24 : 1) * 3_600_000 + 1000) } : {}),
  };
}
