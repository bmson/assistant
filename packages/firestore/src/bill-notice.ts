import {
  admittedBillEmailEvidence,
  type BillNoticeScope,
  type BillNoticeSnooze,
  type BillNoticeState,
  billNoticeDisplay,
  billNoticeSnoozeMs,
  billNoticeSnoozeReceipt,
  emailBillStatus,
  pulseNoticeMessageId,
  type Records,
} from '@assistant/persistence';
import { readFirestoreBillEvidenceRows } from './bill-email-evidence.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import {
  decodeRecord,
  documentKey,
  encodeRecord,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

type Ingest = Records['emailIngest'];
type CardPart = { type: 'data-card'; data: Record<string, unknown> };
function isBillCard(part: unknown, cardId: string): part is CardPart {
  if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'data-card')
    return false;
  if (!('data' in part) || !part.data || typeof part.data !== 'object') return false;
  return 'id' in part.data && part.data.id === cardId;
}

const billMailLink = /^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/([A-Za-z0-9_-]{1,180})$/;

function sourceIsNewer(candidate: Ingest, source: Ingest) {
  const difference =
    (candidate.providerReceivedAt ?? candidate.createdAt).getTime() -
    (source.providerReceivedAt ?? source.createdAt).getTime();
  return (
    difference > 0 ||
    (difference === 0 &&
      (candidate.providerMessageId ?? candidate.channelMessageId).localeCompare(
        source.providerMessageId ?? source.channelMessageId,
      ) > 0)
  );
}

export async function firestoreBillNotice(
  store: InstallationStore,
  agentId: string,
  scope: BillNoticeScope,
  choice?: BillNoticeSnooze,
): Promise<BillNoticeState | null> {
  if (scope.messageId !== pulseNoticeMessageId(agentId, scope.cardId)) return null;
  const messageRef = store.doc('messages', scope.messageId);
  const momentId = proactiveMomentDocumentId(agentId, scope.cardId);
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    const [chat, saved, moment] = await Promise.all([
      tx.get(store.doc('conversations', scope.conversationId)),
      tx.get(messageRef),
      tx.get(store.doc('proactiveMoments', momentId)),
    ]);
    const message = decodeRecord<Records['messages'] | undefined>(saved.data());
    const delivery = decodeRecord<Records['proactiveMoments'] | undefined>(moment.data());
    const now = store.now();
    if (
      chat.get('id') !== scope.conversationId ||
      chat.get('agentId') !== agentId ||
      chat.get('channel') !== 'chat' ||
      message?.id !== scope.messageId ||
      message.conversationId !== scope.conversationId ||
      message.role !== 'assistant' ||
      message.origin !== 'assistant' ||
      message.hiddenAt ||
      !Array.isArray(message.parts) ||
      !(message.createdAt instanceof Date) ||
      delivery?.id !== momentId ||
      delivery.agentId !== agentId ||
      delivery.kind !== 'bill-due' ||
      delivery.momentKey !== scope.cardId ||
      !(delivery.deliveredAt instanceof Date) ||
      delivery.deliveredAt.getTime() !== message.createdAt.getTime() ||
      message.createdAt > now
    )
      return null;

    const matches = message.parts.filter((part: unknown) => isBillCard(part, scope.cardId));
    const [part] = matches;
    if (matches.length !== 1 || !part) return null;
    const card = part.data;
    if (card.kind !== 'proactive-alert' || card.category !== 'email') return null;
    const providerId =
      typeof card.billSourceURL === 'string' && billMailLink.exec(card.billSourceURL)?.[1];
    if (!providerId) return null;

    const identity = scope.cardId.slice('bill-due:'.length);
    const evidence = await readFirestoreBillEvidenceRows(store, agentId, identity, tx);
    const sources = evidence?.filter(
      (row) =>
        row.providerMessageId === providerId && row.channelMessageId === `gmail:${providerId}`,
    );
    const source = sources?.[0];
    if (!evidence || sources?.length !== 1 || !source?.providerThreadId || !source.actionable)
      return null;
    const invoice = admittedBillEmailEvidence(source);
    if (
      invoice?.kind !== 'invoice' ||
      invoice.identity !== identity ||
      !source.providerReceivedAt ||
      source.providerReceivedAt > message.createdAt ||
      emailBillStatus(invoice, evidence, now).kind !== 'due' ||
      evidence.some((row) => row.billEvidence?.kind === 'invoice' && sourceIsNewer(row, source))
    )
      return null;
    const { title, summary } = billNoticeDisplay(invoice);
    if (card.title !== title || card.summary !== summary) return null;

    const thread = await tx.get(
      store
        .collection('emailIngest')
        .where('agentId', '==', agentId)
        .where('providerThreadId', '==', source.providerThreadId)
        .limit(1001),
    );
    if (
      thread.size > 1000 ||
      thread.docs.some((doc) => {
        const row = decodeRecord<Ingest>(doc.data());
        return (
          typeof row.id !== 'string' ||
          documentKey(row.id) !== doc.id ||
          row.agentId !== agentId ||
          row.providerThreadId !== source.providerThreadId ||
          sourceIsNewer(row, source)
        );
      })
    )
      return null;

    const parsed = billNoticeSnoozeReceipt.safeParse(card.billNoticeSnooze);
    if (!parsed.success && card.billNoticeSnooze !== undefined) return null;
    const receipt = parsed.success ? parsed.data : null;
    const version = receipt ? receipt.expectedVersion + 1 : 0;
    const remainingMs = receipt ? Math.max(0, Date.parse(receipt.snoozedUntil) - now.getTime()) : 0;
    const snoozed = remainingMs > 0;
    if (
      !choice ||
      choice.operationId === receipt?.operationId ||
      choice.expectedVersion !== version ||
      snoozed
    )
      return { version, status: snoozed ? 'snoozed' : 'active', remainingMs, receipt };

    const next = {
      ...choice,
      snoozedUntil: new Date(now.getTime() + billNoticeSnoozeMs).toISOString(),
    };
    const updated = { ...part, data: { ...card, billNoticeSnooze: next } };
    tx.update(
      messageRef,
      encodeRecord({
        parts: message.parts.map((item: unknown) => (item === part ? updated : item)),
      }),
    );
    return {
      version: version + 1,
      status: 'snoozed',
      remainingMs: billNoticeSnoozeMs,
      receipt: next,
    };
  });
}
