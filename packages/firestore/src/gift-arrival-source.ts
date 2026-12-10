import { isDeepStrictEqual } from 'node:util';
import {
  bindGiftArrivalContact,
  confirmedGiftContact,
  emailIngestReadable,
  emailObserverMessageBody,
  type GiftArrivalSignal,
  prepareGiftArrivalEvidence,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

// Confirm uniqueness even for older People records with unnormalized addresses.
const contactLimit = 5_000;

export async function findFirestoreGiftContact(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  email: string,
) {
  const rows = await tx.get(store.collection('contacts').limit(contactLimit + 1));
  if (rows.size > contactLimit) return null;
  return confirmedGiftContact(
    rows.docs.flatMap((doc) => {
      const contact = decodeRecord<Records['contacts'] & { agentId?: string }>(doc.data());
      return typeof contact.id === 'string' &&
        documentKey(contact.id) === doc.id &&
        (contact.agentId === undefined || contact.agentId === agentId) &&
        typeof contact.name === 'string' &&
        Array.isArray(contact.emails) &&
        contact.emails.every((address) => typeof address === 'string')
        ? [contact]
        : [];
    }),
    email,
  );
}

export async function readFirestoreGiftArrivalSource(
  store: InstallationStore,
  tx: Transaction,
  signal: GiftArrivalSignal,
  ownerEmail: string | undefined,
) {
  if (!ownerEmail || ownerEmail !== signal.issuer) return null;
  const id = signal.sourceRefs[0].id;
  const message = await tx.get(store.doc('messages', id));
  const conversationId = message.get('conversationId');
  const channelMessageId = message.get('channelMessageId');
  if (
    message.get('id') !== id ||
    message.get('origin') !== 'owner' ||
    message.get('hiddenAt') != null ||
    typeof channelMessageId !== 'string' ||
    typeof conversationId !== 'string'
  )
    return null;
  const [conversation, owner, row] = await Promise.all([
    tx.get(store.doc('conversations', conversationId)),
    tx.get(store.doc('agents', signal.agentId)),
    tx.get(
      store
        .collection('emailIngest')
        .where('agentId', '==', signal.agentId)
        .where('channelMessageId', '==', channelMessageId)
        .limit(2),
    ),
  ]);
  const mailbox = owner.get('email');
  if (
    conversation.get('agentId') !== signal.agentId ||
    owner.get('id') !== signal.agentId ||
    typeof mailbox !== 'string' ||
    mailbox.toLowerCase() !== signal.mailbox ||
    row.size !== 1
  )
    return null;
  const ingest = decodeRecord<Records['emailIngest']>(row.docs[0]?.data());
  if (
    ingest.id !== signal.ingestId ||
    ingest.admittedSourceId !== id ||
    ingest.admittedSourceKind !== 'message' ||
    !emailIngestReadable(ingest)
  )
    return null;
  const body = emailObserverMessageBody(message.get('parts'));
  const evidence = body && prepareGiftArrivalEvidence(ingest, body, id, ownerEmail);
  if (!evidence) return null;
  const contact = await findFirestoreGiftContact(store, tx, signal.agentId, evidence.contactEmail);
  return contact && isDeepStrictEqual(bindGiftArrivalContact(evidence, contact.id), signal)
    ? contact
    : null;
}
