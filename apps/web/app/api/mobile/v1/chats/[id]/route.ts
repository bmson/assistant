import type { ChatConversationViewInput } from '@assistant/application';
import {
  commitmentDueMomentKey,
  isCanonicalNotificationDueAt,
  isSavedNotificationMessageId,
  isSavedNotificationMessageKind,
} from '@assistant/persistence';
import { projectMobileCardCapabilities } from '@/lib/mobile-card-capabilities';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  getChatApplication,
  hasCurrentCommitmentDueOccurrence,
  readOrDecideDeliveryNotice,
} from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid chat id' }, { status: 400 });
  const { searchParams } = new URL(request.url);
  const messageId = searchParams.get('messageId');
  const kind = searchParams.get('messageKind');
  const agentId = searchParams.get('agentId');
  const commitmentId = searchParams.get('commitmentId')?.toLowerCase();
  const dueAt = searchParams.get('commitmentDueAt');
  const shipmentCardId = searchParams.get('shipmentCardId');
  const input: ChatConversationViewInput = {};
  if (shipmentCardId !== null) {
    if (
      kind !== null ||
      agentId !== null ||
      commitmentId !== undefined ||
      dueAt !== null ||
      !messageId ||
      !UUID_RE.test(messageId.toLowerCase().replace(/^briefing:/, '')) ||
      !/^delivery-today:gmail:[A-Za-z0-9_-]{1,180}$/.test(shipmentCardId)
    ) {
      return mobileJson({ error: 'invalid shipment target' }, { status: 400 });
    }
    const owner = await resolveAuthenticatedInstallationOwner();
    if (!owner.ok) return mobileJson({ error: 'Delivery notice unavailable' }, { status: 503 });
    const state = await readOrDecideDeliveryNotice({
      agentId: owner.ownerId,
      conversationId: id.toLowerCase(),
      messageId: messageId.toLowerCase(),
      cardId: shipmentCardId,
    });
    if (!state || state.status === 'past')
      return mobileJson({ error: 'Delivery notice unavailable' }, { status: 404 });
    input.messageId = messageId.toLowerCase();
    input.shipmentCardId = shipmentCardId;
  } else if (kind !== null || agentId !== null) {
    if (
      !isSavedNotificationMessageKind(kind) ||
      !agentId ||
      agentId.length > 128 ||
      !messageId ||
      !isSavedNotificationMessageId(kind, messageId)
    )
      return mobileJson({ error: 'invalid saved message target' }, { status: 400 });
    input.savedMessageTarget = {
      kind,
      agentId,
      conversationId: id.toLowerCase(),
      messageId: messageId.toLowerCase(),
    };
  } else if (messageId !== null) {
    if (!UUID_RE.test(messageId))
      return mobileJson({ error: 'invalid message id' }, { status: 400 });
    input.messageId = messageId.toLowerCase();
  }
  let commitmentKey: string | undefined;
  if (commitmentId !== undefined || dueAt !== null) {
    if (
      !messageId ||
      !UUID_RE.test(messageId) ||
      input.savedMessageTarget !== undefined ||
      !commitmentId ||
      !UUID_RE.test(commitmentId) ||
      !dueAt ||
      !isCanonicalNotificationDueAt(dueAt)
    ) {
      return mobileJson({ error: 'invalid commitment occurrence' }, { status: 400 });
    }
    const owner = await resolveAuthenticatedInstallationOwner();
    if (!owner.ok) return mobileJson({ error: 'Commitment unavailable' }, { status: 503 });
    if (
      !(await hasCurrentCommitmentDueOccurrence({
        agentId: owner.ownerId,
        id: commitmentId,
        dueAt,
      }))
    )
      return mobileJson({ error: 'Commitment occurrence unavailable' }, { status: 404 });
    commitmentKey = commitmentDueMomentKey(commitmentId, new Date(dueAt));
  }

  if (commitmentKey) input.commitmentKey = commitmentKey;
  const conversation = await getChatApplication().getChatConversation(id.toLowerCase(), input);
  return conversation
    ? mobileJson(
        projectMobileCardCapabilities(
          shipmentCardId
            ? { ...conversation, notificationShipmentCardId: shipmentCardId }
            : conversation,
          request,
        ),
      )
    : mobileJson({ error: 'chat not found' }, { status: 404 });
}

/** Archive, restore, and model selection use the same chat commands as the web UI. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid chat id' }, { status: 400 });
  const mutationBody = await readMobileMutationBody(request, ['action', 'modelId']);
  if (!mutationBody.ok) return mutationBody.response;
  const body = mutationBody.value as {
    action?: unknown;
    modelId?: unknown;
  } | null;
  try {
    if (body?.action === 'archive') {
      const result = await getChatApplication().archiveChat(id);
      if (result === 'primary') {
        return mobileJson({ error: 'The main chat cannot be archived.' }, { status: 409 });
      }
      if (result === 'active') {
        return mobileJson(
          { error: 'Finish or cancel active work before archiving this chat.' },
          { status: 409 },
        );
      }
    } else if (body?.action === 'restore') {
      await getChatApplication().restoreChat(id);
    } else if (body?.action === 'change-model') {
      if (body.modelId !== null && typeof body.modelId !== 'string') {
        return mobileJson({ error: 'modelId must be a string or null' }, { status: 400 });
      }
      await getChatApplication().changeChatModel(id, body.modelId ?? null);
    } else {
      return mobileJson(
        { error: 'action must be archive, restore, or change-model' },
        { status: 400 },
      );
    }
    return mobileJson({ ok: true });
  } catch (error) {
    return mobileJson(
      { error: error instanceof Error ? error.message : 'Chat could not be updated.' },
      { status: 409 },
    );
  }
}
