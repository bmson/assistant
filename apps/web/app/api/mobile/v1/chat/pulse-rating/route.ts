import { loadConfig } from '@assistant/config';
import {
  isPulseCardVerdict,
  isPulseMailFeedbackReason,
  type PulseCardRatingChoice,
} from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getChatApplication } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

async function handle(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const query = new URL(request.url).searchParams;
  const target = {
    conversationId: query.get('conversationId') ?? '',
    messageId: query.get('messageId') ?? '',
    cardId: query.get('cardId') ?? '',
  };
  let choice: PulseCardRatingChoice | undefined;
  if (request.method === 'POST') {
    const config = loadConfig();
    if (
      config.RESTORE_REHEARSAL ||
      config.ASSISTANT_RELEASE_WRITES_PAUSED ||
      (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
    )
      return mobileJson({ error: 'Card feedback is paused' }, { status: 503 });
    const body = await readMobileMutationBody(request, [
      'verdict',
      'expectedRevision',
      'operationId',
      'reason',
    ]);
    if (!body.ok) return body.response;
    const { verdict, expectedRevision, operationId, reason } = body.value;
    if (
      !isPulseCardVerdict(verdict) ||
      typeof expectedRevision !== 'number' ||
      typeof operationId !== 'string' ||
      (reason !== undefined && (verdict !== 'not_useful' || !isPulseMailFeedbackReason(reason)))
    )
      return mobileJson({ error: 'Invalid card feedback' }, { status: 400 });
    choice = { verdict, expectedRevision, operationId, ...(reason ? { reason } : {}) };
  }
  const result = await getChatApplication().pulseCardRating(target, choice);
  return result
    ? mobileJson(result)
    : mobileJson({ error: 'Card unavailable for rating' }, { status: 404 });
}

export const GET = handle;
export const POST = handle;
