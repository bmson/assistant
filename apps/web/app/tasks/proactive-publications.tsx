import type { getActivityProactivePublications } from '@/lib/task-activity';
import { cardShellClass } from '@/lib/ui';

type PublishingCosts = Awaited<
  ReturnType<typeof getActivityProactivePublications>
>['publishingCosts'];

function usd(micros: number) {
  return `$${(micros / 1_000_000).toFixed(6)}`;
}

export function ProactivePublishingCosts({
  publishingCosts,
}: {
  publishingCosts: PublishingCosts;
}) {
  const briefing = publishingCosts?.briefing;
  return (
    <section
      aria-labelledby="proactive-model-costs"
      className={`${cardShellClass} mt-6 p-4 sm:p-5`}
    >
      <h2 id="proactive-model-costs" className="text-lg font-semibold text-strong">
        Proactive publishing model cost
      </h2>
      {briefing && publishingCosts ? (
        <>
          <p className="mt-1 text-sm text-muted">
            Recorded model costs for saved Chat publications in the last 24 hours. Briefing cards
            share the cost of the whole briefing.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm tabular-nums">
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Saved</th>
                  <th scope="col">Cost known</th>
                  <th scope="col">Shared</th>
                  <th scope="col">Unknown</th>
                  <th scope="col">USD per known publication</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row" className="py-1 font-medium">
                    Morning Briefing
                  </th>
                  <td>{briefing.saved}</td>
                  <td>{briefing.known}</td>
                  <td>0</td>
                  <td>{briefing.unknown}</td>
                  <td>
                    {briefing.known
                      ? usd((briefing.reportedMicros + briefing.estimatedMicros) / briefing.known)
                      : '—'}
                  </td>
                </tr>
                {publishingCosts.byKind.map(({ label, saved, shared, unknown }) => (
                  <tr key={label}>
                    <th scope="row" className="py-1 font-medium">
                      {label}
                    </th>
                    <td>{saved}</td>
                    <td>0</td>
                    <td>{shared}</td>
                    <td>{unknown}</td>
                    <td>—</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {briefing.known > 0 ? (
            <p className="mt-3 text-sm text-muted">
              Known Briefing totals · {usd(briefing.reportedMicros)} provider-reported ·{' '}
              {usd(briefing.estimatedMicros)} estimated
              {briefing.provenZero > 0 ? ` · ${briefing.provenZero} with no model dispatch` : ''}
            </p>
          ) : null}
          {briefing.hasPartialAmount ? (
            <p className="mt-2 text-sm text-muted">
              Partial Briefing totals · {usd(briefing.partialReportedMicros)} provider-reported ·{' '}
              {usd(briefing.partialEstimatedMicros)} estimated. These costs are outside the average.
            </p>
          ) : null}
        </>
      ) : (
        <p className="mt-1 text-sm text-muted">Publishing cost data is unavailable.</p>
      )}
    </section>
  );
}
