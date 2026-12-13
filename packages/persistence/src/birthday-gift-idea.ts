import { createHash } from 'node:crypto';

import type { BirthdayReminder } from './occasion-reminders.js';
import type { Records } from './records.js';

export const birthdayGiftPartType = 'data-birthday-gift-idea';
export const birthdayGiftPreferenceLimit = 50;

const ideas = [
  {
    interest: 'watercolor painting',
    idea: 'A small watercolor set',
    exclusions: [
      'watercolor',
      'watercolors',
      'watercolor painting',
      'art supplies',
      'paint',
      'painting supplies',
      'watercolor sets',
    ],
  },
  {
    interest: 'birdwatching',
    idea: 'A pocket bird guide',
    exclusions: [
      'birdwatching',
      'bird guides',
      'books',
      'field guides',
      'bird guide',
      'field guide',
    ],
  },
] as const;

export interface BirthdayGiftTarget {
  contactId: string;
  occasionId: string;
  birthday: string;
  due: string;
  stage?: 'order';
}

export interface BirthdayGiftReference extends BirthdayGiftTarget {
  memoryId: string;
  contentHash: string;
}

export type BirthdayGiftPreference = Pick<
  Records['memories'],
  | 'id'
  | 'content'
  | 'contentHash'
  | 'ownerConfirmed'
  | 'originTrust'
  | 'quarantined'
  | 'validFrom'
  | 'validUntil'
  | 'expiresAt'
  | 'supersededById'
> & { tombstoned: boolean };

const dayMs = 86_400_000;
const civilDate = (value: Date) => value.toISOString().slice(0, 10);
export const giftLocalDay = (now: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

export function birthdayGiftTarget(
  rows: readonly Pick<
    Records['occasions'],
    | 'id'
    | 'contactId'
    | 'kind'
    | 'month'
    | 'day'
    | 'recurrence'
    | 'quarantined'
    | 'ownerConfirmed'
    | 'deceased'
  >[],
  due: string,
  stage?: BirthdayGiftTarget['stage'],
): BirthdayGiftTarget | null {
  const active = rows.filter((row) => row.kind === 'birthday' && !row.quarantined);
  const [row] = active;
  if (
    active.length !== 1 ||
    !row ||
    row.ownerConfirmed !== true ||
    row.recurrence !== 'annual' ||
    row.deceased
  )
    return null;
  const birthday = civilDate(
    new Date(Date.parse(`${due}T00:00:00Z`) + (stage === 'order' ? 10 : 21) * dayMs),
  );
  return birthday.slice(5) ===
    `${String(row.month).padStart(2, '0')}-${String(row.day).padStart(2, '0')}`
    ? { contactId: row.contactId, occasionId: row.id, birthday, due, ...(stage && { stage }) }
    : null;
}

export function birthdayGiftOrderTarget(source: BirthdayReminder): BirthdayGiftTarget {
  return {
    contactId: source.contactId,
    occasionId: source.occasionId,
    birthday: source.occurrence,
    due: source.due,
    stage: 'order',
  };
}

const birthdayGiftDigest = (target: BirthdayGiftTarget) =>
  createHash('sha256')
    .update(JSON.stringify([target.contactId, target.birthday.slice(0, 4)]))
    .digest('hex');

export const birthdayGiftReceipt = (agentId: string, target: BirthdayGiftTarget) =>
  `birthday-gift${target.stage === 'order' ? '-order' : ''}:${agentId}:${birthdayGiftDigest(target)}`;

export const morningGiftIdeaKey = (target: BirthdayGiftTarget) =>
  `morning-gift-idea:${birthdayGiftDigest(target)}`;

export function selectBirthdayGift(
  target: BirthdayGiftTarget,
  preferences: readonly BirthdayGiftPreference[],
  now: Date,
  personName: string,
) {
  if (preferences.length > birthdayGiftPreferenceLimit) return null;
  const positives = new Map<string, { memory: BirthdayGiftPreference; scoped: boolean }>();
  const exclusions = new Set<string>();
  let scopedChoice = false;
  for (const memory of preferences) {
    if (
      memory.tombstoned ||
      memory.quarantined ||
      !memory.ownerConfirmed ||
      memory.originTrust !== 'owner' ||
      memory.supersededById ||
      (memory.validFrom && memory.validFrom > now) ||
      (memory.validUntil && memory.validUntil <= now) ||
      (memory.expiresAt && memory.expiresAt <= now)
    )
      continue;
    if (
      typeof memory.content !== 'string' ||
      createHash('sha256').update(memory.content).digest('hex') !== memory.contentHash
    )
      return null;
    const clauses = memory.content.toLowerCase().split(/(?:[.;\n]+|\s+but\s+)/u);
    for (const raw of clauses) {
      const normalized = raw.trim().replace(/\s+/gu, ' ').replace(/’/gu, "'");
      const name = personName.trim().toLowerCase().replace(/\s+/gu, ' ');
      const clause = normalized.startsWith(`${name} `)
        ? normalized.slice(name.length + 1)
        : normalized;
      if (!clause) continue;
      const parsed =
        /^(?:for (\d{4}),? )?(?:(?:they|he|she) )?(likes?|enjoys?|loves?|dislikes?|avoids?|does not like|doesn't like|do not like|don't like|no) (.+)$/u.exec(
          clause,
        );
      // Unrecognized current preference text could contain a restriction.
      if (!parsed) return null;
      const [, year, verb, subject] = parsed;
      if (year && year !== target.birthday.slice(0, 4)) continue;
      if (!subject || subject.length > 80) return null;
      if (verb && /^(?:likes?|enjoys?|loves?)$/u.test(verb)) {
        if (!ideas.some((candidate) => candidate.interest === subject)) return null;
        if (year) scopedChoice = true;
        const prior = positives.get(subject);
        if (
          !prior ||
          (year && !prior.scoped) ||
          (Boolean(year) === prior.scoped && memory.id < prior.memory.id)
        )
          positives.set(subject, { memory, scoped: Boolean(year) });
      } else {
        const supported = ideas.some((candidate) =>
          candidate.exclusions.some((category) => subject === category),
        );
        if (!supported) return null;
        exclusions.add(subject);
      }
    }
  }
  for (const candidate of ideas) {
    const positive = positives.get(candidate.interest);
    if (
      !positive ||
      (scopedChoice && !positive.scoped) ||
      candidate.exclusions.some((category) => exclusions.has(category))
    )
      continue;
    const { id: memoryId, contentHash } = positive.memory;
    return { reference: { ...target, memoryId, contentHash }, idea: candidate.idea };
  }
  return null;
}

export function sameBirthdayGiftTarget(
  a: BirthdayGiftTarget | null,
  b: BirthdayGiftTarget,
): boolean {
  return Boolean(
    a &&
      a.contactId === b.contactId &&
      a.occasionId === b.occasionId &&
      a.birthday === b.birthday &&
      a.due === b.due &&
      a.stage === b.stage,
  );
}

export function sameBirthdayGift(a: BirthdayGiftReference, b: BirthdayGiftReference): boolean {
  return (
    sameBirthdayGiftTarget(a, b) && a.memoryId === b.memoryId && a.contentHash === b.contentHash
  );
}

export function birthdayGiftPart(reference: BirthdayGiftReference) {
  return { type: birthdayGiftPartType, data: reference };
}

export function parseBirthdayGiftReference(value: unknown): BirthdayGiftReference | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
  const date = /^\d{4}-\d{2}-\d{2}$/u;
  if (
    ![row.contactId, row.occasionId, row.memoryId].every(
      (id) => typeof id === 'string' && uuid.test(id),
    ) ||
    ![row.birthday, row.due].every(
      (day) => typeof day === 'string' && date.test(day) && Number.isFinite(Date.parse(day)),
    ) ||
    (row.stage !== undefined && row.stage !== 'order') ||
    typeof row.contentHash !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(row.contentHash)
  )
    return null;
  return row as unknown as BirthdayGiftReference;
}

export const birthdayGiftPlanOrigin = 'birthday_gift_plan';
export const birthdayGiftPlanTitle = 'Birthday gift plan';

export function birthdayGiftPlanSource(agentId: string, creationKey: string): string | null {
  const digest = /^birthday-gift-plan:([a-f0-9]{64})$/u.exec(creationKey)?.[1];
  return digest ? `birthday-gift:${agentId}:${digest}` : null;
}

export function birthdayGiftPlanProposal(agentId: string, gift: BirthdayGiftReference, now: Date) {
  const sourceRef = birthdayGiftReceipt(agentId, gift);
  const creationKey = `birthday-gift-plan:${sourceRef.slice(-64)}`;
  const command = { action: 'create', title: birthdayGiftPlanTitle, creationKey };
  return {
    sourceRef,
    origin: birthdayGiftPlanOrigin,
    summary: 'Plan this birthday gift',
    proposedAction: `Request owner approval using situations.change with exactly these arguments: ${JSON.stringify(command)}. Create only the private planning pack from the confirmed birthday and gift idea in the saved proposal. Keep purchases, bookings, messages and reminders outside this task.`,
    expiresAt: new Date(now.getTime() + 7 * dayMs),
  };
}

export function birthdayGiftPlanSuggestionPart(
  id: string,
  proposal: ReturnType<typeof birthdayGiftPlanProposal>,
) {
  return {
    type: 'suggestion',
    suggestionId: id,
    summary: proposal.summary,
    proposedAction: proposal.proposedAction,
    birthdayGiftPlan: true,
  };
}

export function storedBirthdayGiftReference(parts: unknown): BirthdayGiftReference | null {
  if (!Array.isArray(parts)) return null;
  const giftParts = parts.filter((part) => part?.type === birthdayGiftPartType);
  return giftParts.length === 1 ? parseBirthdayGiftReference(giftParts[0]?.data) : null;
}

export function birthdayGiftPlanContents(gift: {
  name: string;
  idea: string;
  reference: BirthdayGiftReference;
}) {
  return {
    title: `Birthday gift plan · ${gift.name.trim().replace(/\s+/gu, ' ').slice(0, 100)}`,
    notes: [
      { title: 'Confirmed birthday', details: gift.reference.birthday },
      { title: 'Gift idea', details: gift.idea },
      {
        title: 'Check budget and delivery',
        details: 'Check the budget and any delivery cutoff before deciding whether to buy.',
      },
    ],
  };
}
