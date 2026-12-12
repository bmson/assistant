import type { getActivityWatchTelemetry } from '@/lib/task-activity';
import { cardShellClass } from '@/lib/ui';

type Totals = Awaited<ReturnType<typeof getActivityWatchTelemetry>>;

export function WatchActivity({ totals }: { totals: Totals }) {
  const reasons = {
    'quiet-hours': 'Quiet hours',
    'sleep-window': 'Sleep window',
    'daily-cap': 'Daily cap',
  } as const;
  return (
    <section aria-labelledby="watch-activity" className={`${cardShellClass} mt-6 p-4`}>
      <h2 id="watch-activity" className="text-base font-semibold text-strong">
        Watch activity
      </h2>
      {totals ? (
        <>
          <p className="mt-1 text-sm text-muted">
            Watch matches admitted in the last 24 hours. Phone holds reflect the latest saved
            outcome for each visible Chat notice.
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
                </tr>
              </thead>
              <tbody>
                {totals.map(({ kind, produced, delivered, holds }) => (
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
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="mt-1 text-sm text-muted">Watch activity is unavailable.</p>
      )}
    </section>
  );
}
