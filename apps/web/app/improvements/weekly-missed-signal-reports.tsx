import {
  PULSE_COMMITMENT_HORIZON_HOURS,
  rankWeeklyAuditMisses,
  rankWeeklyAuditStages,
  type WeeklyAuditFamily,
  type WeeklyAuditReport,
  type WeeklyAuditStage,
} from '@assistant/persistence';

const weekKey = (report: WeeklyAuditReport) =>
  JSON.stringify([report.startDate, report.endDate, report.timeZone]);

const stageLabels: Record<WeeklyAuditStage, string> = {
  scheduling: 'Scheduled check did not run',
  'source-read': 'Calendar read failed',
  selection: 'Event lead was not selected',
  delivery: 'In-app notice could not be saved',
  timing: 'In-app notice arrived after the lead window',
};

const stageNames: Record<WeeklyAuditStage, string> = {
  scheduling: 'Scheduling',
  'source-read': 'Source read',
  selection: 'Selection',
  delivery: 'Saving the notice',
  timing: 'Delivery timing',
};

function MissesByStage({ reports }: { reports: readonly WeeklyAuditReport[] }) {
  const { stages, unattributed } = rankWeeklyAuditStages(reports);
  if (!stages.length && !unattributed) return null;
  return (
    <div className="space-y-1 text-sm">
      <p className="font-medium">Confirmed misses by stage</p>
      {stages.length > 0 && (
        <ul aria-label="Confirmed misses by stage" className="list-disc pl-5">
          {stages.map(({ stage, count }) => (
            <li key={stage} data-miss-stage={stage}>
              {stageNames[stage]} · {count}
            </li>
          ))}
        </ul>
      )}
      {unattributed > 0 && (
        <p className="text-muted">Earlier reports lack stage details for {unattributed}.</p>
      )}
    </div>
  );
}

function stageLabel(stage: WeeklyAuditStage, family?: WeeklyAuditFamily) {
  if (family === 'commitment' && stage === 'selection') return 'Commitment alert was not selected';
  if (family === 'commitment' && stage === 'source-read') return 'Commitment read failed';
  if (family === 'renewal' && stage === 'delivery') return 'Renewal reminder could not be saved';
  if (family === 'school' && stage === 'delivery') return 'School-form reminder could not be saved';
  if (family === 'shipment' && stage === 'delivery') return 'Shipment notice could not be saved';
  return stageLabels[stage];
}

export function WeeklyMissedSignalReports({ reports }: { reports: WeeklyAuditReport[] }) {
  if (!reports.length) return null;
  const weeks = new Map<string, WeeklyAuditReport[]>();
  for (const report of reports) {
    const key = weekKey(report);
    const week = weeks.get(key) ?? [];
    week.push(report);
    weeks.set(key, week);
  }
  return (
    <section className="mt-8 space-y-4" aria-labelledby="weekly-missed-signals">
      <h2 className="text-lg font-semibold" id="weekly-missed-signals">
        Weekly missed signals
      </h2>
      {[...weeks.values()]
        .filter((week) => week.length > 1)
        .map((week) => {
          const [first] = week;
          if (!first) return null;
          const ranked = rankWeeklyAuditMisses(week);
          const time = new Intl.DateTimeFormat('en', {
            dateStyle: 'medium',
            timeStyle: 'short',
            timeZone: first.timeZone,
          });
          const civilDate = new Intl.DateTimeFormat('en', {
            dateStyle: 'medium',
            timeZone: first.timeZone,
          });
          return (
            <section
              key={first.scheduleId + first.startDate}
              className="space-y-2 rounded-xl border p-4"
            >
              <h3 className="font-semibold">
                Top confirmed misses for the week of {first.startDate}
              </h3>
              <p className="text-sm">
                {week.reduce((sum, report) => sum + report.misses, 0)} confirmed misses across
                audited sources.
              </p>
              <MissesByStage reports={week} />
              {ranked.length ? (
                <ol className="list-decimal space-y-2 pl-5 text-sm">
                  {ranked.map((miss) => (
                    <li key={miss.key} data-ranked-occurrence-key={miss.key}>
                      {miss.family === 'renewal'
                        ? 'Renewal'
                        : miss.family === 'school'
                          ? 'School form'
                          : miss.family === 'shipment'
                            ? 'Shipment'
                            : miss.family === 'commitment'
                              ? 'Commitment'
                              : 'Calendar'}{' '}
                      · {stageLabel(miss.stage, miss.family)} ·{' '}
                      <time dateTime={miss.deadline}>
                        {(miss.family === 'school' ? civilDate : time).format(
                          new Date(miss.deadline),
                        )}
                      </time>
                      <p className="break-words text-xs text-muted">
                        Source reference {miss.sourceRef}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : null}
              <p className="text-xs text-muted">Ranked by deadline, then stable occurrence key.</p>
            </section>
          );
        })}
      {reports.map((report) => {
        const commitment = report.family === 'commitment';
        const shipment = report.family === 'shipment';
        const school = report.family === 'school';
        const renewal = report.family === 'renewal';
        const singleSource = weeks.get(weekKey(report))?.length === 1;
        const deadline = new Intl.DateTimeFormat('en', {
          dateStyle: 'medium',
          ...(school ? {} : { timeStyle: 'short' as const }),
          timeZone: report.timeZone,
        });
        return (
          <article
            key={report.scheduleId + report.startDate}
            className="space-y-3 rounded-xl border p-4"
          >
            <h3 className="font-semibold">Week of {report.startDate}</h3>
            <p className="text-sm">
              {renewal
                ? 'Verified renewal reminders three days before their due dates, Tuesday through Saturday.'
                : school
                  ? 'Owner-authored school-form reminders.'
                  : shipment
                    ? 'Verified shipment notices in the morning briefing.'
                    : commitment
                      ? `Commitment alerts in the ${PULSE_COMMITMENT_HORIZON_HOURS} hours before their deadlines.`
                      : 'In-person event leads on the authorized calendar.'}
            </p>
            {report.coverage === 'complete' ? (
              <p className="text-sm">{report.eligible} verified opportunities</p>
            ) : (
              <p className="text-sm">
                {renewal
                  ? report.coverage === 'partial'
                    ? 'Renewal reminder coverage was incomplete.'
                    : 'Renewal reminder evidence was unavailable.'
                  : school
                    ? report.coverage === 'partial'
                      ? 'School-form coverage was incomplete.'
                      : 'School-form evidence was unavailable.'
                    : shipment
                      ? report.coverage === 'partial'
                        ? 'Shipment coverage was incomplete.'
                        : 'Shipment evidence was unavailable.'
                      : commitment
                        ? report.coverage === 'partial'
                          ? 'Commitment coverage was incomplete.'
                          : 'Commitment evidence was unavailable.'
                        : report.coverage === 'partial'
                          ? 'Calendar coverage was incomplete.'
                          : 'Calendar evidence was unavailable.'}{' '}
                {report.eligible} verified so far. The full opportunity count is unknown.
              </p>
            )}
            <p className="text-sm">
              {report.delivered} on time · {report.quiet} intentionally quiet · {report.misses}{' '}
              confirmed misses · {report.unresolved} unresolved
            </p>
            {singleSource && <MissesByStage reports={[report]} />}
            {report.top.length > 0 && singleSource && (
              <>
                <p className="text-sm">
                  Showing {report.top.length} of {report.misses}. Ranked by earliest deadline, then
                  stable occurrence key.
                </p>
                <ol className="list-decimal space-y-2 pl-5 text-sm">
                  {report.top.map((miss) => (
                    <li key={miss.key} data-occurrence-key={miss.key}>
                      {stageLabel(miss.stage, report.family)} ·{' '}
                      <time dateTime={miss.deadline}>
                        {deadline.format(new Date(miss.deadline))}
                      </time>
                      <p className="break-words text-xs text-muted">
                        Source reference {miss.sourceRef}
                      </p>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </article>
        );
      })}
    </section>
  );
}
