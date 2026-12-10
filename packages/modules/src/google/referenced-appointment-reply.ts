// An RFC ancestor supplies identity, not intent. Compare what both original
// requests actually asked with the owner's complete affirmative instruction.
const day = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))`;
const slot = String.raw`${day}(?: at (?:(?:0?[1-9]|1[0-2])(?::[0-5]\d)? ?[ap]m|(?:[01]?\d|2[0-3])(?::[0-5]\d)?))?`;
const change = String.raw`(?:move|reschedule) (?:(?:my|our|your|the) )?(appointment|booking|reservation) (?:reference )?#?([a-z\d][a-z\d-]{2,39}) from (${slot}) to (${slot})`;
const request = new RegExp(
  `^please (?:reply|respond)(?: by email| to this email)? to ${change}[.!]?$`,
  'iu',
);
const answer = new RegExp(`^(?:please )?${change}$`, 'iu');
const acceptsSlot = new RegExp(
  `^(${slot}) (?:works(?: for (?:me|us))?|is (?:fine|good)(?: for (?:me|us))?)$`,
  'iu',
);

function changeKey(match: RegExpExecArray | null) {
  if (!match) return null;
  const [, kind, reference, from, to] = match;
  if (!kind || !reference || !/\d/u.test(reference) || !from || !to) return null;
  const next = to.toLowerCase();
  if (from.toLowerCase() === next) return null;
  return { key: [kind.toLowerCase(), reference, from.toLowerCase(), next].join('|'), next };
}

export function repeatedAppointmentReply(
  originals: readonly string[],
  replyLines: readonly string[],
): boolean {
  if (originals.length !== 2) return false;
  const [earlier, parent] = originals.map((body) =>
    changeKey(request.exec(body.trim().replace(/\s+/gu, ' '))),
  );
  if (!earlier || earlier.key !== parent?.key) return false;
  let answered = false;
  for (const line of replyLines) {
    if (/^(?:--|(?:kind )?regards|(?:all the )?best|sent from (?:my|mail)\b.*)[,.]?$/iu.test(line))
      break;
    for (const sentence of line
      .trim()
      .replace(/\s+/gu, ' ')
      .split(/[.!](?:\s+|$)/u)) {
      if (
        !sentence ||
        (!answered && /^(?:hi|hello|dear)(?:[ ,]+[\p{L}'’-]+){0,2},?$/iu.test(sentence)) ||
        /^(?:many thanks|thanks|thank you)(?: again)?[,]?$/iu.test(sentence)
      )
        continue;
      if (acceptsSlot.exec(sentence)?.[1]?.toLowerCase() === earlier.next) continue;
      if (answered || changeKey(answer.exec(sentence))?.key !== earlier.key) return false;
      answered = true;
    }
  }
  return answered;
}
