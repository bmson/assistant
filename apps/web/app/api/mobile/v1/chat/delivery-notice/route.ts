import {
  billNoticeCardId,
  type DeliveryNoticeChoice,
  deliveryNoticeChoice,
} from '@assistant/persistence';
import { readOrSnoozeBillNotice } from '@/lib/bill-notice';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { readOrDecideDeliveryNotice } from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const conversationPattern = new RegExp(`^${uuid}$`, 'i');
const messagePattern = new RegExp(`^(?:briefing:)?${uuid}$`, 'i');

async function handle(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { searchParams } = new URL(request.url);
  const conversationId = searchParams.get('conversationId') ?? '';
  const messageId = searchParams.get('messageId') ?? '';
  const cardId = searchParams.get('cardId') ?? '';
  const bill = billNoticeCardId.safeParse(cardId).success;
  if (
    !conversationPattern.test(conversationId) ||
    !messagePattern.test(messageId) ||
    (!bill && !/^delivery-today:gmail:[^\s/]{1,180}$/.test(cardId))
  ) {
    return mobileJson({ error: 'Invalid delivery notice' }, { status: 400 });
  }

  let choice: DeliveryNoticeChoice | undefined;
  if (request.method === 'POST') {
    const body = await readMobileMutationBody(request, [
      'operationId',
      'expectedVersion',
      'decision',
    ]);
    if (!body.ok) return body.response;
    const parsed = deliveryNoticeChoice.safeParse(body.value);
    if (!parsed.success || (bill && parsed.data.decision !== 'snooze'))
      return mobileJson({ error: 'Invalid delivery decision' }, { status: 400 });
    choice = parsed.data;
  }

  const owner = await resolveAuthenticatedInstallationOwner();
  if (!owner.ok) return mobileJson({ error: 'Delivery notice unavailable' }, { status: 503 });
  if (bill) {
    const result = await readOrSnoozeBillNotice(
      owner.ownerId,
      { conversationId, messageId, cardId },
      choice && { operationId: choice.operationId, expectedVersion: choice.expectedVersion },
    );
    return result
      ? mobileJson({
          ...result,
          operationId: result.receipt?.operationId ?? null,
          snoozedUntil: result.receipt?.snoozedUntil ?? null,
          canSnooze: result.status === 'active',
        })
      : mobileJson({ error: 'Delivery notice unavailable' }, { status: 404 });
  }
  const target = { agentId: owner.ownerId, conversationId, messageId, cardId, choice };
  const state = await readOrDecideDeliveryNotice(target);
  return state
    ? mobileJson(state)
    : mobileJson({ error: 'Delivery notice unavailable' }, { status: 404 });
}

export const GET = handle;
export const POST = handle;
