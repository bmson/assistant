import { isSecurityIncidentId } from '@assistant/application/security-incidents';
import { loadConfig } from '@assistant/config';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getEmailObligationRepository, savedOwnerAssistantMessageParts } from '@/lib/server';
import {
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function handle(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const query = new URL(request.url).searchParams;
  const conversationId = query.get('conversationId') ?? '';
  const messageId = query.get('messageId') ?? '';
  const cardId = query.get('cardId') ?? '';
  if (
    !uuid.test(conversationId) ||
    !uuid.test(messageId) ||
    !/^security-incident:[0-9a-f-]{36}:r\d{1,16}$/i.test(cardId)
  )
    return mobileJson({ error: 'Invalid security card' }, { status: 400 });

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
      return mobileJson({ error: 'Security decisions are paused' }, { status: 503 });
  }
  const owner = await resolveAuthenticatedInstallationOwner();
  if (!owner.ok) return mobileJson({ error: 'Security review unavailable' }, { status: 503 });
  const agentId = owner.ownerId;
  const parts = await savedOwnerAssistantMessageParts(agentId, conversationId, messageId);
  const matches = parts.filter(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'proactive-alert' &&
      part.data?.category === 'email' &&
      part.data?.id === cardId,
  );
  const binding = matches.length === 1 ? matches[0]?.data?.securityReview : null;
  const unavailable = () => mobileJson({ error: 'Security card unavailable' }, { status: 404 });
  if (!binding || typeof binding !== 'object') return unavailable();
  const { id, revision, channelMessageId } = binding as Record<string, unknown>;
  if (
    typeof id !== 'string' ||
    !isSecurityIncidentId(id) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof channelMessageId !== 'string' ||
    !/^gmail:[A-Za-z0-9_-]{1,256}$/.test(channelMessageId) ||
    cardId !== `security-incident:${id}:r${revision}`
  )
    return unavailable();

  const repository = getEmailObligationRepository(agentId);
  const read = async () => {
    const incident = await repository.securityIncidentForMessage(agentId, channelMessageId, true);
    if (incident?.id !== id || incident.revision !== revision) return null;
    return incident.decisionRevision !== revision
      ? 'available'
      : incident.disposition === 'expected'
        ? 'expected'
        : 'reviewed';
  };
  const prior = await read();
  if (!prior) return unavailable();
  if (!apply || prior !== 'available') return mobileJson({ status: prior });
  await repository.decideSecurityIncident({
    agentId,
    incidentId: id,
    expectedRevision: revision,
    disposition: 'expected',
    reason: 'Marked expected from the saved Pulse security notice',
    sourceChannelMessageId: channelMessageId,
    now: new Date(),
  });
  const status = await read();
  if (!status) return unavailable();
  return status === 'available'
    ? mobileJson({ error: 'Security review could not be confirmed' }, { status: 409 })
    : mobileJson({ status });
}

export const GET = handle;
export const POST = handle;
