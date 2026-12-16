'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { rateSuggestionInline, readSuggestionRatings } from '@/app/suggestions/actions';
import { focusRing } from '@/lib/ui';
import type { InlineSuggestionPart } from './inline-suggestion';

const choices = [
  ['useful', 'Useful'],
  ['not_useful', 'Not useful'],
] as const;
type Verdict = (typeof choices)[number][0];

// Ordinary Chat replies also have UUIDs. Avoid a lookup unless the saved channel
// identifies a watch delivery. The server independently verifies the publication.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
function watchCandidate(
  messageId: string,
  channel: string | undefined,
  parts: InlineSuggestionPart[],
) {
  return (
    uuid.test(messageId) &&
    channel?.startsWith('watch-suggest:') &&
    uuid.test(channel.slice('watch-suggest:'.length)) &&
    parts.length === 1 &&
    uuid.test(parts[0]?.suggestionId ?? '')
  );
}

// The keyed parent owns this state across decisions, including the switch to a collapsed receipt.
export function useSuggestionRatings(
  conversationId: string | undefined,
  messageId: string | undefined,
  channelMessageId: string | undefined,
  parts: InlineSuggestionPart[],
) {
  const [votes, setVotes] = useState<Map<string, Verdict | null> | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const reading = useRef(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const writing = useRef(false);

  const eligible =
    messageId &&
    (messageId.startsWith('briefing:') || watchCandidate(messageId, channelMessageId, parts));
  const load = useCallback(async () => {
    if (!conversationId || !messageId || !eligible || reading.current) return;
    reading.current = true;
    setReadFailed(false);
    try {
      const rows = await readSuggestionRatings({ conversationId, messageId });
      setVotes(new Map(rows.map(({ suggestionId, verdict }) => [suggestionId, verdict])));
    } catch {
      setReadFailed(true);
    } finally {
      reading.current = false;
    }
  }, [conversationId, messageId, eligible]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(suggestionId: string, verdict: Verdict) {
    if (
      !conversationId ||
      !messageId ||
      writing.current ||
      (failed !== suggestionId && votes?.get(suggestionId) === verdict)
    )
      return;
    writing.current = true;
    setSaving(suggestionId);
    setFailed(null);
    try {
      const saved = await rateSuggestionInline({
        conversationId,
        messageId,
        suggestionId,
        verdict,
      });
      setVotes((previous) => {
        const next = new Map(previous);
        if (saved?.suggestionId === suggestionId && saved.verdict === verdict)
          next.set(suggestionId, saved.verdict);
        else next.delete(suggestionId);
        return next;
      });
    } catch {
      setFailed(suggestionId);
    } finally {
      writing.current = false;
      setSaving(null);
    }
  }

  const counts = new Map<string, number>();
  for (const { suggestionId } of parts)
    counts.set(suggestionId, (counts.get(suggestionId) ?? 0) + 1);

  function controls({ suggestionId, summary }: InlineSuggestionPart) {
    // A watch suggestion can be the last row in Chat. Reserve the rating line while
    // verifying it so late controls do not open underneath the floating composer.
    if (!votes && !readFailed && conversationId && eligible && uuid.test(messageId)) {
      return (
        <p className="mt-2 flex min-h-[44px] items-center text-sm text-muted">Checking ratings…</p>
      );
    }
    const current = votes?.get(suggestionId);
    if (current === undefined || counts.get(suggestionId) !== 1) return null;
    return (
      <fieldset
        aria-label={`Rate suggestion: ${summary}`}
        className="mt-2 flex flex-wrap items-center gap-2"
      >
        {choices.map(([verdict, label]) => (
          <button
            key={verdict}
            type="button"
            aria-pressed={current === verdict}
            disabled={saving !== null}
            onClick={() => void save(suggestionId, verdict)}
            className={`min-h-[44px] min-w-[44px] rounded-md border border-edge px-3 py-2 text-sm text-strong aria-pressed:border-accent aria-pressed:font-semibold disabled:opacity-60 ${focusRing}`}
          >
            {label}
          </button>
        ))}
        {saving === suggestionId ? (
          <span role="status" className="text-xs text-muted">
            Saving rating…
          </span>
        ) : null}
        {failed === suggestionId ? (
          <span role="alert" className="text-xs text-muted">
            Couldn’t confirm your rating. Choose again to retry.
          </span>
        ) : null}
      </fieldset>
    );
  }

  return {
    controls,
    retry: readFailed ? (
      <div className="mt-2 text-sm text-muted">
        Couldn’t load suggestion ratings.{' '}
        <button
          type="button"
          className={`min-h-[44px] min-w-[44px] underline ${focusRing}`}
          onClick={() => void load()}
        >
          Retry ratings
        </button>
      </div>
    ) : null,
  };
}
