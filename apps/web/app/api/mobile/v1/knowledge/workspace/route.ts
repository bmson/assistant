import { getFirestoreKnowledgeWorkspace } from '@/lib/firestore-knowledge';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  return mobileJson((await getFirestoreKnowledgeWorkspace().load()).overview);
}
