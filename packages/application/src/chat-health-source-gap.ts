import type { ApplicationChatMessage } from '@assistant/persistence';

const SLEEP_QUESTION =
  /^(?:what time|when) did i wake up(?: today)?,? and how did i sleep(?: last night)?\??$/i;
const ACTIVITY_QUESTION =
  /^how many steps did i take (today|yesterday),? and how was my heart[ -]rate\??$/i;
const PERIOD_FOLLOW_UP =
  /^(?:and |what about |how about )(today|yesterday|last night|the night before)\??$/i;
const HEALTH_DETAILS = /\b(?:sleep|slept|woke|wake|steps?|heart[ -]rate|bpm)\b/i;
const HEALTH_SELF_REPORT =
  /\b(?:woke|slept|got up|(?:heart[ -]rate|step count|wake time) (?:is|was)|(?:took|walked) [a-z -]+ steps)\b/i;

export function healthSourceGapReply(
  current: ApplicationChatMessage,
  history: readonly ApplicationChatMessage[],
): string | undefined {
  const text = current.text.trim();
  const period = PERIOD_FOLLOW_UP.exec(text)?.[1]?.toLowerCase();
  if (!period && !SLEEP_QUESTION.test(text) && !ACTIVITY_QUESTION.test(text)) return undefined;

  const previousOwnerTurns = history
    .slice(0, -1)
    .filter((row) => row.role === 'user' && row.origin === 'owner');
  // Preserve the normal answer path if the owner may have already supplied a
  // reading or time. This reply is only for a missing data source.
  if (
    previousOwnerTurns.some(
      ({ text }) => HEALTH_SELF_REPORT.test(text) || (/\d/.test(text) && HEALTH_DETAILS.test(text)),
    )
  )
    return undefined;

  const topicText = period
    ? (previousOwnerTurns.findLast((row) => !PERIOD_FOLLOW_UP.test(row.text.trim()))?.text.trim() ??
      '')
    : text;
  if (SLEEP_QUESTION.test(topicText)) {
    if (!period)
      return 'I don’t have access to your sleep data, so I can’t tell when you woke up or how you slept.';
    if (period === 'last night' || period === 'the night before')
      return `I don’t have access to your sleep data for ${period}, either.`;
  }

  const activity = ACTIVITY_QUESTION.exec(topicText);
  const day = period ?? activity?.[1]?.toLowerCase();
  if (activity && (day === 'today' || day === 'yesterday'))
    return (
      `I don’t have access to ${day}’s step count or heart-rate data. ` +
      'This assistant doesn’t connect directly to Apple Health. ' +
      'If you have a compatible MCP server for these readings, you can add it under Connected tools in web Settings or iPhone More.'
    );
  return undefined;
}
