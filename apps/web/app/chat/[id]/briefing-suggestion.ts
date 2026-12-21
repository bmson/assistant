// Only rephrase known saved proposal templates. A source-local clock is a wall
// time, not an instant. Retain its zone, seconds, and calendar date as saved.
export function briefingSuggestion(summary: string) {
  const event = /^Add or update “([^“”]+)” for ([^“”]+) on your calendar\?$/.exec(summary);
  if (event?.[1] && event[2])
    return { title: event[1], action: 'Add or update this event?', date: event[2], source: '' };
  const payment =
    /^“([^“”]+)”(?: from ([^“”]+))? is due ([^“”]+)\. Set a reminder two days before\?$/.exec(
      summary,
    );
  if (payment?.[1] && payment[3] && !payment[2]?.includes(' is due '))
    return {
      title: payment[1],
      action: 'Set a reminder two days before?',
      date: 'Due ' + payment[3],
      source: payment[2] ? 'From ' + payment[2] : '',
    };
  const reminder = /^(.+) due (.+), from (.+) — want a reminder beforehand\?$/.exec(summary);
  const match =
    reminder ?? /^(.+) on (.+), from (.+) — add or update your calendar\?$/.exec(summary);
  if (!match) return;
  const [, what, when, from] = match;
  if (!what || !when || !from) return;
  const date = when.replace(
    /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?(?= |$)/,
    (saved, day, clock) => {
      const value = new Date(`${day}T00:00:00Z`);
      if (!Number.isFinite(+value) || value.toISOString().slice(0, 10) !== day) return saved;
      const formatted = value.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      });
      return clock ? `${formatted} at ${clock.replace(/^(\d\d:\d\d):00$/, '$1')}` : formatted;
    },
  );
  return {
    title: what,
    action: reminder ? 'Set an advance reminder?' : 'Add or update this event?',
    date: reminder ? 'Due ' + date : date,
    source: 'From ' + from,
  };
}
