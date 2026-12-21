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
  missingKinds = [],
}: {
  publishingCosts: PublishingCosts;
  missingKinds?: readonly string[];
}) {
  const modelFree = new Map(
    publishingCosts?.sharedWithoutDispatch.map(({ label, covered }) => [label, covered]),
  );
  const publications = publishingCosts
    ? [
        { label: 'Morning Briefing', summary: 'Briefing', ...publishingCosts.briefing },
        { label: 'Evening look-ahead', summary: 'Evening look-ahead', ...publishingCosts.evening },
        {
          label: 'Evening weather briefing',
          summary: 'Evening weather briefing',
          ...publishingCosts.eveningWeather,
        },
        {
          label: 'Scheduled reminders',
          summary: 'scheduled reminder',
          ...publishingCosts.reminders,
        },
        {
          label: 'Pulse review executions',
          summary: 'Pulse execution',
          ...publishingCosts.pulseExecutions,
        },
        {
          label: 'Monthly renewals',
          summary: 'monthly renewal digest',
          ...publishingCosts.renewals,
        },
        {
          label: 'Weekly reviews',
          summary: 'weekly review',
          ...publishingCosts.weeklyReviews,
        },
        {
          label: 'Three-day renewal briefings',
          summary: 'three-day renewal briefing',
          ...publishingCosts.weekdayRenewals,
        },
        {
          label: 'School care briefings',
          summary: 'school care briefing',
          ...publishingCosts.schoolCareLeads,
        },
        {
          label: 'Outage catch-up',
          summary: 'catch-up digest',
          ...publishingCosts.catchUp,
        },
        {
          label: 'Leave-by alerts',
          summary: 'leave-by alert',
          ...publishingCosts.leaveBy,
        },
        {
          label: 'Completed email follow-ups',
          summary: 'follow-up closure notice',
          ...publishingCosts.commitmentClosed,
        },
        {
          label: 'Calendar reconnect notices',
          summary: 'Calendar reconnect notice',
          ...publishingCosts.calendarReconnect,
        },
        {
          label: 'Watchdog alerts',
          summary: 'watchdog alert',
          ...publishingCosts.watchdog,
        },
        {
          label: 'Curiosity questions',
          summary: 'curiosity question',
          ...publishingCosts.curiosity,
        },
        {
          label: 'Application confirmation results',
          summary: 'application confirmation result',
          ...publishingCosts.applicationResults,
        },
        {
          label: 'Generated email cards',
          summary: 'generated email card',
          ...publishingCosts.emailCards,
        },
      ].filter(({ saved }) => saved > 0)
    : [];
  return (
    <section
      aria-labelledby="proactive-model-costs"
      className={`${cardShellClass} mt-6 p-4 sm:p-5`}
    >
      <h2 id="proactive-model-costs" className="text-lg font-semibold text-strong">
        Proactive publishing model cost
      </h2>
      {publishingCosts ? (
        <>
          <p className="mt-1 text-sm text-muted">
            Publishing costs over the last 24 hours. Averages cover only items with a known cost.
            Shared charges stay with the publishing job. A card can show $0 when its verified
            publishing job made no model call.
            {publishingCosts.leaveBy.saved > 0 &&
              ' Leave-by costs cover the alert text only. Maps and phone delivery are excluded.'}
          </p>
          {publishingCosts.calendarReconnect.saved > 0 ? (
            <p className="mt-1 text-sm text-muted">
              Calendar reconnect costs cover the saved notice only. They exclude provider and phone
              delivery costs.
            </p>
          ) : null}
          {publishingCosts.commitmentClosed.saved > 0 ? (
            <p className="mt-1 text-sm text-muted">
              Follow-up costs cover the closure notice only. They exclude mail analysis and reply
              drafting.
            </p>
          ) : null}
          {missingKinds.map((kind) => (
            <p key={kind} className="mt-1 text-sm text-muted">
              {kind} publishing cost data is unavailable.
            </p>
          ))}
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm tabular-nums">
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Saved</th>
                  <th scope="col">Cost known</th>
                  <th scope="col">Shared, unpriced</th>
                  <th scope="col">Unknown</th>
                  <th scope="col">USD per known item</th>
                </tr>
              </thead>
              <tbody>
                {publications.length > 0 ? (
                  <tr>
                    <th
                      scope="rowgroup"
                      colSpan={6}
                      className="pt-3 pb-1 font-semibold text-strong"
                    >
                      Publishing jobs
                    </th>
                  </tr>
                ) : null}
                {publications.map(
                  ({ label, saved, known, unknown, reportedMicros, estimatedMicros }) => (
                    <tr key={label}>
                      <th scope="row" className="py-1 font-medium">
                        {label}
                      </th>
                      <td>{saved}</td>
                      <td>{known}</td>
                      <td>0</td>
                      <td>{unknown}</td>
                      <td>{known ? usd((reportedMicros + estimatedMicros) / known) : '—'}</td>
                    </tr>
                  ),
                )}
              </tbody>
              <tbody>
                {publishingCosts.byKind.length > 0 ? (
                  <tr>
                    <th
                      scope="rowgroup"
                      colSpan={6}
                      className="pt-3 pb-1 font-semibold text-strong"
                    >
                      Saved cards and notices by kind
                    </th>
                  </tr>
                ) : null}
                {publishingCosts.byKind.map(({ label, saved, shared, unknown }) => {
                  const known = modelFree.get(label) ?? 0;
                  return (
                    <tr key={label}>
                      <th scope="row" className="py-1 font-medium">
                        {label}
                      </th>
                      <td>{saved}</td>
                      <td>{known}</td>
                      <td>{shared - known}</td>
                      <td>{unknown}</td>
                      <td>{known ? usd(0) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {publishingCosts.publishingJobsByKind.length > 0 ? (
            <div className="mt-5 border-t border-edge pt-4 text-sm">
              <h3 className="font-semibold text-strong">Publishing job cost per covered card</h3>
              <p className="mt-1 text-muted">
                Each row divides the cost of distinct publishing jobs by the number of cards of that
                kind they published. Only jobs with complete costs count. A job can appear in
                several rows, so don’t add these amounts together. This average does not assign a
                charge to an individual card.
              </p>
              <ul className="mt-2 divide-y divide-edge tabular-nums">
                {publishingCosts.publishingJobsByKind.map(
                  ({ label, saved, covered, jobs, reportedMicros, estimatedMicros }) => (
                    <li key={label} className="py-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 font-medium text-strong">
                        <span>{label}</span>
                        <span>{usd((reportedMicros + estimatedMicros) / covered)} per card</span>
                      </div>
                      <p className="text-muted">
                        {covered} of {saved} {saved === 1 ? 'saved card' : 'saved cards'} covered ·{' '}
                        {jobs} {jobs === 1 ? 'job' : 'jobs'}
                      </p>
                      <p className="text-muted">
                        Job totals · {usd(reportedMicros)} provider-reported ·{' '}
                        {usd(estimatedMicros)} estimated
                      </p>
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
          {publishingCosts.sharedWithoutDispatch.length > 0 ? (
            <div className="mt-3 text-sm">
              <h3 className="font-medium text-strong">Cards published without a model call</h3>
              <p className="text-muted">
                Only these cards count toward the $0 average for their kind. Earlier analysis and
                delivery costs are excluded.
              </p>
              <ul className="mt-1 space-y-1">
                {publishingCosts.sharedWithoutDispatch.map(({ label, covered, saved }) => (
                  <li key={label}>
                    {label} · {covered} of {saved} saved
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {publications.map((totals) => (
            <div key={totals.label}>
              {totals.known > 0 ? (
                <p className="mt-3 text-sm text-muted">
                  Known {totals.summary} totals · {usd(totals.reportedMicros)} provider-reported ·{' '}
                  {usd(totals.estimatedMicros)} estimated
                  {totals.provenZero > 0 ? ` · ${totals.provenZero} with no model dispatch` : ''}
                </p>
              ) : null}
              {totals.hasPartialAmount ? (
                <p className="mt-2 text-sm text-muted">
                  Partial {totals.summary} totals · {usd(totals.partialReportedMicros)}{' '}
                  provider-reported · {usd(totals.partialEstimatedMicros)} estimated. These costs
                  are outside the average.
                </p>
              ) : null}
            </div>
          ))}
        </>
      ) : (
        <p className="mt-1 text-sm text-muted">Publishing cost data is unavailable.</p>
      )}
    </section>
  );
}
