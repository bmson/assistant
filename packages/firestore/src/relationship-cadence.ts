import { createHash } from 'node:crypto';
import {
  buildReconnectBatch,
  CADENCE_MAIL_LIMIT,
  CADENCE_PERSON_LIMIT,
  type CadenceContact,
  type CadenceMail,
  cadenceAuthorizedSenders,
  cadenceEncounters,
  cadenceMailFields,
  cadencePreference,
  cadenceSenderIsConfirmed,
  cadenceTextReceipts,
  confirmEncounterOption,
  decideContactTextReceipt,
  type EncounterRepository,
  encounterOptions,
  encounterRevision,
  encounterView,
  personCadenceSettings,
  pulseDeliveryWindowStart,
  type Records,
  type RelationshipCadenceRepository,
  readRelationshipCadence,
  readWeeklyReconnectState,
  reconnectOccurrenceIsCurrent,
  reconnectWeek,
  relationshipCadencePreference,
  type SyntheticTextReceiptSource,
  sameCadencePreference,
  savedEncounter,
  type TextReceiptRepository,
  textReceiptView,
  updateWeeklyReconnect,
  WEEKLY_RECONNECT_SCHEDULE,
  type WeeklyReconnectRepository,
  type WeeklyReconnectState,
  weeklyReconnectCapacity,
  weeklyReconnectDispositionCounts,
  weeklyReconnectFeedbackCounts,
  weeklyReconnectNeedsEvidence,
  weeklyReconnectState,
  weeklyReconnectView,
  withdrawRelationshipEncounter,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { readFirestoreEncounterCalendar } from './google-calendar-connections.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export function readFirestoreWeeklyReconnectCandidates(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  return readWeeklyReconnectCandidateEvidence(store, agentId, asOf);
}

async function readWeeklyReconnectCandidateEvidence(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
  isVisible?: (
    tx: Transaction,
    batch: NonNullable<WeeklyReconnectState['batch']>,
  ) => Promise<boolean>,
) {
  if (!Number.isFinite(+asOf)) return null;
  return store.db.runTransaction(
    async (tx) => {
      const owner = await tx.get(store.doc('agents', agentId));
      const state = weeklyReconnectState.safeParse(owner.get('weeklyReconnect'));
      const timeZone = owner.get('timezone');
      if (owner.get('id') !== agentId || !state.success || typeof timeZone !== 'string')
        return null;
      const { batch, enabledSince, consentVersion } = state.data;
      const counts = batch?.candidateCounts;
      if (!batch || !counts || !enabledSince || counts.consentVersion !== consentVersion)
        return null;
      const publishedAt = new Date(batch.asOf);
      const saved = batch.suggestions.length;
      const scheduleIdPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
      const [, scheduleId, due] =
        new RegExp(`^schedule:(${scheduleIdPattern}):(.+)$`, 'i').exec(batch.occurrenceId) ?? [];
      if (
        !scheduleId ||
        !due ||
        publishedAt < pulseDeliveryWindowStart(asOf) ||
        publishedAt >= asOf ||
        batch.week !== reconnectWeek(timeZone, asOf) ||
        Object.values(batch.coverage).includes('unavailable') ||
        saved !== Math.min(counts.produced, weeklyReconnectCapacity) ||
        new Set(batch.suggestions.map(({ personId }) => personId)).size !== saved
      )
        return null;
      const dueAt = new Date(due);
      if (!Number.isFinite(+dueAt) || +new Date(enabledSince) > +dueAt) return null;
      await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
      const snapshot = await tx.get(store.doc('schedules', scheduleId));
      const schedule = decodeRecord<Records['schedules'] | undefined>(snapshot.data());
      if (
        schedule?.agentId !== agentId ||
        !reconnectOccurrenceIsCurrent(
          schedule,
          { scheduleId, occurrenceId: batch.occurrenceId, dueAt },
          timeZone,
          publishedAt,
        )
      )
        return null;
      const visible = Boolean(
        saved && isVisible && (await isVisible(tx, batch).catch(() => false)),
      );
      const noModelDispatch = visible
        ? await verifiedReconnectNoModelDispatch(
            tx,
            store,
            agentId,
            scheduleId,
            state.data,
            batch,
          ).catch(() => false)
        : false;
      return {
        produced: counts.produced,
        saved,
        capacityHeld: counts.produced - saved,
        dispositions: weeklyReconnectDispositionCounts(
          batch,
          state.data.never,
          owner.updateTime?.toMillis(),
          asOf,
        ),
        ...(isVisible
          ? {
              feedback: visible
                ? weeklyReconnectFeedbackCounts(agentId, consentVersion, batch, asOf)
                : null,
            }
          : {}),
        ...(noModelDispatch ? { suggestionModelCostMicros: 0 as const } : {}),
      };
    },
    { readOnly: true },
  );
}

/** Bind the scheduled writer to the immutable saved slice. Owner decisions may change later. */
function weeklyReconnectPublicationDigest(
  agentId: string,
  consentVersion: number,
  taskId: string,
  batch: NonNullable<WeeklyReconnectState['batch']>,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        agentId,
        consentVersion,
        taskId,
        batch.week,
        batch.occurrenceId,
        batch.asOf,
        [batch.coverage.email, batch.coverage.calendar, batch.coverage.message],
        batch.suggestions.map((row) => [
          row.personId,
          row.elapsedDays,
          row.reconnectEveryDays,
          row.sourceRef,
          row.sourceKind ?? 'email',
          row.occurredAt,
          row.ownerReported ?? false,
        ]),
      ]),
    )
    .digest('hex');
}

async function verifiedReconnectNoModelDispatch(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  scheduleId: string,
  state: WeeklyReconnectState,
  batch: NonNullable<WeeklyReconnectState['batch']>,
) {
  const witness = batch.noModelDispatch;
  if (
    !witness ||
    witness.digest !==
      weeklyReconnectPublicationDigest(agentId, state.consentVersion, witness.taskId, batch)
  )
    return false;
  const snapshot = await tx.get(store.doc('tasks', witness.taskId));
  const task = decodeRecord<Records['tasks'] | undefined>(snapshot.data());
  const trigger = task?.trigger as
    | {
        source?: string;
        externalEventId?: string;
        payload?: { scheduleId?: string; occurrenceId?: string; job?: string; schedule?: string };
      }
    | null
    | undefined;
  if (
    task?.id !== witness.taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.status !== 'done' ||
    task.conversationId ||
    task.parentTaskId ||
    task.archivedAt ||
    task.externalEventId !== batch.occurrenceId ||
    trigger?.source !== 'schedule' ||
    trigger.externalEventId !== batch.occurrenceId ||
    trigger.payload?.occurrenceId !== batch.occurrenceId ||
    trigger.payload.scheduleId !== scheduleId ||
    trigger.payload.schedule !== WEEKLY_RECONNECT_SCHEDULE.name ||
    trigger.payload.job !== WEEKLY_RECONNECT_SCHEDULE.taskTemplate.job
  )
    return false;
  const ledger = await readFirestorePublicationCosts(tx, store, {
    taskId: task.id,
    taskDone: true,
    noModelDispatch: true,
  });
  return (
    !('costEvidenceUnavailable' in ledger) &&
    !('modelCallObserved' in ledger) &&
    !ledger.events.length &&
    !ledger.attempts.length
  );
}

export function createFirestoreRelationshipCadenceRepository(
  store: InstallationStore,
  agentId: string,
  directMailEnabled: boolean,
  calendarEvidenceEnabled = false,
  textSource: SyntheticTextReceiptSource | null = null,
): RelationshipCadenceRepository &
  WeeklyReconnectRepository &
  EncounterRepository &
  TextReceiptRepository & {
    readWeeklyActivity(asOf: Date): ReturnType<typeof readFirestoreWeeklyReconnectCandidates>;
  } {
  async function loadOwner(tx: Transaction) {
    const rows = await tx.get(store.collection('agents').limit(2));
    const owner = rows.docs[0];
    if (
      rows.size !== 1 ||
      owner?.id !== documentKey(agentId) ||
      owner.get('id') !== agentId ||
      typeof owner.get('email') !== 'string' ||
      typeof owner.get('timezone') !== 'string'
    )
      throw new Error('Cadence owner is unavailable');
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    return {
      mailbox: directMailEnabled ? (owner.get('email') as string).trim().toLowerCase() : null,
      timeZone: owner.get('timezone') as string,
      weeklyReconnect: owner.get('weeklyReconnect'),
      ref: owner.ref,
    };
  }

  function contact(snapshot: DocumentSnapshot): CadenceContact | null {
    if (!snapshot.exists) return null;
    const row = decodeRecord<CadenceContact & { agentId?: string }>(snapshot.data());
    if (row.agentId !== undefined && row.agentId !== agentId) return null;
    if (
      !row.id ||
      snapshot.id !== documentKey(row.id) ||
      typeof row.name !== 'string' ||
      typeof row.trust !== 'string' ||
      !Array.isArray(row.emails) ||
      row.emails.some((email) => typeof email !== 'string')
    )
      throw new Error('Malformed cadence contact');
    return row;
  }

  async function loadContacts(tx: Transaction): Promise<CadenceContact[]> {
    const rows = await tx.get(
      store
        .collection('contacts')
        .select(
          'id',
          'agentId',
          'name',
          'trust',
          'identityAuthority',
          'emails',
          'relationshipCadence',
          'phones',
          'phoneImportReceipts',
          'relationshipTextReceipt',
          'relationshipEncounter',
        )
        .limit(CADENCE_PERSON_LIMIT + 1),
    );
    if (rows.size > CADENCE_PERSON_LIMIT) throw new Error('Cadence contact limit reached');
    return rows.docs.flatMap((snapshot) => {
      const row = contact(snapshot);
      return row ? [row] : [];
    });
  }

  async function calendarState(tx: Transaction) {
    if (!calendarEvidenceEnabled) return null;
    try {
      return await readFirestoreEncounterCalendar(tx, store, agentId);
    } catch {
      return null;
    }
  }

  async function mailSourcesVisible(
    tx: Transaction,
    rows: NonNullable<WeeklyReconnectState['batch']>['suggestions'],
  ) {
    // The cadence index can outlive a hidden admitted message.
    for (const row of rows) {
      if ((row.sourceKind ?? 'email') !== 'email') continue;
      const [ingest] = await tx.getAll(store.doc('emailIngest', row.sourceRef), {
        fieldMask: ['id', 'agentId', 'admittedSourceId', 'channelMessageId'],
      });
      const messageId = ingest?.get('admittedSourceId');
      const channelId = ingest?.get('channelMessageId');
      if (
        ingest?.get('id') !== row.sourceRef ||
        ingest.get('agentId') !== agentId ||
        typeof messageId !== 'string' ||
        typeof channelId !== 'string'
      )
        return false;
      const [message] = await tx.getAll(store.doc('messages', messageId), {
        fieldMask: ['id', 'hiddenAt', 'channelMessageId'],
      });
      if (
        !message ||
        message.get('id') !== messageId ||
        message.get('hiddenAt') != null ||
        message.get('channelMessageId') !== channelId
      )
        return false;
    }
    return true;
  }

  // A batch holds at most three suggestions. A hidden message should only
  // remove the feedback controls for its own row, leaving siblings actionable.
  async function unavailableFeedback(
    tx: Transaction,
    state: WeeklyReconnectState,
    cadence: Awaited<ReturnType<typeof readCadence>> | null,
  ) {
    const missing = new Set<string>();
    if (!cadence) return missing;
    for (const row of state.batch?.suggestions ?? []) {
      const current = cadence.people.find((person) => person.personId === row.personId);
      if (
        current?.lastObservedContact?.sourceRef !== row.sourceRef ||
        !(await mailSourcesVisible(tx, [row]).catch(() => false))
      )
        missing.add(row.personId);
    }
    return missing;
  }

  async function readCadence(
    tx: Transaction,
    owner: Awaited<ReturnType<typeof loadOwner>>,
    asOf: Date,
  ) {
    const contacts = await loadContacts(tx);
    const senders = [...cadenceAuthorizedSenders(contacts, owner.mailbox).keys()];
    let mail: CadenceMail[] | null = [];
    if (owner.mailbox && senders.length) {
      // Equality-only filters use existing Firestore indexes. Scan bounded
      // batches and fail closed if the active subset cannot be read fully.
      for (let start = 0; start < senders.length; start += 30) {
        const rows = await tx.get(
          store
            .collection('emailIngest')
            .where('fromEmail', 'in', senders.slice(start, start + 30))
            .where('agentId', '==', agentId)
            .where('mailbox', '==', owner.mailbox)
            .where('ingestMode', '==', 'direct')
            .select(...cadenceMailFields)
            .limit(CADENCE_MAIL_LIMIT - mail.length + 1),
        );
        if (rows.size + mail.length > CADENCE_MAIL_LIMIT) {
          mail = null;
          break;
        }
        for (const snapshot of rows.docs) {
          const row = decodeRecord<CadenceMail>(snapshot.data());
          if (row.id && snapshot.id === documentKey(row.id)) mail.push(row);
        }
      }
    }
    return readRelationshipCadence({
      agentId,
      mailbox: owner.mailbox,
      timeZone: owner.timeZone,
      contacts,
      mail,
      texts: cadenceTextReceipts(contacts, agentId, textSource, asOf),
      encounters: cadenceEncounters(
        contacts,
        contacts.some((person) => person.relationshipEncounter?.withdrawnAt === null)
          ? await calendarState(tx)
          : null,
        agentId,
        asOf,
      ),
      asOf,
    });
  }

  return {
    async getPersonSettings(personId, now = new Date()) {
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const people = await loadContacts(tx);
        const settings = personCadenceSettings(personId, owner.mailbox, people);
        const person = people.find((row) => row.id === personId);
        if (!settings || !person) return settings;
        const source =
          person.relationshipEncounter && !person.relationshipEncounter.withdrawnAt
            ? await calendarState(tx)
            : null;
        const encounter = person.relationshipEncounter
          ? encounterView(person, people, source, agentId, now)
          : null;
        const textReceipt = textReceiptView(person, people, agentId, textSource, now);
        return {
          ...settings,
          ...(encounter ? { encounter } : {}),
          ...(textReceipt ? { textReceipt } : {}),
        };
      });
    },
    read(asOf) {
      return store.db.runTransaction(async (tx) => readCadence(tx, await loadOwner(tx), asOf));
    },
    readWeekly(now) {
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        const available = owner.mailbox !== null;
        const cadence =
          available && weeklyReconnectNeedsEvidence(state, owner.timeZone, now)
            ? await readCadence(tx, owner, now)
            : null;
        return weeklyReconnectView(
          state,
          owner.timeZone,
          available,
          now,
          cadence,
          agentId,
          await unavailableFeedback(tx, state, cadence),
        );
      });
    },
    readWeeklyActivity(asOf) {
      return readWeeklyReconnectCandidateEvidence(store, agentId, asOf, async (tx, batch) => {
        const owner = await loadOwner(tx);
        if (!owner.mailbox) return false;
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        const view = weeklyReconnectView(
          state,
          owner.timeZone,
          true,
          asOf,
          await readCadence(tx, owner, asOf),
          agentId,
        );
        if (view.suggestions.length !== batch.suggestions.length) return false;
        return mailSourcesVisible(tx, batch.suggestions);
      });
    },
    updateWeekly(command, now) {
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        const available = owner.mailbox !== null;
        const cadence =
          available &&
          !(command.kind === 'consent' && !command.enabled) &&
          weeklyReconnectNeedsEvidence(state, owner.timeZone, now)
            ? await readCadence(tx, owner, now)
            : null;
        const unavailable = await unavailableFeedback(tx, state, cadence);
        const result = updateWeeklyReconnect(
          state,
          command,
          owner.timeZone,
          available,
          now,
          cadence,
          command.kind === 'feedback' && unavailable.has(command.personId) ? undefined : agentId,
        );
        if (result.state !== state)
          tx.update(owner.ref, { weeklyReconnect: encodeRecord(result.state) });
        return {
          ok: result.ok,
          view: weeklyReconnectView(
            result.state,
            owner.timeZone,
            available,
            now,
            cadence,
            agentId,
            unavailable,
          ),
        };
      });
    },
    produce(occurrence, now) {
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        if (
          !state.enabledSince ||
          state.enabledSince > occurrence.dueAt.toISOString() ||
          !owner.mailbox
        )
          return 'skipped';
        const snapshot = await tx.get(store.doc('schedules', occurrence.scheduleId));
        const schedule = decodeRecord<Records['schedules'] | undefined>(snapshot.data());
        if (
          schedule?.agentId !== agentId ||
          !reconnectOccurrenceIsCurrent(schedule, occurrence, owner.timeZone, now)
        )
          return 'skipped';
        const week = reconnectWeek(owner.timeZone, now);
        if (state.batch && state.batch.week >= week)
          return state.batch.week === week && state.batch.suggestions.length ? 'saved' : 'quiet';
        const batch = buildReconnectBatch(
          state,
          await readCadence(tx, owner, now),
          occurrence.occurrenceId,
          true,
        );
        if (occurrence.taskId && batch.suggestions.length) {
          batch.noModelDispatch = {
            taskId: occurrence.taskId,
            digest: weeklyReconnectPublicationDigest(
              agentId,
              state.consentVersion,
              occurrence.taskId,
              batch,
            ),
          };
        }
        tx.update(owner.ref, { weeklyReconnect: encodeRecord({ ...state, batch }) });
        return batch.suggestions.length ? 'saved' : 'quiet';
      });
    },
    previewEncounter(event, now) {
      return store.db.runTransaction(async (tx) => {
        await loadOwner(tx);
        return encounterOptions(event, await loadContacts(tx), now);
      });
    },
    confirmEncounter(event, personId, review, now) {
      return store.db.runTransaction(async (tx) => {
        await loadOwner(tx);
        const ref = store.doc('contacts', personId);
        const person = contact(await tx.get(ref));
        if (!person) return false;
        const value = confirmEncounterOption(
          event,
          person,
          await loadContacts(tx),
          review,
          await calendarState(tx),
          agentId,
          now,
        );
        if (!value) return false;
        tx.update(ref, encodeRecord({ relationshipEncounter: value, updatedAt: store.now() }));
        return true;
      });
    },
    withdrawEncounter(personId, revision, now) {
      return store.db.runTransaction(async (tx) => {
        await loadOwner(tx);
        const ref = store.doc('contacts', personId);
        const person = contact(await tx.get(ref));
        const saved = person && savedEncounter(person);
        if (!saved || encounterRevision(saved) !== revision) return false;
        const value = withdrawRelationshipEncounter(saved, now);
        tx.update(ref, encodeRecord({ relationshipEncounter: value, updatedAt: store.now() }));
        return true;
      });
    },
    decideTextReceipt(personId, command, now) {
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const ref = store.doc('contacts', personId);
        const person = contact(await tx.get(ref));
        if (!person || person.trust === 'owner') return null;
        const directory = command.action === 'withdraw' ? [] : await loadContacts(tx);
        const decision = decideContactTextReceipt(
          person,
          directory,
          agentId,
          textSource,
          command,
          now,
          owner.timeZone,
        );
        if (decision.outcome === 'conflict') return null;
        if (decision.outcome === 'unchanged') return decision.state.revision;
        tx.update(
          ref,
          encodeRecord({ relationshipTextReceipt: decision.state, updatedAt: store.now() }),
        );
        return decision.state.revision;
      });
    },
    async savePreference(personId, input, previous) {
      const choice = relationshipCadencePreference.nullable().parse(input);
      const expected = relationshipCadencePreference.nullable().parse(previous);
      return store.db.runTransaction(async (tx) => {
        const owner = await loadOwner(tx);
        const ref = store.doc('contacts', personId);
        const person = contact(await tx.get(ref));
        if (!person || person.trust === 'owner') return false;
        const current = cadencePreference(person);
        if (sameCadencePreference(current, choice)) return true;
        if (!sameCadencePreference(current, expected)) return false;
        if (
          choice &&
          (choice.mailbox !== owner.mailbox ||
            !cadenceSenderIsConfirmed(person, choice.sender, await loadContacts(tx)))
        )
          return false;
        tx.update(ref, encodeRecord({ relationshipCadence: choice, updatedAt: store.now() }));
        return true;
      });
    },
  };
}
