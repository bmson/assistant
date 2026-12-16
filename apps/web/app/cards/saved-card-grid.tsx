'use client';

import { Archive } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { type CardRefreshAttempt, cardIsRefreshing } from '@/app/chat/[id]/generated-card-state';
import { ResponseCards } from '@/app/chat/[id]/response-card';
import { btn, btnSm } from '@/lib/ui';
import { dismissCard, rateSavedCardInline, refreshSavedCardInline } from './actions';

type Verdict = 'useful' | 'not_useful';
type Card = Record<string, unknown> & { id: string; revisionId: string; rating?: Verdict | null };

function CardRating({
  cardId,
  revisionId,
  initial,
  position,
}: {
  cardId: string;
  revisionId: string;
  initial: Verdict | null;
  position: number;
}) {
  const [current, setCurrent] = useState(initial);
  const [error, setError] = useState<'failed' | 'unavailable' | null>(null);
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    setCurrent(initial);
    setError(null);
  }, [initial]);

  function choose(verdict: Verdict) {
    if (pending || (!error && current === verdict)) return;
    startTransition(async () => {
      setError(null);
      try {
        const saved = await rateSavedCardInline({ cardId, revisionId, verdict });
        if (saved === verdict) setCurrent(saved);
        else setError('unavailable');
      } catch {
        setError('failed');
      }
    });
  }

  if (error === 'unavailable')
    return (
      <p role="status" className="text-sm text-muted">
        This rating is unavailable.{' '}
        <button type="button" className={btn.outline} onClick={() => window.location.reload()}>
          Reload cards
        </button>
      </p>
    );
  return (
    <fieldset
      aria-label={`Rate saved card ${position}`}
      className="flex min-w-0 flex-wrap items-center gap-2"
    >
      {(['useful', 'not_useful'] as const).map((verdict) => (
        <button
          key={verdict}
          type="button"
          aria-pressed={current === verdict}
          className={`${btn.outline} aria-pressed:border-accent aria-pressed:font-semibold`}
          disabled={pending}
          onClick={() => choose(verdict)}
        >
          {verdict === 'useful' ? 'Useful' : 'Not useful'}
        </button>
      ))}
      {pending ? (
        <span role="status" className="text-xs text-muted">
          Saving rating…
        </span>
      ) : null}
      {error === 'failed' ? (
        <span role="alert" className="text-xs text-muted">
          Couldn’t confirm your rating. Choose again to retry.
        </span>
      ) : null}
    </fieldset>
  );
}

/** Refresh server snapshots while saved objects change, without adding chat turns. */
export function SavedCardGrid({
  cards,
  timeZone,
  ratingsUnavailable = false,
}: {
  cards: Card[];
  timeZone: string;
  ratingsUnavailable?: boolean;
}) {
  const router = useRouter();
  const [attempts, setAttempts] = useState<Record<string, CardRefreshAttempt>>({});
  const [paused, setPaused] = useState(false);
  const [pollGeneration, setPollGeneration] = useState(0);
  const active = cards.some((card) => cardIsRefreshing(card, attempts[card.id] ?? null));
  // biome-ignore lint/correctness/useExhaustiveDependencies: Check again deliberately restarts the bounded polling window.
  useEffect(() => {
    if (!active) return;
    const deadline = Date.now() + 5 * 60_000;
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) {
        window.clearInterval(timer);
        setPaused(true);
      } else if (document.visibilityState === 'visible') {
        router.refresh();
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [active, router, pollGeneration]);

  return (
    <div className="mt-8 grid gap-5">
      {ratingsUnavailable ? (
        <p role="status" className="text-sm text-muted">
          Couldn’t load card ratings.{' '}
          <button type="button" className={btn.outline} onClick={() => router.refresh()}>
            Retry ratings
          </button>
        </p>
      ) : null}
      {paused && active ? (
        <p role="status" className="text-sm text-muted">
          This update is taking longer than expected.{' '}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => {
              setPaused(false);
              setPollGeneration((value) => value + 1);
              router.refresh();
            }}
          >
            Check again
          </button>
        </p>
      ) : null}
      {cards.map(({ rating, ...card }, index) => (
        <article key={card.id} className="min-w-0">
          <ResponseCards
            cards={[card]}
            timeZone={timeZone}
            onRefresh={async (id, revisionId, operationId) => {
              const result = await refreshSavedCardInline(id, revisionId, operationId);
              if (result.ok) {
                setAttempts((current) => ({
                  ...current,
                  [id]: { revision: revisionId, taskId: result.taskId, state: 'refreshing' },
                }));
                setPaused(false);
                setPollGeneration((value) => value + 1);
                router.refresh();
              }
              return result;
            }}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
            {!ratingsUnavailable &&
            (rating === null || rating === 'useful' || rating === 'not_useful') ? (
              <CardRating
                key={card.revisionId}
                cardId={card.id}
                revisionId={card.revisionId}
                initial={rating}
                position={index + 1}
              />
            ) : null}
            <form action={dismissCard} className="ml-auto">
              <input type="hidden" name="cardId" value={card.id} />
              <input type="hidden" name="revisionId" value={card.revisionId} />
              <button type="submit" className={btnSm.outline}>
                <Archive className="size-3" aria-hidden="true" />
                Dismiss
              </button>
            </form>
          </div>
        </article>
      ))}
    </div>
  );
}
