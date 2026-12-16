import { listSavedCards } from '@assistant/application/cards';
import { firestoreGeneratedMailCardRatings } from '@assistant/firestore';
import { Layers3 } from 'lucide-react';
import Link from 'next/link';
import { requireOwner } from '@/auth';
import { savedCardRatingStore } from '@/lib/saved-card-ratings';
import { getAgentIdentity, getAgentTimezone, getGeneratedCards } from '@/lib/server';
import { btnSm, EmptyState, PageHeader, PageShell } from '@/lib/ui';
import { SavedCardGrid } from './saved-card-grid';

export const metadata = { title: 'Cards' };
export const dynamic = 'force-dynamic';

export default async function CardsPage() {
  await requireOwner();
  const [agent, timeZone] = await Promise.all([getAgentIdentity(), getAgentTimezone()]);
  const cards = agent.id ? await listSavedCards(getGeneratedCards(), agent.id) : [];

  const targets = cards
    .filter(({ status }) => status === 'active')
    .map(({ id, revisionId }) => ({ cardId: id, revisionId }));
  let ratings: Awaited<ReturnType<typeof firestoreGeneratedMailCardRatings>> | null = [];
  if (targets.length) {
    try {
      const store = savedCardRatingStore(agent.id);
      if (store) ratings = await firestoreGeneratedMailCardRatings(store, agent.id, targets);
    } catch {
      // A failed optional lookup must leave the saved cards usable.
      ratings = null;
    }
  }

  return (
    <PageShell size="reading">
      <PageHeader
        back={{ href: '/chat', label: 'Chat' }}
        title="Cards"
        intro="Tickets, travel, scores, and other useful things the assistant has shaped from your information."
      />
      <Link href="/packs" className={`${btnSm.outline} mt-4`}>
        Situation packs · plans & follow-through
      </Link>
      {cards.length === 0 ? (
        <EmptyState
          icon={<Layers3 className="size-5" />}
          action={
            <Link href="/chat" className={btnSm.outline}>
              Ask about something
            </Link>
          }
        >
          No active cards. Ask about a booking, event, delivery, or score—or let the assistant
          notice one from connected mail.
        </EmptyState>
      ) : (
        <SavedCardGrid
          timeZone={timeZone}
          ratingsUnavailable={ratings === null}
          cards={cards.map((card) => {
            const matches = ratings?.filter(
              (row) => row.cardId === card.id && row.revisionId === card.revisionId,
            );
            return {
              kind: 'generated-card',
              id: card.id,
              revisionId: card.revisionId,
              spec: card.spec,
              updatedAt: card.updatedAt.toISOString(),
              stale: card.stale,
              refreshState: card.refreshState,
              refreshTaskId: card.refreshTaskId,
              refreshError: card.refreshError,
              ...(card.status === 'active' && matches?.length === 1
                ? { rating: matches[0]?.verdict }
                : {}),
            };
          })}
        />
      )}
    </PageShell>
  );
}
