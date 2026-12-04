import { loadConfig } from '@assistant/config';
import { createPostgresEmailSyncRepository, type Db, emailIngest } from '@assistant/db';
import type { ExecutionPersistence } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';

export const SCHOOL_SENDER = 'office@school.example.test';
export const SCHOOL_SOURCE = 'synthetic-art-cutoff';
export const SCHOOL_LINK = `https://mail.google.com/mail/u/0/#all/${SCHOOL_SOURCE}`;

export async function admitSchoolCutoff({
  db,
  persistence,
  agentId,
  ownerEmail,
  now,
  cutoff,
  body,
}: {
  db: Db | null;
  persistence: ExecutionPersistence;
  agentId: string;
  ownerEmail: string;
  now: Date;
  cutoff: string;
  body: string;
}) {
  const emailSync = db ? createPostgresEmailSyncRepository(db, agentId) : persistence.emailSync;
  if (!emailSync) throw new Error('Missing synthetic school admission repository');
  const deps = {
    config: {
      ...loadConfig(),
      EMAIL_INGEST_MODE: 'direct',
      GMAIL_SYNC_ENABLED: 'true',
      ASSISTANT_MODULES: ['google'],
      SCHOOL_FORM_ISSUERS: [SCHOOL_SENDER],
    },
    persistence: { ...persistence, emailSync },
    googleClient: {
      configured: () => true,
      api: async (url: string) => {
        expect(new URL(url).pathname).toMatch(/\/messages\/synthetic-art-cutoff$/u);
        return {
          id: SCHOOL_SOURCE,
          threadId: 'synthetic-school-art-thread',
          internalDate: String(+now - 3_600_000),
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: SCHOOL_SENDER },
              { name: 'To', value: ownerEmail },
              { name: 'Subject', value: 'School arts newsletter' },
              { name: 'Message-ID', value: '<art-cutoff@school.example.test>' },
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dkim=pass header.d=school.example.test',
              },
            ],
            body: {
              data: Buffer.from(body).toString('base64url'),
            },
          },
        };
      },
    },
    durableEmailObservers: [
      {
        identity: { key: 'google.direct-email-routing', version: 1, workClass: 'idempotent_db' },
      },
    ],
    operationalReady: async () => true,
    notifyOwner: async () => {},
    router: {
      object: async (_role: string, input: { system?: string }) =>
        input.system?.startsWith('Classify whether this email is automated')
          ? { ok: true, object: { automated: false } }
          : {
              ok: true,
              object: {
                category: 'other',
                importance: 4,
                actionable: true,
                dates: [],
                reason: 'Synthetic newsletter',
              },
            },
    },
  } as unknown as EmailSyncDeps;
  expect(
    await processMessage(
      deps,
      agentId,
      ownerEmail,
      new Map([[SCHOOL_SENDER, 'known']]),
      SCHOOL_SOURCE,
    ),
  ).toBe('triaged');
  const admitted = await emailSync.ingestRecord(`gmail:${SCHOOL_SOURCE}`);
  expect(admitted?.dates).toMatchObject([{ iso: cutoff, precision: 'date' }]);
  if (!admitted?.admittedSourceId) throw new Error('Missing canonical school source');
  if (db)
    await db.update(emailIngest).set({ createdAt: now }).where(eq(emailIngest.id, admitted.id));
  return admitted.admittedSourceId;
}
