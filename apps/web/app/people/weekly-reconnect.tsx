'use client';

import type { WeeklyReconnectCommand, WeeklyReconnectView } from '@assistant/persistence';
import Link from 'next/link';
import { useState } from 'react';
import { btn } from '@/lib/ui';

const decisions = [
  { label: 'Accept', decision: 'accepted' },
  { label: 'Snooze', decision: 'snoozed' },
  { label: 'Never', decision: 'never' },
] as const;

const ratings = [
  { label: 'Useful', action: 'useful' },
  { label: 'Not useful', action: 'not_useful' },
] as const;

function SuggestionFeedback({
  person,
  week,
  saving,
  update,
}: {
  person: WeeklyReconnectView['suggestions'][number];
  week: string;
  saving: boolean;
  update: (command: WeeklyReconnectCommand) => Promise<void>;
}) {
  const token = person.feedbackToken;
  if (!token) return null;
  const send = (action: 'useful' | 'not_useful' | 'dismiss') =>
    update({
      kind: 'feedback',
      week,
      personId: person.personId,
      token,
      revision: person.feedbackRevision ?? 0,
      action,
      operationId: crypto.randomUUID(),
    });
  return (
    <fieldset className="mt-3">
      <legend className="text-sm text-muted">Was this suggestion useful?</legend>
      <div className="mt-1 flex flex-wrap gap-2">
        {ratings.map(({ label, action }) => (
          <button
            key={action}
            type="button"
            className={person.rating === action ? btn.primary : btn.outline}
            aria-label={`${label} reconnect suggestion for ${person.name}`}
            aria-pressed={person.rating === action}
            disabled={saving || person.rating === action}
            onClick={() => send(action)}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          className={btn.outline}
          aria-label={`Dismiss for this week (${person.name})`}
          disabled={saving}
          onClick={() => send('dismiss')}
        >
          Dismiss for this week
        </button>
      </div>
    </fieldset>
  );
}

export function WeeklyReconnect({ initial }: { initial: WeeklyReconnectView | null }) {
  const [view, setView] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function update(command: WeeklyReconnectCommand) {
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/api/people/weekly-reconnect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
      });
      const body: { view?: WeeklyReconnectView; error?: string } = await response.json();
      if (body.view) setView(body.view);
      if (!response.ok || !body.view) setError(body.error ?? 'Refresh People to check the update.');
    } catch {
      setError('The update could not be confirmed. Refresh People to check its state.');
    } finally {
      setSaving(false);
    }
  }

  if (view && !view.available && !view.enabled) return null;
  const week = view?.week;
  return (
    <section
      className="mt-6 rounded-xl border border-edge bg-raised p-4"
      aria-labelledby="weekly-reconnect"
    >
      <h2 id="weekly-reconnect" className="font-semibold">
        Weekly reconnect suggestions
      </h2>
      {view ? (
        <>
          <p className="mt-2 text-sm text-muted">
            {view.enabled
              ? view.suggestions.length
                ? 'Suggestions use your reconnect intervals and the last contact on record for each person.'
                : !view.available || Object.values(view.coverage ?? {}).includes('unavailable')
                  ? 'Some contact history is temporarily unavailable.'
                  : week
                    ? 'There are no suggestions based on the available contact history.'
                    : 'Suggestions appear here after the Sunday check at 10 AM in your time zone.'
              : 'Get up to three suggestions each Sunday based on your reconnect intervals, observed email and any meetings or texts you confirm.'}
          </p>
          <button
            className={`${btn.outline} mt-3`}
            type="button"
            disabled={saving}
            onClick={() =>
              update({ kind: 'consent', enabled: !view.enabled, version: view.consentVersion })
            }
          >
            {view.enabled ? 'Turn off weekly suggestions' : 'Turn on weekly suggestions'}
          </button>
          {week && view.suggestions.length > 0 ? (
            <ul className="mt-3 divide-y divide-edge" aria-live="polite">
              {view.suggestions.map((person) =>
                person.dismissed ? (
                  <li key={person.personId} className="py-3">
                    <span className="font-medium">{person.name}</span>
                    <p className="text-sm text-muted">Dismissed for this week.</p>
                  </li>
                ) : (
                  <li key={person.personId} className="py-3">
                    <Link href={`/people/${person.personId}`} className="font-medium underline">
                      {person.name}
                    </Link>
                    {person.actionable ? (
                      <>
                        <p className="text-sm text-muted">
                          {person.sourceKind === 'calendar'
                            ? 'You confirmed meeting'
                            : person.sourceKind === 'message'
                              ? person.ownerReported
                                ? 'You reported a direct text exchange'
                                : 'Last text you confirmed was'
                              : 'Last observed email was'}{' '}
                          {person.elapsedDays} {person.elapsedDays === 1 ? 'day' : 'days'} ago. Your
                          reconnect interval is {person.reconnectEveryDays}{' '}
                          {person.reconnectEveryDays === 1 ? 'day' : 'days'}.
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {decisions.map(({ label, decision }) => (
                            <button
                              key={decision}
                              type="button"
                              className={btn.outline}
                              disabled={saving}
                              aria-label={`${label} reconnect suggestion for ${person.name}`}
                              onClick={() =>
                                update({
                                  kind: 'decision',
                                  week,
                                  personId: person.personId,
                                  version: person.version,
                                  decision,
                                })
                              }
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <SuggestionFeedback
                          person={person}
                          week={week}
                          saving={saving}
                          update={update}
                        />
                      </>
                    ) : (
                      <p className="text-sm text-muted">
                        {person.status === 'accepted'
                          ? 'Accepted'
                          : person.status === 'never'
                            ? 'Excluded from future suggestions'
                            : person.snoozedUntil &&
                              `Snoozed until ${new Intl.DateTimeFormat('en', {
                                timeZone: view.timeZone,
                                dateStyle: 'medium',
                                timeStyle: 'short',
                              }).format(new Date(person.snoozedUntil))}`}
                      </p>
                    )}
                    {!person.actionable && person.rating ? (
                      <p className="text-sm text-muted">
                        You marked this suggestion as{' '}
                        {person.rating === 'useful' ? 'useful' : 'not useful'}.
                      </p>
                    ) : null}
                  </li>
                ),
              )}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="mt-2 text-sm text-muted">Weekly suggestions are temporarily unavailable.</p>
      )}
      {error ? (
        <p className="mt-2 text-sm text-muted" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
