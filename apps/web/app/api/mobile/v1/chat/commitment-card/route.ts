import { loadConfig } from '@assistant/config';
import type { SavedCommitmentCardDecision } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { savedCommitmentCard } from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const conversationPattern = new RegExp(`^${uuid}$`, 'i');
const messagePattern = new RegExp(`^(?:briefing:)?${uuid}$`, 'i');

async function handle(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const query = new URL(request.url).searchParams;
  const conversationId = query.get('conversationId') ?? '';
  const messageId = query.get('messageId') ?? '';
  const cardId = query.get('cardId') ?? '';
  if (
    !conversationPattern.test(conversationId) ||
    !messagePattern.test(messageId) ||
    !/^(?:morning-commitment|evening-commitment|commitment-due):[^\s/]{1,180}$/.test(cardId)
  )
    return mobileJson({ error: 'Invalid saved commitment card' }, { status: 400 });
  let decision: SavedCommitmentCardDecision | undefined;
  if (request.method === 'POST') {
    const body = await readMobileMutationBody(request, ['action'], { allowEmptyObject: true });
    if (!body.ok) return body.response;
    if (body.value.action !== undefined && body.value.action !== 'snooze')
      return mobileJson({ error: 'Unsupported commitment action' }, { status: 400 });
    decision = body.value.action === 'snooze' ? 'snooze' : 'done';
    const config = loadConfig();
    if (
      config.RESTORE_REHEARSAL ||
      config.ASSISTANT_RELEASE_WRITES_PAUSED ||
      (config.PERSISTENCE_DRIVER === 'postgres' && config.POSTGRES_SOURCE_WRITES_FENCED)
    )
      return mobileJson({ error: 'Commitment changes are paused' }, { status: 503 });
  }
  const owner = await resolveAuthenticatedInstallationOwner();
  if (!owner.ok) return mobileJson({ error: 'Commitment unavailable' }, { status: 503 });
  const state = await savedCommitmentCard(
    { agentId: owner.ownerId, conversationId, messageId, cardId },
    decision,
  );
  return state
    ? mobileJson(state)
    : mobileJson({ error: 'Commitment card unavailable' }, { status: 404 });
}

export const GET = handle;
export const POST = handle;
