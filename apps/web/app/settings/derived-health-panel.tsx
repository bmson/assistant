'use client';

import type { DailyHealthSummary } from '@assistant/persistence';
import { useEffect, useState, useTransition } from 'react';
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
  latest: { date: string; summary: DailyHealthSummary } | null;
};
type Readback = {
  ownerId: string;
  scope: string;
  revision: string | null;
  kinds: Sharing[];
  suggestLighterDay?: true;
};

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
  const response = await fetch(route, { cache: 'no-store' });
  if (!response.ok) throw new Error('Health sharing unavailable');
  return response.json();
}

export function DerivedHealthPanel() {
  const [sharing, setSharing] = useState<Readback | null>(null);
  const [status, setStatus] = useState('Checking sharing settings…');
  const [pending, startTransition] = useTransition();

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
                  <p className="text-sm text-muted">
                    {!item.enabled
                      ? 'Off'
                      : item.latest
                        ? `${summaryText(item.latest.summary)} · ${item.latest.date}`
                        : 'On · No summary available'}
                  </p>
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
          {sharing?.suggestLighterDay ? (
            <p className="text-sm text-muted">Consider moving one flexible item to another day.</p>
          ) : null}
          <p className="text-sm text-muted" role="status">
            {status}
          </p>
        </div>
      </Card>
    </section>
  );
}
