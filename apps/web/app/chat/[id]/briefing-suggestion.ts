// The current producer writes an en-US civil date, optionally followed by a
// local clock and short zone. ICU versions use either " at " or ", " before
// the clock. Validate the shape without interpreting or converting its zone.
function proposalDate(value: string) {
  const match =
    /^([A-Z][a-z]{2}) ([1-9]|[12]\d|3[01]), ([1-9]\d{3})(?:(?: at |, )(?:[1-9]|1[0-2]):[0-5]\d[ \u00a0\u202f][AP]M ([A-Za-z0-9:+-]+))?$/.exec(
      value,
    );
  if (!match) return false;
  const [, month, day, year, zone] = match;
  if (
    zone &&
    !/^(?:UTC|(?:A|C|E|M|P|AK|HA|N)[DS]T|HST|GMT(?:[+-](?:[0-9]|1[0-3])(?::(?:15|30|45))?|\+14)?)$/.test(
      zone,
    )
  )
    return false;
  const monthIndex = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'
    .split(' ')
    .indexOf(month ?? '');
  return (
    monthIndex >= 0 &&
    new Date(Date.UTC(Number(year), monthIndex, Number(day))).getUTCDate() === Number(day)
  );
}

function proposalPart(value: string) {
  return value.length > 0 && value.trim() === value && !/[\r\n"]/.test(value);
}

// Match only the public occurrence labels emitted by bookingOccurrenceLabel.
const bookingTitles = [
  'Flight',
  'Hotel check-in',
  'Hotel check-out',
  'Booking departure',
  'Booking arrival',
  'Booking',
];

// Only rephrase known saved proposal templates. A source-local clock is a wall
// time, not an instant. Retain its zone, seconds, and calendar date as saved.
export function briefingSuggestion(summary: string) {
  const event = /^Add or update “([^“”]+)” for ([^“”]+) on your calendar\?$/.exec(summary);
  if (event?.[1] && event[2] && proposalPart(event[1]) && proposalDate(event[2]))
    return { title: event[1], action: 'Add or update this event?', date: event[2], source: '' };
  const cancellation =
    /^Remove the cancelled ([a-z-]+(?: [a-z-]+)?) on (.+) from your calendar\?$/.exec(summary);
  const booking =
    cancellation ??
    /^Add or update your ([a-z-]+(?: [a-z-]+)?) for (.+) on your calendar\?$/.exec(summary);
  if (booking) {
    const title = bookingTitles.find((label) => label.toLowerCase() === booking[1]);
    if (!title || !booking[2] || !proposalDate(booking[2])) return;
    return {
      title: cancellation ? `Cancelled ${booking[1]}` : title,
      action: cancellation ? 'Remove from your calendar?' : 'Add or update this event?',
      date: booking[2],
      source: '',
    };
  }
  const payment =
    /^“([^“”]+)”(?: from ([^“”]+))? is due ([^“”]+)\. Set a reminder two days before\?$/.exec(
      summary,
    );
  if (
    payment?.[1] &&
    payment[3] &&
    proposalPart(payment[1]) &&
    proposalDate(payment[3]) &&
    (payment[2] === undefined || (proposalPart(payment[2]) && !payment[2].includes(' is due ')))
  )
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
