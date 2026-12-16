'use client';

import { Check } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';
import { rateSavedCardInline, readSavedCardRating } from '@/app/cards/actions';
import { btn } from '@/lib/ui';

type Target = Parameters<typeof readSavedCardRating>[0];
type Verdict = NonNullable<Awaited<ReturnType<typeof rateSavedCardInline>>>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Match the dashboard publisher's text and unique marker. Only the server
// can establish that these IDs still identify the original delivered card.
export function savedCardRatingTarget(
  parts: readonly unknown[],
  conversationId: string,
  messageId: string,
): Target | null {
  if (parts.length !== 2 || !uuid.test(conversationId) || !uuid.test(messageId)) return null;
  const [text, marker] = parts;
  if (
    !record(text) ||
    text.type !== 'text' ||
    typeof text.text !== 'string' ||
    !text.text.trim() ||
    !record(marker) ||
    marker.type !== 'data-generated-mail-card-publication' ||
    Object.keys(marker).length !== 2 ||
    !record(marker.data) ||
    Object.keys(marker.data).length !== 2
  )
    return null;
  const { cardId, revisionId } = marker.data;
  return typeof cardId === 'string' &&
    uuid.test(cardId) &&
    typeof revisionId === 'string' &&
    uuid.test(revisionId)
    ? { conversationId, messageId, cardId, revisionId }
    : null;
}

// ChatLog keys this component by all four IDs so a late response never
// carries the previous message's authority or vote onto another revision.
export function SavedCardRating({ conversationId, messageId, cardId, revisionId }: Target) {
  const [rating, setRating] = useState<{ verdict: Verdict | null } | null>();
  const [readFailed, setReadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    if (readFailed) return;
    let active = true;
    readSavedCardRating({ conversationId, messageId, cardId, revisionId })
      .then((row) => {
        if (active) setRating(row);
      })
      .catch(() => {
        if (active) setReadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [conversationId, messageId, cardId, revisionId, readFailed]);

  function choose(verdict: Verdict) {
    if (!rating || pending || (!saveFailed && rating.verdict === verdict)) return;
    startTransition(async () => {
      setSaveFailed(false);
      try {
        const saved = await rateSavedCardInline({
          conversationId,
          messageId,
          cardId,
          revisionId,
          verdict,
        });
        setRating(saved === verdict ? { verdict } : null);
      } catch {
        setSaveFailed(true);
      }
    });
  }

  if (readFailed)
    return (
      <div className="mt-2 rounded-xl bg-surface p-2 text-sm text-muted">
        Couldn’t load the email card rating.{' '}
        <button type="button" className={btn.outline} onClick={() => setReadFailed(false)}>
          Retry rating
        </button>
      </div>
    );
  if (rating === undefined)
    return (
      <p className="mt-2 flex min-h-11 items-center rounded-xl bg-surface px-2 text-sm text-muted">
        Checking rating…
      </p>
    );
  if (!rating) return null;
  return (
    <fieldset
      aria-label="Rate saved email card"
      className="mt-2 flex min-w-0 flex-wrap items-center gap-2 rounded-xl bg-surface p-1"
    >
      {(['useful', 'not_useful'] as const).map((verdict) => (
        <button
          key={verdict}
          type="button"
          aria-pressed={rating.verdict === verdict}
          className={rating.verdict === verdict ? btn.primary : btn.outline}
          disabled={pending}
          onClick={() => choose(verdict)}
        >
          {rating.verdict === verdict ? <Check className="size-4" aria-hidden="true" /> : null}
          {verdict === 'useful' ? 'Useful' : 'Not useful'}
        </button>
      ))}
      {pending ? (
        <span role="status" className="text-xs text-muted">
          Saving rating…
        </span>
      ) : null}
      {saveFailed ? (
        <span role="alert" className="text-xs text-muted">
          Couldn’t confirm your rating. Choose again to retry.
        </span>
      ) : null}
    </fieldset>
  );
}
