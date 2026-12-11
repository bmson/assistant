const TOPICS = [
  /\b(?:medical|diagnos(?:is|ed)|prescriptions?|medications?|glucose|insulin|lab (?:visits?|tests?|results?|follow[- ]?up)|therapy|therapist|clinics?|doctors?|dentists?|surgery|asthma|fertility|oncology|health (?:records?|results?|conditions?|appointments?)|blood (?:pressure|test)|biopsy|abortion|miscarriage|HIV|syphilis|medical leave|gender affirming)\b/i,
  /\b(?:intimate|sexual\w*|couples? (?:counsel(?:l)?ing|therapy|appointment)|relationship counsel(?:l)?ing|sex life|private partner|affair|intimacy|sexuality|sexual orientation|divorce settlement)\b/i,
  /\b(?:personal financ(?:es|ial)|bank (?:accounts?|loans?|balance|statements?|consultations?)|debts?|mortgages?|salary|credit (?:cards?|balance|score)|account balance|tax (?:returns?|appointments?)|invoice amount|overdraft|credit report|retirement balance|wire transfer|(?:my|our|your) (?:pay|income|savings|financial|net worth))\b/i,
];

const SUBJECT_STOP_WORDS = new Set(
  'about after before from have here just know more notes only please read said says show tell that their them there these this those time today under want were what when where which with would your yours'.split(
    ' ',
  ),
);
const READ_REQUEST =
  /^(?:(?:please|can you|could you|would you)\s+)*(?:what|when|where|who|how|why|which|is|are|do|did|does|find|look up|check|show|tell|summari[sz]e|read|recall|remind me|list|explain|compare|review)\b/i;
const TEXT_PARTS = /(?:[\r\n]+|(?<=[.!?;])\s+|,\s+(?:and|but|also)\s+)/i;
const EXCLUDES = /\b(?:do not|don['’]t|exclude|omit|leave out|without|never)\b/i;

export function hasSensitiveFact(text: string): boolean {
  return TOPICS.some((topic) => topic.test(text));
}

function subjectTerms(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])
      .filter((term) => !SUBJECT_STOP_WORDS.has(term))
      .map((term) => term.replace(/s$/, '')),
  );
}

/** Current owner wording may authorize a related subject. History and source text do not grant scope. */
export function sensitiveDisclosure(ownerText = '') {
  const request = ownerText.trim();
  const clauses = request.split(TEXT_PARTS);
  const requested = clauses
    .filter((clause) => READ_REQUEST.test(clause) && !EXCLUDES.test(clause))
    .join(' ');
  const exclusions = clauses.filter((clause) => EXCLUDES.test(clause)).join(' ');
  const topics = TOPICS.filter((topic) => topic.test(requested));
  const terms = subjectTerms(requested);
  const explicitlySupplied = (fragment: string) =>
    fragment.length > 8 && request.toLowerCase().includes(fragment.trim().toLowerCase());
  const permits = (fragment: string) => {
    const matched = TOPICS.filter((topic) => topic.test(fragment));
    if (!matched.length) return true;
    if (matched.some((topic) => topic.test(exclusions))) return false;
    if (explicitlySupplied(fragment)) return true;
    if (!matched.every((topic) => topics.includes(topic))) return false;
    const markers = matched.flatMap((topic) => [...subjectTerms(fragment.match(topic)?.[0] ?? '')]);
    const subjects = [...subjectTerms(fragment)].filter((term) => !markers.includes(term));
    // An exact named topic may authorize a generic question. When the owner
    // supplies identifying subject words, insist on the same subject in the source.
    const requestedMarkers = matched.flatMap((topic) => [
      ...subjectTerms(requested.match(topic)?.[0] ?? ''),
    ]);
    const requestSubjects = [...terms].filter((term) => !requestedMarkers.includes(term));
    return requestSubjects.length
      ? subjects.some((term) => requestSubjects.includes(term))
      : markers.some((term) => terms.has(term));
  };
  const text = (value: string): string => {
    const pieces = value.split(TEXT_PARTS);
    if (pieces.every(permits)) return value;
    return pieces
      .filter((part) => part.trim() && permits(part))
      .join('\n')
      .trim();
  };
  return { text };
}

const READ_TOOLS =
  /^(?:gmail\.(?:search|read_thread|read_message)|(?:conversations|memory)\.(?:search|recall|read|get)|tools\.read_result)$/;
const DISPLAY_FIELD =
  /^(?:title|label|subject|text|body|bodyText|bodyPreview|content|snippet|preview|summary|description|from|fromName|fromEmail|location|note|notes|reasons|value|quote|evidenceQuote|rationale|name|detail|details|nextAction|progress|excerpt|message|markdown|heading|sender|what|rawText|bodyPlain|plainText)$/i;

export function projectSensitiveFields<T>(
  value: T,
  scope: ReturnType<typeof sensitiveDisclosure>,
): T {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => projectSensitiveFields(item, scope)) as T;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const row = value as Record<string, unknown>;
  const unaskedSubject = ['subject', 'title', 'label'].some((key) => {
    const subject = row[key];
    return typeof subject === 'string' && Boolean(subject) && scope.text(subject) !== subject;
  });
  return Object.fromEntries(
    Object.entries(row).map(([key, child]) => [
      key,
      DISPLAY_FIELD.test(key) && typeof child === 'string'
        ? unaskedSubject
          ? ''
          : scope.text(child)
        : DISPLAY_FIELD.test(key) && Array.isArray(child)
          ? child.map((item) =>
              typeof item === 'string'
                ? unaskedSubject
                  ? ''
                  : scope.text(item)
                : projectSensitiveFields(item, scope),
            )
          : projectSensitiveFields(child, scope),
    ]),
  ) as T;
}

export function sensitiveReadResult<T>(
  toolName: string,
  result: T,
  scope: ReturnType<typeof sensitiveDisclosure>,
): T {
  if (!READ_TOOLS.test(toolName)) return result;
  return typeof result === 'string'
    ? (scope.text(result) as T)
    : projectSensitiveFields(result, scope);
}
