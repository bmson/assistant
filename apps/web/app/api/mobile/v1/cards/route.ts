import { listSavedCards } from '@assistant/application/cards';
import { getAgentIdentity, getGeneratedCards } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const cardId = new URL(request.url).searchParams.get('cardId');
  if (cardId !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cardId))
    return mobileJson({ error: 'invalid card id' }, { status: 400 });
  const agent = await getAgentIdentity();
  const cards = agent.id
    ? await listSavedCards(
        getGeneratedCards(),
        agent.id,
        cardId ? [cardId.toLowerCase()] : undefined,
      )
    : [];
  if (cardId && cards.length === 0)
    return mobileJson({ error: 'card unavailable' }, { status: 404 });
  return mobileJson({
    cards: cards.map((card) => ({
      ...card,
      updatedAt: card.updatedAt.toISOString(),
    })),
  });
}
