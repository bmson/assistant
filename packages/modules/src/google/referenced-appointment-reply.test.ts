import { expect, it } from 'vitest';
import { repeatedAppointmentReply } from './referenced-appointment-reply.js';

const request =
  'Please respond by email to move your reservation #BL-647 from 2027-01-05 at 10:00 to 2027-01-07 at 14:00.';
const answer =
  'Please reschedule my reservation #BL-647 from 2027-01-05 at 10:00 to 2027-01-07 at 14:00.';
const repeated = [request, request];

it('binds the same dated change independently of greeting, possessive and explicit action verb', () => {
  expect(
    repeatedAppointmentReply(repeated, [
      'Hi,',
      answer,
      '2027-01-07 at 14:00 works for us.',
      'Thank you.',
    ]),
  ).toBe(true);
});

it.each([
  ['unrelated reply', ['The receipt number is 647.']],
  ['asking a question', [answer.replace('.', '?')]],
  ['alternative date', [answer, answer.replace('2027-01-07', '2027-01-08')]],
  ['retraction', [answer, 'Actually, please keep the original time.']],
  ['quoted instruction', ['Thanks.', '> ' + answer]],
  ['signature-only instruction', ['Best,', answer]],
  ['different source reference', [answer.replace('BL-647', 'BL-648')]],
  ['negative instruction', [answer.replace('Please reschedule', 'Please do not reschedule')]],
] as const)('does not settle an earlier request using %s', (_name, lines) => {
  expect(repeatedAppointmentReply(repeated, lines)).toBe(false);
});

it('requires both authenticated requests to agree on the reference and the full requested change', () => {
  for (const different of [
    request.replace('2027-01-05', '2027-01-06'),
    request.replace('14:00', '15:00'),
    request.replace('BL-647', 'BL-648'),
    'Please reply with your receipt number.',
  ])
    expect(repeatedAppointmentReply([request, different], [answer])).toBe(false);
});
