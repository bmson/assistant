import {
  type BillEmailEvidence,
  type EmailBillStatus,
  emailBillStatus,
  type GroundedBillWindow,
  groundedBillDueDay,
  groundedBillDueDayKey,
  groundedBillFromSource,
  groundedBillNoteId,
} from '@assistant/persistence';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { emailIngestReadableSql } from './email-ingest-readiness.js';
import {
  conversations,
  dreamNotes,
  emailIngest,
  emailObserverSources,
  messages,
  proactiveMoments,
} from './schema.js';

export async function readPostgresEmailBillStatus(
  db: Pick<Db, 'select'>,
  agentId: string,
  invoice: Extract<BillEmailEvidence, { kind: 'invoice' }>,
  now: Date,
): Promise<EmailBillStatus> {
  const rows = await db
    .select()
    .from(emailIngest)
    .where(
      and(
        eq(emailIngest.agentId, agentId),
        emailIngestReadableSql(),
        sql`${emailIngest.billEvidence}->>'identity' = ${invoice.identity}`,
      ),
    )
    .limit(51);
  if (rows.length > 50) return { kind: 'conflicting-evidence' };
  return emailBillStatus(invoice, rows, now);
}

/** Also used within the owner-notice transaction, where source rows are held through publication. */
export async function readPostgresGroundedBill(
  db: Pick<Db, 'select'>,
  agentId: string,
  channelMessageId: string,
  window: GroundedBillWindow,
) {
  const rows = await db
    .select()
    .from(emailIngest)
    .where(
      and(
        eq(emailIngest.agentId, agentId),
        eq(emailIngest.channelMessageId, channelMessageId),
        sql`NOT EXISTS (SELECT 1 FROM ${emailIngest} newer
      WHERE newer.agent_id = ${emailIngest.agentId}
        AND newer.provider_thread_id = ${emailIngest.providerThreadId}
        AND (COALESCE(newer.provider_received_at, newer.created_at), COALESCE(newer.provider_message_id, newer.channel_message_id))
          > (COALESCE(${emailIngest.providerReceivedAt}, ${emailIngest.createdAt}), COALESCE(${emailIngest.providerMessageId}, ${emailIngest.channelMessageId})))`,
      ),
    )
    .limit(2)
    .for('share');
  const row = rows[0];
  if (!row?.admittedSourceId || rows.length !== 1) return null;
  const sourceId = row.admittedSourceId;
  const [canonical] =
    row.admittedSourceKind === 'message'
      ? await db
          .select({ text: messages.text })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(
            and(
              eq(sql`${messages.id}::text`, sourceId),
              eq(messages.channelMessageId, channelMessageId),
              eq(conversations.agentId, agentId),
            ),
          )
          .for('share')
      : row.admittedSourceKind === 'automated_source'
        ? await db
            .select({ text: emailObserverSources.body })
            .from(emailObserverSources)
            .where(
              and(
                eq(sql`${emailObserverSources.id}::text`, sourceId),
                eq(emailObserverSources.channelMessageId, channelMessageId),
                eq(emailObserverSources.agentId, agentId),
              ),
            )
            .for('share')
        : [];
  const bill = canonical && groundedBillFromSource(row, canonical.text, agentId, window);
  if (
    !bill ||
    (await readPostgresEmailBillStatus(db, agentId, bill.invoice, window.now)).kind !== 'due'
  )
    return null;
  const prior = await db
    .select({ momentKey: proactiveMoments.momentKey, deliveredAt: proactiveMoments.deliveredAt })
    .from(proactiveMoments)
    .where(
      and(
        eq(proactiveMoments.agentId, agentId),
        inArray(proactiveMoments.momentKey, [bill.momentKey, groundedBillDueDayKey(bill, window)]),
      ),
    );
  return groundedBillDueDay(bill, window, prior);
}

export async function readPostgresGroundedBillNomination(
  db: Pick<Db, 'select'>,
  agentId: string,
  window: GroundedBillWindow,
) {
  const [note] = await db
    .select()
    .from(dreamNotes)
    .where(
      and(
        eq(dreamNotes.id, groundedBillNoteId(agentId, window.day)),
        eq(dreamNotes.agentId, agentId),
        eq(dreamNotes.kind, 'anticipation'),
      ),
    )
    .for('share');
  const source = note && note.expiresAt > window.now && note.refIds[0];
  if (!source) return null;
  const bill = await readPostgresGroundedBill(db, agentId, source, window);
  return bill?.revision === note.refIds[1] ? bill : null;
}
