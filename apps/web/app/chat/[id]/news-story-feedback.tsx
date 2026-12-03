'use client';

import type { NewsStoryCommand, NewsStoryTarget } from '@assistant/persistence';
import { useEffect, useState } from 'react';
import { newsStoryFeedbackAction } from '../news-feedback-actions';

export function NewsStoryFeedback({ conversationId, messageId, index }: NewsStoryTarget) {
  const [view, setView] = useState<Awaited<ReturnType<typeof newsStoryFeedbackAction>>>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    let active = true;
    void newsStoryFeedbackAction({ conversationId, messageId, index }).then(
      (state) => {
        if (active) setView(state);
      },
      () => {
        if (active) setStatus('Could not load your news preferences.');
      },
    );
    return () => {
      active = false;
    };
  }, [conversationId, messageId, index]);

  async function save(command: NewsStoryCommand) {
    if (!view || pending) return;
    setPending(true);
    setStatus('');
    try {
      const state = await newsStoryFeedbackAction(
        { conversationId, messageId, index },
        { command, revision: view.revision },
      );
      setView(state);
      const active = state?.choices.find((choice) => choice.command === command)?.active;
      setStatus(
        state?.saved || active
          ? 'Preference saved for future briefings.'
          : 'Could not apply the change. Review your current choices.',
      );
    } catch {
      setStatus('Could not confirm the change. Reopen the briefing or check News Settings.');
    } finally {
      setPending(false);
    }
  }

  if (!view && !status) return null;
  const labels: Record<NewsStoryCommand, string> = {
    'mute-story': view?.headlineOnly ? 'Mute this headline' : 'Mute this story',
    'mute-topic': `Mute topic “${view?.interest}”`,
    prefer: `More like this · ${view?.interest}`,
  };
  return (
    <details className="mt-1 text-xs">
      <summary className="cursor-pointer text-accent">News preferences</summary>
      <div className="mt-2 flex flex-wrap gap-2">
        {view?.choices.map(({ command, active }) => (
          <button
            key={command}
            type="button"
            disabled={pending || active || !view.writable}
            aria-pressed={active}
            onClick={() => void save(command)}
            className="rounded-md border border-edge px-2.5 py-1.5 text-strong disabled:opacity-60"
          >
            {labels[command]}
            {active ? ' · Saved' : ''}
          </button>
        ))}
        <a href="/settings#news" className="self-center text-accent underline">
          Manage saved choices
        </a>
      </div>
      <p role="status" className="mt-1 text-muted">
        {status}
      </p>
    </details>
  );
}
