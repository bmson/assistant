'use client';

import { useState, useTransition } from 'react';
import { btn, Card, inputClass, labelClass, SectionHeading } from '@/lib/ui';
import { updateSleepWindow } from './actions';

export function SleepWindowForm({
  start,
  end,
  timezone,
  windDown,
  shortNight,
}: {
  start: string;
  end: string;
  timezone: string;
  windDown: boolean;
  shortNight: boolean;
}) {
  const [sleepStart, setSleepStart] = useState(start);
  const [sleepEnd, setSleepEnd] = useState(end);
  const [windDownEnabled, setWindDownEnabled] = useState(windDown);
  const [shortNightEnabled, setShortNightEnabled] = useState(shortNight);
  const [status, setStatus] = useState<{ error?: string } | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <section className="grid gap-4">
      <SectionHeading title="Overnight notifications" />
      <Card>
        <form
          className="grid gap-4"
          onChange={() => setStatus(null)}
          onSubmit={(event) => {
            event.preventDefault();
            startTransition(async () => {
              setStatus(null);
              try {
                setStatus(
                  await updateSleepWindow({
                    sleepStart,
                    sleepEnd,
                    windDownEnabled,
                    shortNightEnabled,
                  }),
                );
              } catch {
                setStatus({
                  error: 'The sleep window could not be confirmed. Your entries are kept here.',
                });
              }
            });
          }}
        >
          <p className="text-sm text-muted">
            Routine notices stay quiet on your phone during this window. Times use {timezone}. Clear
            both times to turn the sleep window off.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5">
              <span className={labelClass}>Sleep window starts</span>
              <input
                type="time"
                disabled={pending}
                className={inputClass}
                value={sleepStart}
                onChange={(event) => setSleepStart(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5">
              <span className={labelClass}>Sleep window ends</span>
              <input
                type="time"
                disabled={pending}
                className={inputClass}
                value={sleepEnd}
                onChange={(event) => setSleepEnd(event.target.value)}
              />
            </label>
          </div>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={windDownEnabled}
              disabled={pending}
              onChange={(event) => setWindDownEnabled(event.target.checked)}
            />
            <span>
              Quiet wind-down
              <span className="block text-sm text-muted">
                Silence routine phone notices 30 minutes before the sleep window.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={shortNightEnabled}
              disabled={pending}
              onChange={(event) => setShortNightEnabled(event.target.checked)}
            />
            <span>
              Offer a lighter day after a short night
              <span className="block text-sm text-muted">
                Shown only when you check today's suggestion in your private Health summaries and an
                eligible sleep summary is available.
              </span>
            </span>
          </label>
          <div className="flex items-center gap-3">
            <button type="submit" className={btn.primary} disabled={pending}>
              {pending ? 'Saving…' : 'Save sleep window'}
            </button>
            {status?.error ? (
              <span role="alert" className="text-sm text-red-600 dark:text-red-400">
                {status.error}
              </span>
            ) : status ? (
              <span role="status" className="text-sm text-muted">
                Saved
              </span>
            ) : null}
          </div>
        </form>
      </Card>
    </section>
  );
}
