import type { CalendarDigestChange } from '@assistant/persistence';

export function CalendarChanges({
  changes,
  timeZone,
}: {
  changes: CalendarDigestChange[];
  timeZone: string;
}) {
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  });
  return (
    <details className="mx-4 my-2 rounded-lg border border-white/15 px-4 py-2" open>
      <summary className="cursor-pointer font-medium">Calendar changes</summary>
      <ul className="mt-2 max-h-44 space-y-3 overflow-y-auto pb-1 text-sm">
        {changes.map(({ current, previous, occurrence }) => {
          const endOnly = current?.start === previous.start && current.end !== previous.end;
          const timeChanged = current?.start !== previous.start || endOnly;
          const placeChanged = current && current.location !== previous.location;
          return (
            <li
              key={JSON.stringify([
                occurrence.sourceId,
                occurrence.calendarId,
                occurrence.occurrenceId,
              ])}
            >
              <p className="font-medium">
                {current?.title ?? previous.title}
                {current ? '' : ' cancelled'}
              </p>
              <p className="text-stage-muted">
                {current && timeChanged ? (
                  <>
                    {endOnly ? 'End time changed from ' : 'Moved from '}
                    {endOnly
                      ? time.format(new Date(previous.end))
                      : date.format(new Date(previous.start))}
                    {placeChanged && previous.location ? ` at ${previous.location}` : ''}
                    {' to '}
                    {endOnly
                      ? time.format(new Date(current.end))
                      : date.format(new Date(current.start))}
                    {placeChanged && current.location ? ` at ${current.location}` : ''}
                    {placeChanged && !current.location ? ' (location removed)' : ''}
                  </>
                ) : (
                  <>
                    {date.format(new Date(previous.start))}
                    {placeChanged
                      ? ` · Location changed from ${previous.location ?? 'unspecified'} to ${current.location ?? 'unspecified'}`
                      : ''}
                  </>
                )}
              </p>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
