import type { getActivityWatchTelemetry } from '@/lib/task-activity';
import { cardShellClass } from '@/lib/ui';

type Totals = Awaited<ReturnType<typeof getActivityWatchTelemetry>>;

export function WatchActivity({ totals }: { totals: Totals }) {
  const { matches, suggestions } = totals ?? {};
  const reasons = {
    'quiet-hours': 'Quiet hours',
    'sleep-window': 'Sleep window',
    'daily-cap': 'Daily cap',
  } as const;
  const outcomes = {
    acknowledged: 'acknowledged by Apple Push',
    skipped: 'skipped at send time',
    failed: 'failed at send time',
    unknown: 'unknown',
  } as const;
  return (
    <section aria-labelledby="watch-activity" className={`${cardShellClass} mt-6 p-4`}>
      <h2 id="watch-activity" className="text-base font-semibold text-strong">
        Watch activity
      </h2>
      {matches ? (
        <>
          <p className="mt-1 text-sm text-muted">
            Watch matches admitted in the last 24 hours. Phone holds reflect the latest saved
            outcome for each visible Chat notice. Push results count each match once across devices.
            Apple Push can confirm acceptance. Device display remains unverified.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm tabular-nums">
              <thead>
                <tr>
                  <th scope="col">Watch kind</th>
                  <th scope="col">Produced</th>
                  <th scope="col">Delivered in Chat</th>
                  <th scope="col">Chat unverified</th>
                  <th scope="col">Phone holds</th>
                  <th scope="col">Push results</th>
                </tr>
              </thead>
              <tbody>
                {matches.map(({ kind, produced, delivered, holds, push }) => (
                  <tr key={kind}>
                    <th scope="row" className="py-1 font-medium">
                      {kind === 'email' ? 'Email' : 'Website'}
                    </th>
                    <td>{produced}</td>
                    <td>{delivered}</td>
                    <td>{produced - delivered}</td>
                    <td>
                      {Object.values(holds).some((count) => count > 0)
                        ? Object.entries(reasons)
                            .flatMap(([reason, label]) => {
                              const count = holds[reason as keyof typeof holds];
                              return count ? [`${label} · ${count}`] : [];
                            })
                            .join(', ')
                        : 'None recorded'}
                    </td>
                    <td>
                      {Object.entries(outcomes)
                        .flatMap(([outcome, label]) => {
                          const count = push[outcome as keyof typeof push];
                          return count ? [`${count} ${label}`] : [];
                        })
                        .join(' · ') || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="mt-1 text-sm text-muted">Watch activity is unavailable.</p>
      )}
      <div className="mt-4 border-t border-edge pt-4">
        <h3 className="font-semibold text-strong">Email watch suggestions</h3>
        {suggestions ? (
          <>
            <p className="mt-1 text-sm text-muted">
              {suggestions.produced} produced · {suggestions.delivered} delivered in Chat ·{' '}
              {suggestions.dismissed} dismissed
            </p>
            <p className="mt-1 text-sm text-muted">
              {suggestions.useful} useful · {suggestions.notUseful} not useful
              {suggestions.voteUnknown > 0
                ? ` · ${suggestions.voteUnknown} with unverified ratings`
                : null}
            </p>
            {suggestions.delivered > 0 && (
              <p className="mt-1 text-sm text-muted">
                {suggestions.knownCost > 0
                  ? `$${((suggestions.reportedMicros + suggestions.estimatedMicros) / suggestions.knownCost / 1_000_000).toFixed(6)} model cost per priced suggestion · `
                  : ''}
                {suggestions.unknownCost} with unknown model cost
              </p>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm text-muted">Email watch suggestion counts are unavailable.</p>
        )}
      </div>
    </section>
  );
}
