import { isDeepStrictEqual } from 'node:util';
import {
  bindGiftArrivalContact,
  confirmedGiftContact,
  emailIngestReadable,
  emailObserverMessageBody,
  type GiftArrivalSignal,
  prepareGiftArrivalEvidence,
} from '@assistant/persistence';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { agents, contacts, conversations, emailIngest, messages } from './schema.js';

export async function findPostgresGiftContact(tx: Pick<Db, 'select'>, email: string) {
  const rows = await tx
    .select()
    .from(contacts)
    .where(
      sql`exists (select 1 from unnest(${contacts.emails}) as address where lower(trim(address)) = ${email})`,
    )
    .limit(2)
    .for('share');
  return confirmedGiftContact(rows, email);
}

export async function readPostgresGiftArrivalSource(
  tx: Pick<Db, 'select'>,
  signal: GiftArrivalSignal,
  ownerEmail: string | undefined,
) {
  if (!ownerEmail || ownerEmail !== signal.issuer) return null;
  const [row] = await tx
    .select({
      ingest: emailIngest,
      parts: messages.parts,
      mailbox: agents.email,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(agents, eq(agents.id, conversations.agentId))
    .innerJoin(emailIngest, eq(emailIngest.channelMessageId, messages.channelMessageId))
    .where(
      and(
        eq(messages.id, signal.sourceRefs[0].id),
        eq(messages.origin, 'owner'),
        isNull(messages.hiddenAt),
        eq(conversations.agentId, signal.agentId),
        eq(emailIngest.agentId, signal.agentId),
        eq(emailIngest.id, signal.ingestId),
        eq(emailIngest.admittedSourceId, signal.sourceRefs[0].id),
        eq(emailIngest.admittedSourceKind, 'message'),
      ),
    )
    .for('share', { of: [agents, messages, emailIngest] });
  if (!row || row.mailbox.toLowerCase() !== signal.mailbox || !emailIngestReadable(row.ingest))
    return null;
  const body = emailObserverMessageBody(row.parts);
  const evidence =
    body && prepareGiftArrivalEvidence(row.ingest, body, signal.sourceRefs[0].id, ownerEmail);
  if (!evidence) return null;
  const contact = await findPostgresGiftContact(tx, evidence.contactEmail);
  return contact && isDeepStrictEqual(bindGiftArrivalContact(evidence, contact.id), signal)
    ? contact
    : null;
}
