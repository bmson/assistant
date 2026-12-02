import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { InstallationStore } from '@assistant/firestore';
import type { CardFormSubmission } from '@assistant/persistence/card-form';

export async function seedSavedPlanningCard(store: InstallationStore, ownerId: string) {
  const now = new Date();
  const submission = {
    protocol: 'card-form-v1',
    conversationId: randomUUID(),
    cardId: randomUUID(),
    expectedRevisionId: randomUUID(),
    formId: 'planning',
    operationId: randomUUID(),
    values: { destination: 'Fable Harbor', confirmed: true },
    ownerMessageText: 'Draft an itinerary for a fictional visit to Fable Harbor.',
  } satisfies CardFormSubmission;
  const batch = store.db.batch();
  batch.set(store.doc('agents', ownerId), {
    id: ownerId,
    name: 'Synthetic planning owner',
    createdAt: now,
    updatedAt: now,
  });
  batch.set(store.doc('conversations', submission.conversationId), {
    id: submission.conversationId,
    agentId: ownerId,
    channel: 'chat',
    trust: 'owner',
    isPrimary: false,
    archivedAt: null,
    updatedAt: now,
  });
  batch.set(store.doc('generatedCards', submission.cardId), {
    id: submission.cardId,
    agentId: ownerId,
    conversationId: submission.conversationId,
    status: 'active',
    currentRevisionId: submission.expectedRevisionId,
    expiresAt: null,
    dismissedAt: null,
    updatedAt: now,
  });
  batch.set(store.doc('generatedCardRevisions', submission.expectedRevisionId), {
    id: submission.expectedRevisionId,
    cardId: submission.cardId,
    version: 1,
    spec: {
      version: 1,
      title: 'Fictional itinerary',
      accessibilityLabel: 'Fictional itinerary',
      facts: [{ id: 'destination', value: 'Fable Harbor', source: 'Fictional planning fixture' }],
      blocks: [
        {
          type: 'form',
          id: submission.formId,
          title: 'Itinerary preferences',
          serverAction: 'submit_owner_chat_turn',
          submitLabel: 'Continue',
          warningFactIds: [],
          fields: [
            {
              id: 'destination',
              type: 'text',
              label: 'Destination',
              required: true,
              sensitive: false,
            },
            { id: 'confirmed', type: 'boolean', label: 'Ready', required: true, sensitive: false },
          ],
        },
      ],
      actions: [],
      sourceLabel: 'Synthetic planning fixture',
    },
  });
  await batch.commit();
  return submission;
}

export async function verifySavedCardForm(
  store: InstallationStore,
  ownerId: string,
  submission: CardFormSubmission,
  send: (body: string, authenticated: boolean) => Promise<Response>,
) {
  const requestBody = JSON.stringify(submission);
  assert.equal((await send(requestBody, false)).status, 401);
  const first = await send(requestBody, true);
  const firstReceipt = await first.json();
  assert.equal(first.status, 202, JSON.stringify(firstReceipt));
  assert.equal(firstReceipt.ok, true);
  assert.equal(firstReceipt.created, true);
  assert.equal(firstReceipt.dispatch, 'outbox');
  assert.equal(firstReceipt.taskStatus, 'pending');
  assert.equal(typeof firstReceipt.taskId, 'string');
  assert.equal(typeof firstReceipt.messageId, 'string');
  assert.ok(firstReceipt.messageCursor?.endsWith(`|${firstReceipt.messageId}`));

  async function readSavedRecords() {
    const [messages, tasks, queue] = await Promise.all([
      store.collection('messages').get(),
      store.collection('tasks').get(),
      store.collection('outbox').get(),
    ]);
    assert.deepEqual([messages.size, tasks.size, queue.size], [1, 1, 1]);
    const message = messages.docs[0];
    const task = tasks.docs[0];
    const queued = queue.docs[0];
    assert.equal(message.get('id'), firstReceipt.messageId);
    assert.equal(message.get('conversationId'), submission.conversationId);
    assert.equal(message.get('taskId'), firstReceipt.taskId);
    assert.equal(message.get('role'), 'user');
    assert.equal(message.get('origin'), 'owner');
    assert.equal(message.get('text'), submission.ownerMessageText);
    assert.equal(task.get('id'), firstReceipt.taskId);
    assert.equal(task.get('agentId'), ownerId);
    assert.equal(task.get('conversationId'), submission.conversationId);
    assert.equal(task.get('status'), 'pending');
    assert.equal(task.get('trigger.payload.cardFormAdmission.operationId'), submission.operationId);
    assert.equal(task.get('trigger.payload.cardFormAdmission.messageId'), firstReceipt.messageId);
    assert.equal(task.get('queueGeneration'), firstReceipt.queueGeneration);
    assert.equal(queued.get('taskId'), firstReceipt.taskId);
    assert.equal(queued.get('generation'), firstReceipt.queueGeneration);
    assert.equal(queued.get('status'), 'pending');
    assert.equal(queued.get('attempts'), 0);
    return {
      counts: { ownerMessages: messages.size, tasks: tasks.size, queueEntries: queue.size },
      message: { documentId: message.id, ...message.data() },
      task: { documentId: task.id, ...task.data() },
      queueEntry: { documentId: queued.id, ...queued.data() },
    };
  }

  const saved = await readSavedRecords();
  const replay = await send(requestBody, true);
  const replayReceipt = await replay.json();
  assert.equal(replay.status, 200, JSON.stringify(replayReceipt));
  assert.deepEqual(replayReceipt, { ...firstReceipt, created: false, dispatch: null });
  const replaySaved = await readSavedRecords();
  assert.deepEqual(replaySaved, saved);
  return {
    submission,
    first: { status: first.status, receipt: firstReceipt, saved },
    replay: { status: replay.status, receipt: replayReceipt, saved: replaySaved },
  };
}
