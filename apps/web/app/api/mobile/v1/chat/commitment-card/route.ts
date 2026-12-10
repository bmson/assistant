import { loadConfig } from '@assistant/config';
import {
  commitmentCardBinding,
  commitmentDueMomentKey,
  commitmentReminderOperationId,
} from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  getCommitmentReminderService,
  hasCurrentCommitmentDueOccurrence,
  savedCommitmentCardParts,
} from '@/lib/server';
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
    !/^(?:evening-commitment|commitment-due):[^\s/]{1,180}$/.test(cardId)
  )
    return mobileJson({ error: 'Invalid saved commitment card' }, { status: 400 });
  const apply = request.method === 'POST';
  if (apply) {
    const body = await readMobileMutationBody(request, [], { allowEmptyObject: true });
    if (!body.ok) return body.response;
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
  const agentId = owner.ownerId;
  const parts = await savedCommitmentCardParts(agentId, conversationId, messageId);
  const cards = parts.filter(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'proactive-alert' &&
      part.data?.category === 'commitment' &&
      part.data?.id === cardId,
  );
  const [card] = cards;
  const binding = commitmentCardBinding.safeParse(card?.data?.commitmentAction);
  const unavailable = () => mobileJson({ error: 'Commitment card unavailable' }, { status: 404 });
  if (!binding.success || cards.length !== 1 || card.data.dueAt !== binding.data.dueAt)
    return unavailable();
  const { id, dueAt } = binding.data;
  if (
    cardId.startsWith('commitment-due:')
      ? cardId !== commitmentDueMomentKey(id, new Date(dueAt))
      : !cardId.startsWith(`evening-commitment:${id}:`)
  )
    return unavailable();
  const decision = {
    ...binding.data,
    operationId: commitmentReminderOperationId(agentId, binding.data),
  };
  const service = getCommitmentReminderService(agentId);
  const receipt = await service.decide('resolve-reminder', decision, apply);
  if (receipt) return mobileJson({ status: 'done', receipt });
  return !apply && (await hasCurrentCommitmentDueOccurrence({ agentId, ...binding.data }))
    ? mobileJson({ status: 'active' })
    : unavailable();
}

export const GET = handle;
export const POST = handle;
