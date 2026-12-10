'use client';

import { useEffect, useRef, useState } from 'react';
import { btn } from '@/lib/ui';

type View =
  | { state: 'idle' | 'loading' | 'off' | 'unavailable' }
  | { state: 'active'; unread: number; reference: string };

async function request(action: 'count' | 'permission', signal: AbortSignal, ref = '') {
  const response = await fetch('/api/household-mail-sharing', {
    method: 'POST',
    body: new URLSearchParams({ action, ref }),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Mail sharing is unavailable.');
  return (await response.json()) as { state?: unknown; unread?: unknown; reference?: unknown };
}

export function HouseholdMailCount() {
  const [view, setView] = useState<View>({ state: 'idle' });
  const current = useRef<AbortController | null>(null);
  const ref = view.state === 'active' ? view.reference : null;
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
        const status = await request('permission', checks.signal, ref);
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
  }, [ref]);

  async function showCount() {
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
        'count',
        AbortSignal.any([operation.signal, AbortSignal.timeout(30_000)]),
      );
      if (operation.signal.aborted) return;
      if (
        result.state === 'active' &&
        typeof result.reference === 'string' &&
        typeof result.unread === 'number' &&
        Number.isSafeInteger(result.unread) &&
        result.unread >= 0
      )
        setView({ state: 'active', unread: result.unread, reference: result.reference });
      else setView({ state: result.state === 'off' ? 'off' : 'unavailable' });
    } catch {
      if (!operation.signal.aborted) setView({ state: 'unavailable' });
    }
  }

  return (
    <div className="grid gap-2">
      <div>
        <button
          className={btn.outline}
          type="button"
          aria-expanded={view.state === 'active'}
          onClick={() => void showCount()}
        >
          {view.state === 'active' || view.state === 'loading'
            ? 'Hide shared count'
            : 'View shared count'}
        </button>
      </div>
      <div role="status">
        {view.state === 'active' && `${view.unread} unread`}
        {view.state === 'loading' && 'Checking sharing…'}
        {view.state === 'off' && 'Household mail sharing is off.'}
        {view.state === 'unavailable' && 'Couldn’t verify sharing.'}
      </div>
    </div>
  );
}
