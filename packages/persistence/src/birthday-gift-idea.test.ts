import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  type BirthdayGiftPreference,
  birthdayGiftTarget,
  selectBirthdayGift,
} from './birthday-gift-idea.js';

const now = new Date('2031-12-20T15:45:00Z');
const target = {
  contactId: 'person',
  occasionId: 'birthday',
  birthday: '2032-01-10',
  due: '2031-12-20',
};
const note = (id: string, content: string): BirthdayGiftPreference => ({
  id,
  content,
  contentHash: createHash('sha256').update(content).digest('hex'),
  ownerConfirmed: true,
  originTrust: 'owner',
  quarantined: false,
  validFrom: null,
  validUntil: null,
  expiresAt: null,
  supersededById: null,
  tombstoned: false,
});

it('limits a year-specific choice without overriding exclusions', () => {
  const positive = note('1', 'Likes watercolor painting.');
  const chosen = note('2', 'For 2032, likes birdwatching.');
  expect(selectBirthdayGift(target, [positive, chosen], now, 'Fixture')?.reference.memoryId).toBe(
    '2',
  );
  expect(
    selectBirthdayGift(target, [positive, chosen, note('3', 'Dislikes books.')], now, 'Fixture'),
  ).toBeNull();
  expect(
    selectBirthdayGift({ ...target, birthday: '2033-01-10' }, [positive, chosen], now, 'Fixture')
      ?.reference.memoryId,
  ).toBe('1');
});

it('withholds an idea when owner notes do not give an unambiguous eligible option', () => {
  const art = note('art', 'Fixture likes watercolor painting.');
  const bird = note('bird', 'They like birdwatching.');
  expect(
    selectBirthdayGift(target, [art, bird, note('no-art', 'No art supplies.')], now, 'Fixture')
      ?.idea,
  ).toBe('A pocket bird guide');
  expect(
    selectBirthdayGift(
      target,
      [art, note('unknown', 'Gift preferences are complicated.')],
      now,
      'Fixture',
    ),
  ).toBeNull();
  expect(selectBirthdayGift(target, [art, note('all', 'No gifts.')], now, 'Fixture')).toBeNull();
  expect(selectBirthdayGift(target, [{ ...art, tombstoned: true }], now, 'Fixture')).toBeNull();
});

it('only uses the confirmed civil birthday and leaves a leap birthday quiet in other years', () => {
  const birthday = {
    id: 'birthday',
    contactId: 'person',
    kind: 'birthday',
    month: 2,
    day: 29,
    recurrence: 'annual',
    ownerConfirmed: true,
    quarantined: false,
    deceased: false,
  };
  expect(birthdayGiftTarget([birthday], '2032-02-08')?.birthday).toBe('2032-02-29');
  expect(birthdayGiftTarget([birthday], '2031-02-08')).toBeNull();
  expect(birthdayGiftTarget([{ ...birthday, ownerConfirmed: false }], '2032-02-08')).toBeNull();
  expect(birthdayGiftTarget([{ ...birthday, deceased: true }], '2032-02-08')).toBeNull();
  expect(birthdayGiftTarget([birthday, { ...birthday, day: 28 }], '2032-02-08')).toBeNull();
});
