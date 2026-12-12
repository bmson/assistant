import { getFirestoreKnowledgeWorkspace } from '@/lib/firestore-knowledge';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Native canvas transport; uses the broader source-backed overview display bounds. */
export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const params = new URL(request.url).searchParams;
  const personId = params.get('person');
  let entityId = params.get('entity');
  if ([personId, entityId].some((id) => id !== null && !UUID_RE.test(id))) {
    return mobileJson({ error: 'Invalid graph identifier.' }, { status: 400 });
  }
  const workspace = getFirestoreKnowledgeWorkspace();
  if (personId) {
    const person = await workspace.personEntity(personId);
    if (!person) return mobileJson({ error: 'Person not found.' }, { status: 404 });
    entityId = person.entityId;
    if (!entityId)
      return mobileJson({ nodes: [], edges: [], totalEdges: 0, truncated: false, focusId: null });
  }
  const input = {
    entityId: entityId ?? undefined,
    query: params.get('q') ?? '',
    includeVisibleConnections: true,
    completeOverview: true,
  };
  const snapshot = await (await workspace.load()).map(input);
  if (entityId && snapshot.nodes.length === 0) {
    const entity = await workspace.entity(entityId);
    if (!entity) return mobileJson({ error: 'Knowledge item not found.' }, { status: 404 });
    snapshot.nodes.push({
      id: entity.id,
      label: entity.label,
      kind: entity.kind,
      degree: 0,
      component: 0,
      contactId: personId,
    });
  }
  return mobileJson({ ...snapshot, focusId: entityId });
}
