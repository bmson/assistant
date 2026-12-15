import { createHash, randomUUID } from 'node:crypto';
import {
  ASSISTANT_HEALTH_MONITOR_SCHEDULE,
  CALENDAR_DIGEST_PULSE_SCHEDULE,
  DAILY_BRIEFING,
  type DigestChange,
  type DigestScheduleRepository,
  digestLifecycle,
  digestSchedulePatch,
  existingTaskResult,
  GOAL_SUPERSEDED_PROGRESS,
  GOAL_TASK_TERMINAL,
  goalOccurrenceIsCurrent,
  isHistoricalMorningBriefDefault,
  isWeeklySignalSchedule,
  newsSearchFromTemplate,
  newTaskRecord,
  occurrenceIsCurrent,
  RENEWAL_DIGEST_TEMPLATE_KEY,
  type Records,
  reactivatedBriefingTemplate,
  SAVED_NEWS_SEARCH,
  SAVED_NEWS_SEARCH_CRON,
  type SavedNewsSearchRepository,
  type ScheduleCommitResult,
  type ScheduleCreateInput,
  type ScheduleOccurrence,
  type ScheduleRecord,
  savedNewsSearchTemplate,
  savePrivateEarlyBriefing,
  scheduleBatch,
  scheduleCanRun,
  scheduleMatches,
  scheduleTime,
  type TaskCreateResult,
  updateSavedNewsBriefingConsent,
  validateScheduleCreate,
  WEEKLY_REVIEW_TEMPLATE_KEY,
} from '@assistant/persistence';
import { createWakeIntent } from './outbox.js';
import { FirestoreOwnerAuthRepository } from './owner-auth.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

/**
 * Schedule names are installation-local, but the name itself is not a safe
 * Firestore document ID. Keep the uniqueness fence in a separate collection
 * so a schedule can retain its UUID document ID.
 */
export function scheduleNameKey(agentId: string, name: string): string {
  return createHash('sha256')
    .update(JSON.stringify([agentId, name]))
    .digest('hex');
}

function taskEventKey(eventId: string): string {
  // Keep this byte-for-byte compatible with createTask() in task-creation.ts.
  return createHash('sha256').update(eventId).digest('hex');
}

function scheduleQuery(store: InstallationStore, agentId: string, name: string) {
  return store
    .collection('schedules')
    .where('agentId', '==', agentId)
    .where('name', '==', name)
    .limit(2);
}

function decodeSchedule(value: unknown): ScheduleRecord {
  return decodeRecord<Records['schedules']>(value);
}

function decodeSchedules(snapshot: { docs: Array<{ data(): unknown }> }): ScheduleRecord[] {
  return snapshot.docs.map((doc) => decodeSchedule(doc.data()));
}

function ambiguousName(): Error {
  return new Error('Ambiguous schedule name');
}

/** Firestore adapter for durable recurring schedules and their task firings. */
export class FirestoreScheduleRepository
  implements DigestScheduleRepository, SavedNewsSearchRepository
{
  readonly kind = 'schedule-repository' as const;

  constructor(readonly store: InstallationStore) {}

  async ensure(input: ScheduleCreateInput): Promise<ScheduleRecord> {
    return this.ensureWithSeed(input);
  }

  private async ensureWithSeed(
    input: ScheduleCreateInput,
    seed?: { key: string; revision: number },
  ): Promise<ScheduleRecord> {
    validateScheduleCreate(input);
    const id = randomUUID();
    const key = scheduleNameKey(input.agentId, input.name);
    const keyRef = this.store.doc('scheduleNames', key);
    // This query is only for migrating schedules created before the name key
    // existed. Keep it outside the contended transaction: the key document is
    // the uniqueness fence for all new writes, and a legacy candidate is read
    // again inside the transaction before it can be adopted.
    const legacyMatches = decodeSchedules(
      await scheduleQuery(this.store, input.agentId, input.name).get(),
    );
    if (legacyMatches.length > 1) throw ambiguousName();
    const legacy = legacyMatches[0];

    return this.store.db.runTransaction(async (tx) => {
      const keySnapshot = await tx.get(keyRef);
      const keyScheduleId = keySnapshot.exists ? String(keySnapshot.get('scheduleId') ?? '') : '';
      if (
        keySnapshot.exists &&
        keySnapshot.get('agentId') !== undefined &&
        (keySnapshot.get('agentId') !== input.agentId || keySnapshot.get('name') !== input.name)
      ) {
        throw new Error('Schedule name key does not match its name');
      }

      if (legacy && keyScheduleId && keyScheduleId !== legacy.id)
        throw new Error('Schedule name key points to another schedule');
      const existingId = keyScheduleId || legacy?.id;
      if (existingId) {
        const existing = await tx.get(this.store.doc('schedules', existingId));
        if (existing.exists) {
          const row = decodeSchedule(existing.data());
          if (row.id !== existingId || row.agentId !== input.agentId || row.name !== input.name)
            throw new Error('Schedule name key points to another schedule');
          // Backfill the stable key for a legacy row in the same transaction.
          if (!keySnapshot.exists || !keyScheduleId) {
            tx.set(keyRef, {
              agentId: input.agentId,
              name: input.name,
              scheduleId: row.id,
              createdAt: this.store.now(),
            });
          }
          return row;
        }
      }

      const now = this.store.now();
      const row: ScheduleRecord = {
        id,
        name: input.name,
        createdAt: now,
        updatedAt: now,
        agentId: input.agentId,
        enabled: input.enabled ?? true,
        cron: input.cron,
        taskTemplate: input.taskTemplate,
        seedTemplateKey: seed?.key ?? null,
        seedTemplateRevision: seed?.revision ?? null,
        seedDefinition: seed ? { cron: input.cron, taskTemplate: input.taskTemplate } : null,
        seedReviewRequired: false,
        lastRunAt: null,
        nextRunAt: input.nextRunAt,
      };
      // A stale key can remain after an old schedule was removed. Replacing
      // that pointer is safe because the transaction queried this agent/name.
      tx.create(this.store.doc('schedules', id), encodeRecord(row));
      tx.set(keyRef, {
        agentId: input.agentId,
        name: input.name,
        scheduleId: id,
        createdAt: now,
      });
      return row;
    });
  }

  async getByName(agentId: string, name: string): Promise<ScheduleRecord | null> {
    if (!agentId || !name) return null;
    const keySnapshot = await this.store.doc('scheduleNames', scheduleNameKey(agentId, name)).get();
    const matches = await scheduleQuery(this.store, agentId, name).get();
    const rows = decodeSchedules(matches);
    if (rows.length > 1) throw ambiguousName();
    if (rows[0]) {
      const keyScheduleId = keySnapshot.exists ? String(keySnapshot.get('scheduleId') ?? '') : '';
      if (keyScheduleId && keyScheduleId !== rows[0].id)
        throw new Error('Schedule name key points to another schedule');
      return rows[0];
    }
    // A stale key is harmless and is treated as a missing schedule. This also
    // keeps reads compatible with installations where a schedule was removed
    // before its uniqueness fence was cleaned up.
    return null;
  }

  async updateDefaultHealthMonitorCadence(agentId: string, nextAt: Date): Promise<void> {
    await this.updateDefaultCadence(agentId, nextAt, ASSISTANT_HEALTH_MONITOR_SCHEDULE);
  }

  async ensureCalendarDigestPulseCadence(agentId: string, nextAt: Date): Promise<void> {
    const definition = CALENDAR_DIGEST_PULSE_SCHEDULE;
    const existing = await this.getByName(agentId, definition.name);
    if (!existing) {
      await this.ensureWithSeed(
        {
          agentId,
          name: definition.name,
          cron: definition.cron,
          taskTemplate: definition.taskTemplate,
          nextRunAt: nextAt,
        },
        { key: `assistant.schedule.${definition.name}`, revision: definition.revision },
      );
    } else if (existing.enabled && existing.cron === definition.previousCron) {
      await this.updateDefaultCadence(agentId, nextAt, definition);
    }
  }

  /** Advance an untouched managed default without replacing the schedule. */
  private async updateDefaultCadence(
    agentId: string,
    nextAt: Date,
    definition: typeof ASSISTANT_HEALTH_MONITOR_SCHEDULE | typeof CALENDAR_DIGEST_PULSE_SCHEDULE,
  ): Promise<void> {
    const key = `assistant.schedule.${definition.name}`;
    const isDefaultTemplate = (template: unknown) => {
      if (!template || typeof template !== 'object') return false;
      const fields = template as Record<string, unknown>;
      return (
        Object.keys(fields).length === 3 &&
        fields.type === definition.taskTemplate.type &&
        fields.job === definition.taskTemplate.job &&
        fields.budgetUsdLimit === definition.taskTemplate.budgetUsdLimit
      );
    };

    await this.store.db.runTransaction(async (tx) => {
      const snapshot = await tx.get(scheduleQuery(this.store, agentId, definition.name));
      const doc = snapshot.docs[0];
      if (snapshot.size !== 1 || !doc) return;
      const row = decodeSchedule(doc.data());
      const seed = row.seedDefinition as { cron?: unknown; taskTemplate?: unknown } | null;
      const priorCron = definition.priorCrons[row.seedTemplateRevision ?? 0];
      if (
        !row.id ||
        documentKey(row.id) !== doc.id ||
        row.agentId !== agentId ||
        row.name !== definition.name ||
        row.enabled !== true ||
        row.seedReviewRequired !== false ||
        row.seedTemplateKey !== key ||
        !priorCron ||
        row.cron !== priorCron ||
        seed?.cron !== priorCron ||
        !isDefaultTemplate(row.taskTemplate) ||
        !isDefaultTemplate(seed.taskTemplate)
      )
        return;
      await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
      tx.update(doc.ref, {
        cron: definition.cron,
        seedTemplateRevision: definition.revision,
        seedDefinition: { cron: definition.cron, taskTemplate: definition.taskTemplate },
        nextRunAt: nextAt,
        updatedAt: this.store.now(),
      });
    });
  }

  /**
   * Retire an enabled, untouched legacy default only when its deterministic
   * replacement is present and runnable. Keep the original row and history.
   */
  async retireDefaultMorningBrief(agentId: string, now: Date = this.store.now()): Promise<number> {
    const legacyName = 'morning-brief';
    const replacementName = 'daily-briefing';
    return this.store.db.runTransaction(async (tx) => {
      const [owner, migration, legacyKey, replacementKey] = await tx.getAll(
        this.store.doc('agents', agentId),
        this.store.doc('coordination', 'migration'),
        this.store.doc('scheduleNames', scheduleNameKey(agentId, legacyName)),
        this.store.doc('scheduleNames', scheduleNameKey(agentId, replacementName)),
      );
      if (
        owner?.get('id') !== agentId ||
        (migration?.exists && migration.get('status') !== 'active')
      )
        return 0;
      const old = await tx.get(scheduleQuery(this.store, agentId, legacyName));
      if (old.size !== 1) return 0;
      const legacy = old.docs[0];
      if (!legacy) return 0;
      const row = decodeSchedule(legacy.data());
      const originalSeed = row.seedDefinition as { cron: string; taskTemplate: unknown } | null;
      if (
        !row.id ||
        documentKey(row.id) !== legacy.id ||
        row.agentId !== agentId ||
        row.name !== legacyName ||
        row.enabled !== true ||
        row.seedReviewRequired === true ||
        (row.seedTemplateKey != null &&
          row.seedTemplateKey !== 'assistant.schedule.morning-brief') ||
        !isHistoricalMorningBriefDefault(row) ||
        (originalSeed != null && !isHistoricalMorningBriefDefault(originalSeed)) ||
        (legacyKey?.exists &&
          (legacyKey.get('scheduleId') !== row.id ||
            legacyKey.get('agentId') !== agentId ||
            legacyKey.get('name') !== legacyName))
      )
        return 0;

      const next = await tx.get(scheduleQuery(this.store, agentId, replacementName));
      if (next.size !== 1) return 0;
      const replacement = next.docs[0];
      if (!replacement) return 0;
      const daily = decodeSchedule(replacement.data());
      const template = daily.taskTemplate as Record<string, unknown> | null;
      if (
        !daily.id ||
        documentKey(daily.id) !== replacement.id ||
        daily.agentId !== agentId ||
        daily.name !== replacementName ||
        daily.enabled !== true ||
        daily.seedReviewRequired === true ||
        (daily.seedTemplateKey != null &&
          daily.seedTemplateKey !== 'assistant.schedule.daily-briefing') ||
        daily.cron !== '45 7 * * *' ||
        !scheduleCanRun(daily) ||
        template?.type !== 'scheduled' ||
        template.job !== 'briefing.compose' ||
        template.budgetUsdLimit !== '0.10' ||
        // Owner re-enable stamps watchdog metadata without changing the briefing job.
        Object.keys(template).some(
          (key) => !['type', 'job', 'budgetUsdLimit', 'briefingWatchdogActivatedAt'].includes(key),
        ) ||
        (replacementKey?.exists &&
          (replacementKey.get('scheduleId') !== daily.id ||
            replacementKey.get('agentId') !== agentId ||
            replacementKey.get('name') !== replacementName))
      )
        return 0;

      await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
      // The review flag prevents future sweeps from changing an owner's
      // explicit decision to re-enable the retired schedule.
      tx.update(
        legacy.ref,
        encodeRecord({ enabled: false, seedReviewRequired: true, updatedAt: now }),
      );
      return 1;
    });
  }

  async changeDigest(input: DigestChange): Promise<ScheduleRecord | null> {
    const ref = this.store.doc('schedules', input.scheduleId);
    return this.store.db.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) return null;
      const current = decodeSchedule(snapshot.data());
      const patch = digestSchedulePatch(current, input);
      if (!patch) return null;
      if (!Object.keys(patch).length) return current;
      await assertPrivacyErasureInactiveInTransaction(tx, this.store, input.agentId);
      tx.update(ref, encodeRecord(patch));
      return { ...current, ...patch };
    });
  }

  async readSavedNewsSearch(agentId: string, scheduleId?: string) {
    const row = await this.getByName(agentId, SAVED_NEWS_SEARCH);
    if (scheduleId && row?.id !== scheduleId) return null;
    const grant = newsSearchFromTemplate(row?.taskTemplate);
    return grant && !row?.enabled ? { ...grant, ownerScope: null } : grant;
  }

  async setSavedNewsBriefingConsent(
    ...[agentId, searchRevision, priorConsentRevision, consent]: Parameters<
      SavedNewsSearchRepository['setSavedNewsBriefingConsent']
    >
  ) {
    const name = SAVED_NEWS_SEARCH;
    const keyRef = this.store.doc('scheduleNames', scheduleNameKey(agentId, name));
    return this.store.db.runTransaction(async (tx) => {
      const key = await tx.get(keyRef);
      const id = key.get('scheduleId');
      if (typeof id !== 'string' || key.get('agentId') !== agentId || key.get('name') !== name)
        return false;
      const ref = this.store.doc('schedules', id);
      const snapshot = await tx.get(ref);
      await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
      if (!snapshot.exists) return false;
      const row = decodeSchedule(snapshot.data());
      if (row.id !== id || row.agentId !== agentId || row.name !== name) return false;
      const grant = updateSavedNewsBriefingConsent(
        row,
        searchRevision,
        priorConsentRevision,
        consent,
      );
      if (!grant) return false;
      tx.update(ref, {
        taskTemplate: { ...(row.taskTemplate as object), newsSearch: grant },
        updatedAt: this.store.now(),
      });
      return true;
    });
  }

  async saveNewsSearch(
    ...[agentId, expectedRevision, grant]: Parameters<SavedNewsSearchRepository['saveNewsSearch']>
  ) {
    const name = SAVED_NEWS_SEARCH;
    const nameRef = this.store.doc('scheduleNames', scheduleNameKey(agentId, name));
    return this.store.db.runTransaction(async (tx) => {
      const key = await tx.get(nameRef);
      const id = key.exists ? String(key.get('scheduleId') ?? '') : randomUUID();
      if (!id || (key.exists && (key.get('agentId') !== agentId || key.get('name') !== name)))
        return false;
      const ref = this.store.doc('schedules', id);
      const snapshot = await tx.get(ref);
      await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
      const row = snapshot.exists ? decodeSchedule(snapshot.data()) : null;
      if (key.exists !== !!row || (row && (row.agentId !== agentId || row.name !== name)))
        return false;
      if ((newsSearchFromTemplate(row?.taskTemplate)?.revision ?? null) !== expectedRevision)
        return false;
      const now = this.store.now();
      const fields = {
        taskTemplate: savedNewsSearchTemplate(grant),
        enabled: grant.ownerScope !== null,
        nextRunAt: null,
        updatedAt: now,
      };
      if (row) tx.update(ref, fields);
      else {
        tx.create(
          ref,
          encodeRecord({
            ...fields,
            id,
            agentId,
            name,
            cron: SAVED_NEWS_SEARCH_CRON,
            createdAt: now,
            seedTemplateKey: null,
            seedTemplateRevision: null,
            seedDefinition: null,
            seedReviewRequired: false,
            lastRunAt: null,
          }),
        );
        tx.create(nameRef, { agentId, name, scheduleId: id, createdAt: now });
      }
      return true;
    });
  }

  async setOwnerEnabled(agentId: string, scheduleId: string, enabled: boolean): Promise<boolean> {
    const ref = this.store.doc('schedules', scheduleId);
    return this.store.db.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
      if (!snapshot.exists) return false;
      const row = decodeSchedule(snapshot.data());
      if (
        row.id !== scheduleId ||
        row.agentId !== agentId ||
        row.name.startsWith('reminder:') ||
        isWeeklySignalSchedule(row.name) ||
        row.name === SAVED_NEWS_SEARCH ||
        digestLifecycle(row)
      )
        return false;
      const now = this.store.now();
      const taskTemplate = reactivatedBriefingTemplate(row, enabled, now);
      tx.update(ref, {
        enabled,
        ...(taskTemplate ? { taskTemplate } : {}),
        ...(row.name === 'morning-brief' && isHistoricalMorningBriefDefault(row)
          ? { seedReviewRequired: true }
          : {}),
        ...(enabled ? { nextRunAt: null } : {}),
        ...((row.seedTemplateKey === RENEWAL_DIGEST_TEMPLATE_KEY ||
          row.seedTemplateKey === WEEKLY_REVIEW_TEMPLATE_KEY) &&
        row.enabled !== enabled
          ? { lastRunAt: null }
          : {}),
        updatedAt: now,
      });
      return true;
    });
  }

  async listPage(
    agentId: string,
    options: { afterId?: string; limit?: number } = {},
  ): Promise<{ items: ScheduleRecord[]; nextCursor: string | null }> {
    if (!agentId) throw new Error('Invalid schedule owner');
    if (
      options.afterId !== undefined &&
      (typeof options.afterId !== 'string' || options.afterId.length === 0)
    )
      throw new Error('Invalid schedule cursor');
    const limit = scheduleBatch(options.limit);
    let query = this.store
      .collection('schedules')
      .where('agentId', '==', agentId)
      .orderBy('id', 'asc');
    if (options.afterId !== undefined) query = query.startAfter(options.afterId);
    const page = await query.limit(limit).get();
    const items = page.docs.map((doc) => {
      const row = decodeSchedule(doc.data());
      try {
        if (
          row.id !== doc.get('id') ||
          documentKey(row.id) !== doc.ref.id ||
          row.agentId !== agentId
        )
          throw new Error('Schedule document identity mismatch');
      } catch {
        throw new Error('Schedule document identity mismatch');
      }
      return row;
    });
    return { items, nextCursor: page.size === limit ? (items.at(-1)?.id ?? null) : null };
  }

  async listUninitialized(limit = 100): Promise<ScheduleRecord[]> {
    const batch = scheduleBatch(limit);
    const result = await this.store
      .collection('schedules')
      .where('enabled', '==', true)
      .where('nextRunAt', '==', null)
      .orderBy('nextRunAt', 'asc')
      .orderBy('id', 'asc')
      .limit(batch)
      .get();
    return decodeSchedules(result);
  }

  async listDue(now: Date, limit = 100): Promise<ScheduleRecord[]> {
    scheduleTime(now);
    const batch = scheduleBatch(limit);
    const result = await this.store
      .collection('schedules')
      .where('enabled', '==', true)
      .where('nextRunAt', '<=', now)
      .orderBy('nextRunAt', 'asc')
      .orderBy('id', 'asc')
      .limit(batch)
      .get();
    return decodeSchedules(result);
  }

  async initialize(expected: ScheduleRecord, nextRunAt: Date, now: Date): Promise<boolean> {
    scheduleTime(nextRunAt);
    scheduleTime(now);
    const ref = this.store.doc('schedules', expected.id);
    return this.store.db.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) return false;
      const current = decodeSchedule(snapshot.data());
      // Recheck the complete snapshot and the cancellation fence while locked.
      if (
        !scheduleMatches(current, expected) ||
        current.nextRunAt !== null ||
        !scheduleCanRun(current)
      )
        return false;
      tx.update(ref, encodeRecord({ nextRunAt, updatedAt: now }));
      return true;
    });
  }

  async commitOccurrence(input: ScheduleOccurrence): Promise<ScheduleCommitResult | null> {
    scheduleTime(input.now);
    if (input.nextRunAt !== null) scheduleTime(input.nextRunAt);
    const scheduleRef = this.store.doc('schedules', input.expected.id);
    const taskId = input.task ? randomUUID() : null;
    const eventRef = input.task?.externalEventId
      ? this.store.doc('taskEventKeys', taskEventKey(input.task.externalEventId))
      : null;

    return this.store.db.runTransaction(async (tx) => {
      const migration = await tx.get(this.store.doc('coordination', 'migration'));
      if (migration.exists && migration.get('status') !== 'active') return null;
      const scheduleSnapshot = await tx.get(scheduleRef);
      if (!scheduleSnapshot.exists) return null;
      const current = decodeSchedule(scheduleSnapshot.data());
      // This is the cancellation and complete-snapshot fence shared with the
      // reminder delivery/cancellation transactions.
      if (!occurrenceIsCurrent(current, input)) return null;
      if (input.goalGuard) {
        const goalSnapshot = await tx.get(this.store.doc('goals', input.goalGuard.goal.id));
        const open = await tx.get(
          this.store
            .collection('tasks')
            .where('agentId', '==', current.agentId)
            .where('goalId', '==', input.goalGuard.goal.id)
            .where('status', 'not-in', GOAL_TASK_TERMINAL)
            .limit(501),
        );
        if (open.size > 500)
          throw new Error('Too much open goal work to safely commit its next session');
        const openTasks = open.docs.map((doc) => {
          const task = decodeRecord<Records['tasks']>(doc.data());
          if (
            documentKey(task.id) !== doc.id ||
            task.agentId !== current.agentId ||
            task.goalId !== input.goalGuard?.goal.id
          )
            throw new Error('Goal task identity mismatch');
          return { id: task.id, type: task.type, status: task.status, updatedAt: task.updatedAt };
        });
        const goal = goalSnapshot.exists
          ? decodeRecord<Records['goals']>(goalSnapshot.data())
          : null;
        if (!goalOccurrenceIsCurrent(input, goal, openTasks)) return null;
      } else if (!goalOccurrenceIsCurrent(input, null, [])) return null;

      let eventSnapshot = null;
      let existingTaskSnapshot = null;
      if (eventRef) {
        eventSnapshot = await tx.get(eventRef);
        if (eventSnapshot.exists) {
          const existingId = String(eventSnapshot.get('taskId') ?? '');
          if (!existingId) throw new Error('Task event index has no task ID');
          existingTaskSnapshot = await tx.get(this.store.doc('tasks', existingId));
          if (!existingTaskSnapshot.exists)
            throw new Error('Task event index points to a missing task');
        }
      }

      const privateClaim = input.privateEarlyBriefing;
      const occurrenceId = input.task?.externalEventId;
      const healthRef = this.store.doc('derivedHealth', current.agentId);
      const health = privateClaim ? await tx.get(healthRef) : null;
      let privateBriefing = null;
      if (privateClaim) {
        const owner = await tx.get(this.store.doc('agents', current.agentId));
        if (
          owner.get('id') !== current.agentId ||
          owner.get('timezone') !== privateClaim.timeZone ||
          input.mode !== 'early' ||
          current.name !== DAILY_BRIEFING ||
          !occurrenceId ||
          health?.get('agentId') !== current.agentId
        )
          return null;
        const deviceId = /^device:([a-f0-9]{24})$/.exec(privateClaim.publisher)?.[1];
        if (privateClaim.publisher !== 'signed-in-owner') {
          const device = deviceId
            ? await new FirestoreOwnerAuthRepository(this.store).getDevice(deviceId, tx)
            : null;
          if (!device || device.revokedAt !== null) return null;
        }
        privateBriefing = savePrivateEarlyBriefing(
          health.get('state'),
          privateClaim,
          occurrenceId,
          input.now,
        );
        if (!privateBriefing) return null;
      }
      let taskResult: TaskCreateResult | null = null;
      if (input.task) {
        if (eventSnapshot?.exists && existingTaskSnapshot?.exists) {
          const existing = decodeRecord<Records['tasks']>(existingTaskSnapshot.data());
          const trigger = existing.trigger as {
            source?: string;
            payload?: { scheduleId?: string };
          } | null;
          if (
            existing.agentId !== current.agentId ||
            trigger?.source !== 'schedule' ||
            trigger.payload?.scheduleId !== current.id
          )
            throw new Error('Task event belongs to another schedule');
          taskResult = existingTaskResult(existing, input.task);
        } else {
          const task = newTaskRecord(input.task, taskId as string, input.now);
          tx.create(this.store.doc('tasks', task.id), encodeRecord(task));
          tx.create(eventRef as NonNullable<typeof eventRef>, {
            taskId: task.id,
            createdAt: input.now,
          });
          createWakeIntent(tx, this.store, {
            taskId: task.id,
            generation: 0,
            availableAt: task.runAfter ?? input.now,
          });
          taskResult = { task, created: true };
        }
      }
      if (taskResult?.created && privateBriefing) tx.update(healthRef, { state: privateBriefing });

      if (taskResult?.created && input.goalGuard) {
        for (const id of input.goalGuard.supersedeTaskIds)
          tx.update(
            this.store.doc('tasks', id),
            encodeRecord({
              status: 'cancelled',
              progress: GOAL_SUPERSEDED_PROGRESS,
              updatedAt: input.now,
              lockedUntil: null,
              leaseToken: null,
              runAfter: null,
              attempt: 0,
            }),
          );
      }

      const schedule: ScheduleRecord = {
        ...current,
        enabled: input.enabled,
        nextRunAt: input.nextRunAt,
        lastRunAt: input.mode === 'due' || input.mode === 'early' ? input.now : current.lastRunAt,
        updatedAt: input.now,
      };
      tx.update(
        scheduleRef,
        encodeRecord({
          enabled: schedule.enabled,
          nextRunAt: schedule.nextRunAt,
          lastRunAt: schedule.lastRunAt,
          updatedAt: schedule.updatedAt,
        }),
      );
      return { schedule, task: taskResult };
    });
  }
}
