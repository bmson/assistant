'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { btn } from '@/lib/ui';

const schoolForms = z
  .array(
    z.object({
      formName: z.string().min(1).max(90),
      cutoffDate: z.iso.date(),
      source: z.literal('participant-shared'),
    }),
  )
  .max(50);

type ActiveView = { state: 'active'; reference: string } & (
  | { kind: 'count'; unread: number }
  | { kind: 'school'; forms: z.infer<typeof schoolForms> }
);
type View = { state: 'idle' | 'loading' | 'off' | 'unavailable' } | ActiveView;
type Action = 'count' | 'permission' | 'school-forms' | 'school-permission';

async function request(action: Action, signal: AbortSignal, ref = '') {
  const response = await fetch('/api/household-mail-sharing', {
    method: 'POST',
    body: new URLSearchParams({ action, ref }),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Mail sharing is unavailable.');
  return (await response.json()) as {
    state?: unknown;
    unread?: unknown;
    reference?: unknown;
    forms?: unknown;
  };
}

export function HouseholdMailCount({ kind = 'count' }: { kind?: 'count' | 'school' }) {
  const school = kind === 'school';
  const [view, setView] = useState<View>({ state: 'idle' });
  const current = useRef<AbortController | null>(null);
  const ref = view.state === 'active' && view.kind === kind ? view.reference : null;
  useEffect(() => {
    const hide = () => {
      current.current?.abort();
      setView({ state: 'idle' });
    };
    const onVisibility = () => {
      if (document.hidden) hide();
    };
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) hide();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', onRestore);
    return () => {
      current.current?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', onRestore);
    };
  }, []);
  useEffect(() => {
    if (!ref) return;
    const checks = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout>;
    const clear = (state: 'off' | 'unavailable') => {
      if (checks.signal.aborted) return;
      checks.abort();
      setView({ state });
    };
    const check = async () => {
      deadline = setTimeout(() => clear('unavailable'), 5_000);
      try {
        const status = await request(
          school ? 'school-permission' : 'permission',
          checks.signal,
          ref,
        );
        if (checks.signal.aborted) return;
        if (status.state === 'active') next = setTimeout(() => void check(), 10_000);
        else clear(status.state === 'off' ? 'off' : 'unavailable');
      } catch {
        clear('unavailable');
      } finally {
        clearTimeout(deadline);
      }
    };
    next = setTimeout(() => void check(), 10_000);
    return () => {
      checks.abort();
      clearTimeout(next);
      clearTimeout(deadline);
    };
  }, [ref, school]);

  async function toggle() {
    current.current?.abort();
    if (view.state === 'active' || view.state === 'loading') {
      setView({ state: 'idle' });
      return;
    }
    const operation = new AbortController();
    current.current = operation;
    setView({ state: 'loading' });
    try {
      const result = await request(
        school ? 'school-forms' : 'count',
        AbortSignal.any([operation.signal, AbortSignal.timeout(30_000)]),
      );
      if (operation.signal.aborted) return;
      if (result.state === 'active' && typeof result.reference === 'string') {
        if (school) {
          const forms = schoolForms.safeParse(result.forms);
          if (forms.success) {
            setView({ state: 'active', kind, forms: forms.data, reference: result.reference });
            return;
          }
        } else if (
          typeof result.unread === 'number' &&
          Number.isSafeInteger(result.unread) &&
          result.unread >= 0
        ) {
          setView({ state: 'active', kind, unread: result.unread, reference: result.reference });
          return;
        }
      }
      setView({ state: result.state === 'off' ? 'off' : 'unavailable' });
    } catch {
      if (!operation.signal.aborted) setView({ state: 'unavailable' });
    }
  }

  const active = view.state === 'active' && view.kind === kind ? view : null;
  const label = school ? 'shared school deadlines' : 'shared count';
  const forms =
    active?.kind === 'school'
      ? new Map(
          active.forms.map((form) => [JSON.stringify([form.formName, form.cutoffDate]), form]),
        )
      : null;
  return (
    <div className="grid gap-2">
      <div>
        <button
          className={btn.outline}
          type="button"
          aria-expanded={!!active}
          onClick={() => void toggle()}
        >
          {active || view.state === 'loading' ? `Hide ${label}` : `View ${label}`}
        </button>
      </div>
      <div role="status">
        {active?.kind === 'count' && `${active.unread} unread`}
        {forms &&
          (forms.size ? (
            <ul>
              {Array.from(forms, ([key, { formName, cutoffDate }]) => (
                <li key={key}>
                  {formName} · Due <time dateTime={cutoffDate}>{cutoffDate}</time> ·
                  Participant-shared
                </li>
              ))}
            </ul>
          ) : (
            'No school deadlines shared.'
          ))}
        {view.state === 'loading' && 'Checking sharing…'}
        {view.state === 'off' &&
          (school ? 'School deadline sharing is off.' : 'Household mail sharing is off.')}
        {view.state === 'unavailable' &&
          (school ? 'Couldn’t verify school deadline sharing.' : 'Couldn’t verify sharing.')}
      </div>
    </div>
  );
}
