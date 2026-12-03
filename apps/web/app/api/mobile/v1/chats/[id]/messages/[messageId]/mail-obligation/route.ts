import { isPulseMailFeedbackReason } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getChatApplication } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; messageId: string }> };

export async function GET(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id, messageId } = await params;
  const chat = getChatApplication();
  const result = await chat.pulseMailCard(id, messageId);
  if (!result) return mobileJson({ error: 'Card not found' }, { status: 404 });
  const readback = await chat.pulseMailFeedback(id, messageId);
  return readback
    ? mobileJson({ ...result, ...readback, supportsFeedback: true })
    : mobileJson({ error: 'Card not found' }, { status: 404 });
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id, messageId } = await params;
  const body = await readMobileMutationBody(request, [
    'decision',
    'expectedVersion',
    'reason',
    'operationId',
  ]);
  if (!body.ok) return body.response;
  const { decision, expectedVersion, reason, operationId } = (body.value ?? {}) as {
    decision?: unknown;
    expectedVersion?: unknown;
    reason?: unknown;
    operationId?: unknown;
  };
  if (reason !== undefined || operationId !== undefined) {
    if (
      decision !== undefined ||
      expectedVersion !== undefined ||
      !isPulseMailFeedbackReason(reason) ||
      typeof operationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)
    )
      return mobileJson(
        { error: 'A valid feedback reason and submission ID are required' },
        { status: 400 },
      );
    const result = await getChatApplication().pulseMailFeedback(id, messageId, {
      reason,
      operationId: operationId.toLowerCase(),
    });
    if (!result?.feedback) return mobileJson({ error: 'Card not found' }, { status: 404 });
    return mobileJson(result, {
      status:
        result.feedback.operationId === operationId.toLowerCase() &&
        result.feedback.reason === reason
          ? 200
          : 409,
    });
  }
  if (
    (decision !== 'snooze' && decision !== 'resolve' && decision !== 'reopen') ||
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0
  ) {
    return mobileJson({ error: 'A valid decision and version are required' }, { status: 400 });
  }
  const result = await getChatApplication().pulseMailCard(id, messageId, {
    decision,
    expectedVersion,
  });
  return result ? mobileJson(result) : mobileJson({ error: 'Card not found' }, { status: 404 });
}
