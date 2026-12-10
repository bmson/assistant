import { describe, expect, it } from 'vitest';
import { sensitiveDisclosure, sensitiveReadResult } from './sensitive-disclosure.js';

describe('request-scoped private text', () => {
  it('preserves an ordinary answer and withholds independently recognized private topics', () => {
    const ordinary = sensitiveDisclosure('What time is the rehearsal?');
    expect(
      ordinary.text(
        'Rehearsal is at noon. Cedar medication: violet. Ember couples counseling: amber. Finch bank balance: 440.',
      ),
    ).toBe('Rehearsal is at noon.');
  });

  it('requires the related subject and withholds independent sensitive clauses', () => {
    const scoped = sensitiveDisclosure('What is the Cedar medication?');
    expect(scoped.text('Cedar medication: violet, and Finch bank balance: 440.')).toBe(
      'Cedar medication: violet',
    );
    expect(scoped.text('Aster medication: saffron.')).toBe('');
    expect(scoped.text('Cedar couples counseling: amber.')).toBe('');
    expect(
      sensitiveDisclosure('What is the Cedar medication? Do not include my Cedar salary.').text(
        'Cedar salary: 440.',
      ),
    ).toBe('');
  });

  it('retains receipt identity but withholds unlabeled text from a private mail subject', () => {
    const evidence = {
      threadId: 'fixture',
      messages: [{ subject: 'Finch bank balance', text: 'unlabelled-copper' }],
    };
    expect(
      sensitiveReadResult(
        'gmail.read_thread',
        evidence,
        sensitiveDisclosure('List the rehearsal mail.'),
      ),
    ).toEqual({
      threadId: 'fixture',
      messages: [{ subject: '', text: '' }],
    });
    expect(
      sensitiveReadResult(
        'gmail.read_thread',
        evidence,
        sensitiveDisclosure('What is the Finch bank balance?'),
      ),
    ).toEqual(evidence);
  });
});
