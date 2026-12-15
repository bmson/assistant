'use client';

import type { DailyHealthSummary } from '@assistant/persistence';
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { btn, Card, SectionHeading } from '@/lib/ui';

const route = '/api/mobile/v1/derived-health';
const labels = { sleepWake: 'Sleep & wake', steps: 'Steps', workouts: 'Workouts' } as const;
type Kind = keyof typeof labels;
type Sharing = {
  kind: Kind;
  enabled: boolean;
  briefingEnabled?: boolean;
  operationId: string | null;
  revision: string | null;
};
type Readback = {
  ownerId: string;
  scope: string;
  timeZone: string;
  revision: string | null;
  kinds: Sharing[];
};
type PrivateReadback = Omit<Readback, 'kinds'> & {
  kinds: Array<
    Sharing & { latest: { date: string; expiresAt: string; summary: DailyHealthSummary } | null }
  >;
  suggestLighterDay?: true;
  suggestionExpiresAt?: string;
};

function currentDeadline(value: string | undefined, now: number) {
  if (typeof value !== 'string') return false;
  const at = Date.parse(value);
  // Only accept the API's UTC timestamp, never a normalized impossible date.
  return at > now && new Date(at).toISOString() === value;
}

function prunePrivateRead(read: PrivateReadback, now: number): PrivateReadback {
  const kinds = read.kinds.map((item) =>
    item.enabled &&
    item.latest?.summary?.kind === item.kind &&
    currentDeadline(item.latest.expiresAt, now)
      ? item
      : { ...item, latest: null },
  );
  const sleep = kinds.find(({ kind }) => kind === 'sleepWake');
  const showSuggestion =
    read.suggestLighterDay === true &&
    sleep?.latest &&
    sleep.briefingEnabled === true &&
    currentDeadline(read.suggestionExpiresAt, now);
  return {
    ...read,
    kinds,
    suggestLighterDay: showSuggestion ? true : undefined,
    suggestionExpiresAt: showSuggestion ? read.suggestionExpiresAt : undefined,
  };
}

function summaryText(summary: DailyHealthSummary) {
  switch (summary.kind) {
    case 'steps':
      return `${summary.count} steps`;
    case 'workouts':
      return `${summary.count} workouts · ${summary.minutes} min`;
    case 'sleepWake':
      return summary.asleepMinutes === null
        ? 'Sleep & wake summary'
        : `${summary.asleepMinutes} min asleep`;
  }
}

async function readSharing(): Promise<Readback> {
  const response = await fetch(`${route}?view=controls`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Health sharing unavailable');
  return response.json();
}

export function DerivedHealthPanel() {
  const [sharing, setSharing] = useState<Readback | null>(null);
  const [status, setStatus] = useState('Checking sharing settings…');
  const [pending, startTransition] = useTransition();
  const [privateRead, setPrivateRead] = useState<PrivateReadback | null>(null);
  const privateRequest = useRef<AbortController | null>(null);

  const hideSummaries = useCallback(() => {
    privateRequest.current?.abort();
    privateRequest.current = null;
    setPrivateRead(null);
  }, []);

  useEffect(() => {
    const hideWhenBackgrounded = () => {
      if (document.visibilityState === 'hidden') hideSummaries();
    };
    document.addEventListener('visibilitychange', hideWhenBackgrounded);
    return () => {
      document.removeEventListener('visibilitychange', hideWhenBackgrounded);
      privateRequest.current?.abort();
    };
  }, [hideSummaries]);

  useEffect(() => {
    if (!privateRead) return;
    const deadlines = privateRead.kinds.flatMap(({ latest }) =>
      latest ? [Date.parse(latest.expiresAt)] : [],
    );
    if (privateRead.suggestionExpiresAt)
      deadlines.push(Date.parse(privateRead.suggestionExpiresAt));
    if (!deadlines.length) return;
    const expiresAt = Math.min(...deadlines);
    let timer: ReturnType<typeof setTimeout> | undefined;
    function recheckExpiry() {
      clearTimeout(timer);
      const now = Date.now();
      const remaining = expiresAt - now;
      if (remaining > 0) {
        // A 30-day retention period exceeds the browser's signed 32-bit timer limit.
        timer = setTimeout(recheckExpiry, Math.min(remaining, 2_147_483_647));
      } else {
        setPrivateRead((current) =>
          current && current === privateRead ? prunePrivateRead(current, now) : current,
        );
      }
    }
    recheckExpiry();
    // Recheck a retained page even if its tab timer was suspended.
    window.addEventListener('pageshow', recheckExpiry);
    document.addEventListener('visibilitychange', recheckExpiry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pageshow', recheckExpiry);
      document.removeEventListener('visibilitychange', recheckExpiry);
    };
  }, [privateRead]);

  useEffect(() => {
    let active = true;
    readSharing()
      .then((readback) => {
        if (!active) return;
        setSharing(readback);
        setStatus('');
      })
      .catch(() => {
        if (active) setStatus('Sharing settings are unavailable. Sign in again after a restore.');
      });
    return () => {
      active = false;
    };
  }, []);

  function change(kind: Kind, enabled: boolean, briefingEnabled?: boolean) {
    if (!sharing || pending) return;
    hideSummaries();
    startTransition(async () => {
      setStatus('');
      const operationId = crypto.randomUUID();
      try {
        await fetch(route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerId: sharing.ownerId,
            scope: sharing.scope,
            revision: sharing.revision,
            kind,
            enabled,
            briefingEnabled,
            operationId,
          }),
        });
      } catch {
        // A response can be lost after commit. Confirm the same operation.
      }
      try {
        const fresh = await readSharing();
        setSharing(fresh);
        const saved = fresh.kinds.find((item) => item.kind === kind);
        const confirmed =
          fresh.ownerId === sharing.ownerId &&
          fresh.scope === sharing.scope &&
          saved?.operationId === operationId &&
          saved.enabled === enabled &&
          (briefingEnabled === undefined || saved.briefingEnabled === briefingEnabled);
        setStatus(confirmed ? 'Sharing settings saved.' : 'This change could not be confirmed.');
      } catch {
        setSharing(null);
        setStatus('This change could not be confirmed. Reload Settings to check sharing.');
      }
    });
  }

  function showSummaries() {
    if (!sharing || pending) return;
    hideSummaries();
    const request = new AbortController();
    privateRequest.current = request;
    startTransition(async () => {
      setStatus('');
      try {
        const response = await fetch(route, { cache: 'no-store', signal: request.signal });
        if (!response.ok) throw new Error('Health summaries unavailable');
        const fresh: PrivateReadback = await response.json();
        if (request.signal.aborted) return;
        if (
          fresh.ownerId !== sharing.ownerId ||
          fresh.scope !== sharing.scope ||
          fresh.timeZone !== sharing.timeZone ||
          fresh.revision !== sharing.revision
        ) {
          setSharing(null);
          setStatus('Sharing changed. Reload Settings to check the current permission.');
          return;
        }
        setPrivateRead(prunePrivateRead(fresh, Date.now()));
      } catch {
        if (!request.signal.aborted) setStatus('Health summaries are unavailable.');
      }
    });
  }

  return (
    <section className="grid gap-4">
      <SectionHeading title="Health summary sharing" />
      <Card>
        <div className="grid gap-3">
          <p className="text-sm text-muted">
            Share only daily summaries you choose. Summaries expire after 30 days. Turning off a
            category removes its saved summaries.
          </p>
          {sharing?.kinds.map((item) => (
            <div key={item.kind} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p>{labels[item.kind]}</p>
                  <p className="text-sm text-muted">{item.enabled ? 'Sharing enabled' : 'Off'}</p>
                </div>
                <button
                  type="button"
                  className={btn.outline}
                  disabled={pending}
                  onClick={() => change(item.kind, !item.enabled)}
                >
                  {item.enabled ? 'Stop sharing' : 'Share'} {labels[item.kind]}
                </button>
              </div>
              {item.kind === 'sleepWake' && item.enabled && item.briefingEnabled !== undefined ? (
                <div className="grid justify-items-start gap-2">
                  <p className="text-sm text-muted">
                    Allow a recent wake summary to advance your usual Daily Briefing.
                  </p>
                  <button
                    type="button"
                    className={btn.outline}
                    disabled={pending}
                    aria-pressed={item.briefingEnabled}
                    onClick={() => change('sleepWake', true, !item.briefingEnabled)}
                  >
                    Use wake summary for Daily Briefing
                  </button>
                </div>
              ) : null}
            </div>
          ))}
          {sharing?.kinds.some((item) => item.enabled) ? (
            <button
              type="button"
              className={btn.outline}
              disabled={pending}
              onClick={privateRead ? hideSummaries : showSummaries}
            >
              {privateRead ? 'Hide health summaries' : 'View health summaries'}
            </button>
          ) : null}
          {privateRead ? (
            <div className="grid gap-2">
              {privateRead.kinds
                .filter(({ enabled }) => enabled)
                .map(({ kind, latest }) => (
                  <p key={kind} className="text-sm text-muted">
                    {labels[kind]} ·{' '}
                    {latest
                      ? `${summaryText(latest.summary)} · ${latest.date}`
                      : 'No summary available'}
                  </p>
                ))}
              {privateRead.suggestionExpiresAt ? (
                <p className="text-sm text-muted">
                  Consider moving one flexible item to another day.
                </p>
              ) : null}
            </div>
          ) : null}
          <p className="text-sm text-muted" role="status">
            {status}
          </p>
        </div>
      </Card>
    </section>
  );
}
