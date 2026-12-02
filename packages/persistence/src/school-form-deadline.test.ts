import { describe, expect, it } from 'vitest';
import { emailTextHash } from './email-provenance-text.js';
import {
  collectSchoolDeadlineEvidence,
  inactiveSchoolDeadlineIds,
  schoolDeadlinesDue,
} from './school-deadline-reminder.js';
import { extractSchoolFormDeadline } from './school-form-extraction.js';

const owner = 'synthetic-owner';
const zone = 'America/Los_Angeles';
const now = new Date('2026-12-09T00:00:00Z'); // Still December 8 in the owner's zone.
const readAt = new Date('2026-12-08T20:00:00Z');
const original = 'Please submit the art order form by 2026-12-10.';

function source(id = 'original', line = original, receivedAt = readAt) {
  const text = `The school art show is December 15.\n${line}`;
  const hash = emailTextHash(text);
  const message = {
    id,
    conversationId: 'school-email-thread',
    channelMessageId: `gmail:${id}`,
    text,
    role: 'user',
    origin: 'known_contact',
    hiddenAt: null,
  };
  const row = {
    id: `ingest-${id}`,
    agentId: owner,
    mailbox: 'owner@example.test',
    fromEmail: 'school@example.test',
    admittedSourceId: message.id,
    admittedSourceKind: 'message',
    channelMessageId: message.channelMessageId,
    conversationId: message.conversationId,
    sourceMessageId: null,
    providerMessageId: id,
    providerThreadId: 'main',
    providerReceivedAt: receivedAt,
    createdAt: receivedAt,
    obligationVersion: 1,
    obligationStatus: 'unknown',
    obligationDecision: null,
    obligationSnoozedUntil: null,
    ingestMode: 'direct',
    authenticated: true,
    messagePersisted: true,
    contentTrust: 'known',
    pipelineStage: 'message_persisted',
    scoreStatus: 'prepared',
    scoreOutcome: 'model_prepared',
    dates: [extractSchoolFormDeadline(text.split('\n'))],
    emailContentProvenance: {
      version: 1,
      mode: 'direct',
      authenticated: true,
      prefixLength: 0,
      bodyHash: hash,
      sourceHash: hash,
      messageHash: hash,
      sourceLength: text.length,
      storedLength: text.length,
      hasExternalOrUnknown: false,
      spans: [{ start: 0, end: text.length, author: 'sender' }],
      parts: [],
    },
  } satisfies Input['row'];
  return { row, message };
}
type Input = Parameters<typeof collectSchoolDeadlineEvidence>[0][number];
const evidence = (...items: Input[]) => collectSchoolDeadlineEvidence(items, owner);
const due = (...items: Input[]) => schoolDeadlinesDue(evidence(...items), zone, now);

describe('School briefing form evidence', () => {
  it('uses the owner calendar day and keeps the show and cutoff distinct', () => {
    const current = evidence(source());
    expect(schoolDeadlinesDue(current, 'UTC', now)).toEqual([]);
    expect(schoolDeadlinesDue(current, zone, new Date('2026-12-10T16:00:00Z'))).toEqual([]);
    expect(schoolDeadlinesDue(current, zone, now)).toMatchObject([
      {
        cutoff: { iso: '2026-12-10', dateEvidence: original, precision: 'date' },
      },
    ]);
  });

  it('rejects a same-timestamp conflict and only replaces a cutoff within its exact thread', () => {
    const old = source();
    const conflict = source('conflict', 'The art order form is due on 2026-12-11.');
    expect(due(old, conflict)).toEqual([]);
    conflict.row.providerReceivedAt = new Date(+readAt + 1000);
    expect(due(old, conflict)).toEqual([]);
    expect(due(conflict)).toEqual([]);
    conflict.row.providerThreadId = 'other-thread';
    expect(due(old, conflict)).toEqual([]);
    const correction = source('correction', original, new Date(+readAt + 1000));
    expect(
      due(source('old', 'The art order form is due on 2026-12-11.'), correction),
    ).toMatchObject([{ messageId: 'correction' }]);
    expect(
      extractSchoolFormDeadline([
        'School update',
        original,
        'The art order form is due on 2026-12-11.',
      ]),
    ).toBeNull();
  });

  it.each([
    [
      'copied text',
      (input: Input) => {
        const provenance = input.row.emailContentProvenance;
        if (provenance) {
          provenance.hasExternalOrUnknown = true;
          provenance.spans = [{ start: 0, end: provenance.storedLength, author: 'external' }];
        }
      },
    ],
    [
      'forwarded mail',
      (input: Input) => {
        input.row.ingestMode = 'forwarded';
      },
    ],
    [
      'untrusted lookalike',
      (input: Input) => {
        input.row.contentTrust = 'unknown';
      },
    ],
    [
      'cleared record',
      (input: Input) => {
        input.row.obligationDecision = 'resolve';
      },
    ],
    [
      'snoozed record',
      (input: Input) => {
        input.row.obligationSnoozedUntil = new Date(+now + 1000);
      },
    ],
    [
      'revoked canonical mail',
      (input: Input) => {
        input.message = undefined;
      },
    ],
    [
      'unbound provider identity',
      (input: Input) => {
        input.row.providerMessageId = 'decoy';
      },
    ],
    [
      'missing owner match',
      (input: Input) => {
        input.row.agentId = 'other-owner';
      },
    ],
  ] as const)('stays quiet for %s and rejects a formerly selected draft', (_, change) => {
    const initial = source();
    const items = due(initial);
    expect(items).toHaveLength(1);
    const modified: Input = source();
    change(modified);
    expect(due(modified)).toEqual([]);
    expect(
      inactiveSchoolDeadlineIds(
        {
          preference: {
            scheduleId: 'synthetic-schedule',
            revision: 'synthetic-revision',
            scheduleEnabled: true,
          },
          since: readAt,
          cutoffDate: '2026-12-10',
          ownerDay: '2026-12-08',
          ownerTimeZone: zone,
          items,
        },
        evidence(modified),
        zone,
        now,
      ),
    ).toEqual(['ingest-original']);
  });

  it('does not fall back to an older copy when the latest canonical message is withheld', () => {
    const latest = source('latest', original, new Date(+readAt + 1000));
    expect(due(source(), { row: latest.row, message: undefined })).toEqual([]);
    latest.row.contentTrust = 'unknown';
    expect(due(source(), latest)).toMatchObject([{ messageId: 'original' }]);
  });
});
