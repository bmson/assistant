import { createHash, randomUUID } from 'node:crypto';
import { applyOwnerEditorCommand } from '@assistant/application/owner-editor';
import {
  createOwnerEditorDomain,
  createPostgresOwnerEditorDomain,
} from '@assistant/application/owner-editor-domain';
import { loadConfig, parseFirestoreEmbeddingSpace } from '@assistant/config';
import {
  createFirestoreOwnerEditorDomainStorage,
  createFirestoreOwnerEditorOperationRepository,
} from '@assistant/firestore';
import { isContactIdentityRevision } from '@assistant/persistence';
import type { OwnerEditorApply, OwnerEditorScope } from '@assistant/persistence/owner-editor';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  createPostgresOwnerEditorOperationRepository,
  getDb,
  getFirestoreInstallationStore,
  getFirestoreOwnerEditorEmbedding,
  getRouter,
  loadContactRelationshipContext,
} from '@/lib/server';
import { authenticateMobileOwner, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const roles = new Set([
  'mother_of',
  'father_of',
  'parent_of',
  'child_of',
  'son_of',
  'daughter_of',
  'brother_of',
  'sister_of',
  'sibling_of',
  'spouse_of',
  'partner_of',
  'grandparent_of',
  'grandmother_of',
  'grandfather_of',
  'grandchild_of',
  'granddaughter_of',
  'grandson_of',
  'aunt_of',
  'uncle_of',
  'niece_of',
  'nephew_of',
  'cousin_of',
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  const config = loadConfig();
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER !== 'firestore' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return mobileJson({ outcome: 'unavailable' }, { status: 503 });
  const { id } = await params;
  const body = await readMobileMutationBody(request, [
    'destinationId',
    'peerId',
    'personRevision',
    'peerRevision',
    'predicate',
  ]);
  if (!body.ok) return body.response;
  const { destinationId, peerId, personRevision, peerRevision, predicate } = body.value;
  if (
    !UUID.test(id) ||
    destinationId !== id ||
    typeof peerId !== 'string' ||
    !UUID.test(peerId) ||
    peerId === id ||
    !isContactIdentityRevision(personRevision) ||
    !isContactIdentityRevision(peerRevision) ||
    typeof predicate !== 'string' ||
    !roles.has(predicate)
  )
    return mobileJson(
      { error: 'Review the two People records and the family relationship.' },
      { status: 400 },
    );

  const context = await loadContactRelationshipContext(owner.ownerId);
  if (!context) return mobileJson({ outcome: 'unavailable' }, { status: 503 });
  const issuedAt = Date.now();
  const scope: OwnerEditorScope = {
    ...context,
    command: 'add_family_relationship',
    targetId: id,
    operationId: randomUUID(),
    sessionDigest: createHash('sha256')
      .update(JSON.stringify(['mobile-contacts', owner.ownerId, owner.principal]))
      .digest('hex'),
    nonce: randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 60_000,
  };
  // An Apple related name describes the selected peer's role relative to the source.
  const apply: OwnerEditorApply = {
    command: 'add_family_relationship',
    intent: 'apply',
    version: 1,
    operationId: scope.operationId,
    subjectContactId: peerId,
    objectContactId: id,
    expectedSubjectRevision: peerRevision,
    expectedObjectRevision: personRevision,
    predicate,
    timing: 'unspecified',
    note: '',
    validity: { validFrom: null, validUntil: null },
    expectedCanonicalState: { kind: 'absent' },
  };

  let reply: Awaited<ReturnType<typeof applyOwnerEditorCommand>>;
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    reply = await applyOwnerEditorCommand({
      request: apply,
      scope,
      operations: createFirestoreOwnerEditorOperationRepository(store, owner.ownerId),
      domain: createOwnerEditorDomain({
        storage: createFirestoreOwnerEditorDomainStorage(
          store,
          owner.ownerId,
          parseFirestoreEmbeddingSpace(config.FIRESTORE_EMBEDDING_SPACE),
        ),
        router: getFirestoreOwnerEditorEmbedding(),
        scopeFamilySourceToPeople: true,
      }),
    });
  } else {
    const db = getDb();
    reply = await applyOwnerEditorCommand({
      request: apply,
      scope,
      operations: createPostgresOwnerEditorOperationRepository(db),
      domain: await createPostgresOwnerEditorDomain({
        db,
        router: getRouter(),
        scopeFamilySourceToPeople: true,
      }),
    });
  }
  if (
    reply.authority === 'operation_receipt' &&
    (reply.outcome === 'saved' || reply.outcome === 'unchanged') &&
    reply.ids.relationId
  )
    return mobileJson({
      outcome: reply.outcome,
      relationId: reply.ids.relationId,
      destinationId: id,
      peerId,
      predicate,
    });
  return mobileJson({ outcome: reply.outcome === 'conflict' ? 'review_required' : 'unconfirmed' });
}
