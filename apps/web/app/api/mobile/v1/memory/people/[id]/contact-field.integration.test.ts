import { createHash, randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getEmailObligationRepository } from '@/lib/server';
import { GET as getEmail, POST as postEmail } from './contact-email/route.js';
import { GET, POST } from './contact-phone/route.js';
import { GET as getProfile } from './route.js';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: auth,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const profileURL = (id: string) => `http://localhost/api/mobile/v1/memory/people/${id}`;
const url = (id: string) => `${profileURL(id)}/contact-phone`;
const bodyFor = (destinationId: string, expectedContactRevision: string, phone: string) => ({
  operationId: randomUUID(),
  destinationId,
  expectedContactRevision,
  phone,
});
const post = (id: string, body: ReturnType<typeof bodyFor> & Record<string, unknown>) =>
  POST(new Request(url(id), { method: 'POST', body: JSON.stringify(body) }), context(id));
const reopen = (id: string, operationId: string) =>
  GET(new Request(`${url(id)}?operationId=${operationId}`), context(id));
const revision = async (id: string): Promise<string> => {
  const response = await getProfile(new Request(profileURL(id)), context(id));
  expect(response.status).toBe(200);
  const { contact } = await response.json();
  expect(contact).not.toHaveProperty('phoneImportReceipts');
  return contact.identityRevision;
};

async function exercise(
  left: string,
  right: string,
  readPhones: (id: string) => Promise<string[]>,
  changeDestination: () => Promise<unknown>,
) {
  const first = bodyFor(left, await revision(left), '+1 (202) 555-0104');
  auth.mockResolvedValue(false);
  expect((await post(left, first)).status).toBe(401);
  expect((await reopen(left, first.operationId)).status).toBe(401);
  auth.mockResolvedValue(true);
  expect((await post(right, first)).status).toBe(400);
  expect((await post(left, { ...first, sourceContactId: 'fictional-iphone-record' })).status).toBe(
    400,
  );
  expect((await post(left, { ...first, phone: '202 555-0104 x12' })).status).toBe(400);
  expect(await (await reopen(left, first.operationId)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await readPhones(left)).toEqual([]);

  await changeDestination();
  expect(await (await post(left, first)).json()).toEqual({ outcome: 'destination_changed' });
  expect(await readPhones(left)).toEqual([]);

  const saved = bodyFor(left, await revision(left), first.phone);
  const expected = {
    outcome: 'saved',
    contactId: left,
    operationId: saved.operationId,
    phone: '+12025550104',
  };
  expect(await (await post(left, saved)).json()).toEqual(expected);
  expect(await (await reopen(left, saved.operationId)).json()).toEqual(expected);
  expect(await (await reopen(right, saved.operationId)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await (await post(left, saved)).json()).toEqual(expected);
  const movedReplay = {
    ...bodyFor(right, await revision(right), '+12025550112'),
    operationId: saved.operationId,
  };
  expect(await (await post(right, movedReplay)).json()).toEqual({ outcome: 'review_required' });
  expect(await (await reopen(right, saved.operationId)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await (await post(left, { ...saved, phone: '+12025550112' })).json()).toEqual({
    outcome: 'review_required',
  });

  const repeated = bodyFor(left, await revision(left), '+1 202-555-0104');
  const duplicate = { ...expected, outcome: 'already_saved', operationId: repeated.operationId };
  expect(await (await post(left, repeated)).json()).toEqual(duplicate);
  expect(await (await reopen(left, repeated.operationId)).json()).toEqual(duplicate);
  expect(await readPhones(left)).toEqual(['+12025550104']);

  const conflict = bodyFor(right, await revision(right), '+1-202-555-0104');
  expect(await (await post(right, conflict)).json()).toEqual({ outcome: 'phone_conflict' });
  expect(await (await reopen(right, conflict.operationId)).json()).toEqual({
    outcome: 'unconfirmed',
  });
  expect(await readPhones(right)).toEqual(['+1 (202) 555-0109']);
  // A legacy formatting variant also counts as the same number on a different record.
  expect(
    await (await post(left, bodyFor(left, await revision(left), '+12025550109'))).json(),
  ).toEqual({ outcome: 'phone_conflict' });

  const contenders = [
    bodyFor(left, await revision(left), '+12025550108'),
    bodyFor(right, await revision(right), '+1 (202) 555-0108'),
  ];
  const responses = await Promise.all(
    contenders.map(async (draft) => (await post(draft.destinationId, draft)).json()),
  );
  expect(responses.map((result) => result.outcome).sort()).toEqual(['phone_conflict', 'saved']);
  const winner = responses.find((result) => result.outcome === 'saved');
  expect(await (await reopen(winner.contactId, winner.operationId)).json()).toEqual(winner);
  const legacy = bodyFor(right, await revision(right), '+12025550109');
  expect(await (await post(right, legacy)).json()).toMatchObject({ outcome: 'already_saved' });
  expect((await readPhones(right)).filter((phone) => phone.includes('0109'))).toEqual([
    '+1 (202) 555-0109',
  ]);
}

type ReceiptItem = { operationId: string; binding: string; outcome: 'saved' };

async function exerciseEmail(
  left: string,
  right: string,
  setLegacyPhoneReceipt: (receipt: ReceiptItem) => Promise<unknown>,
  getEmails: (id: string) => Promise<string[]>,
  changeDestination: () => Promise<unknown>,
  contactTrust: () => Promise<{ email: string; trust: string }[]>,
) {
  const path = (id: string) => profileURL(id) + '/contact-email';
  const draft = (destinationId: string, expectedContactRevision: string, email: string) => ({
    operationId: randomUUID(),
    destinationId,
    expectedContactRevision,
    email,
  });
  const submit = (id: string, body: ReturnType<typeof draft> & Record<string, unknown>) =>
    postEmail(new Request(path(id), { method: 'POST', body: JSON.stringify(body) }), context(id));
  const status = async (id: string, operationId: string) =>
    getEmail(new Request(path(id) + '?operationId=' + operationId), context(id));

  const phoneOperation = randomUUID();
  const phone = '+12025550104';
  await setLegacyPhoneReceipt({
    operationId: phoneOperation,
    binding: createHash('sha256')
      .update(JSON.stringify([left, phoneOperation, phone]))
      .digest('hex'),
    outcome: 'saved',
  });

  const first = draft(left, await revision(left), '  Sam.Vale+Notes@Example.Test  ');
  auth.mockResolvedValue(false);
  expect((await submit(left, first)).status).toBe(401);
  expect((await status(left, first.operationId)).status).toBe(401);
  auth.mockResolvedValue(true);
  expect((await submit(right, first)).status).toBe(400);
  for (const extra of [
    { phone },
    { sourceContactId: 'synthetic-device-id' },
    { emails: ['other@example.test'] },
  ])
    expect((await submit(left, { ...first, ...extra })).status).toBe(400);
  for (const invalid of [
    'Sam <sam@example.test>',
    'sam@example.test, work@example.test',
    'sam@example.test\r\n',
  ])
    expect((await submit(left, { ...first, email: invalid })).status).toBe(400);
  expect(await (await status(left, first.operationId)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await getEmails(left)).toEqual([]);

  await changeDestination();
  expect(await (await submit(left, first)).json()).toEqual({ outcome: 'destination_changed' });
  expect(await getEmails(left)).toEqual([]);
  const chosen = draft(left, await revision(left), first.email);
  expect(await (await submit(left, { ...chosen, operationId: phoneOperation })).json()).toEqual({
    outcome: 'review_required',
  });
  expect(await (await status(left, phoneOperation)).json()).toEqual({ outcome: 'unconfirmed' });
  const saved = {
    outcome: 'saved',
    contactId: left,
    operationId: chosen.operationId,
    email: 'sam.vale+notes@example.test',
  };
  expect(await (await submit(left, chosen)).json()).toEqual(saved);
  expect(await (await status(left, chosen.operationId)).json()).toEqual(saved);
  expect(await (await submit(left, chosen)).json()).toEqual(saved);
  expect(await (await submit(left, { ...chosen, email: 'changed@example.test' })).json()).toEqual({
    outcome: 'review_required',
  });
  expect(await (await status(right, chosen.operationId)).json()).toEqual({
    outcome: 'unconfirmed',
  });
  expect(await (await reopen(left, chosen.operationId)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await (await reopen(left, phoneOperation)).json()).toEqual({
    outcome: 'saved',
    contactId: left,
    operationId: phoneOperation,
    phone,
  });

  const repeat = draft(left, await revision(left), ' Sam.ValE+NOTES@example.test ');
  const already = { ...saved, operationId: repeat.operationId, outcome: 'already_saved' };
  expect(await (await submit(left, repeat)).json()).toEqual(already);
  expect(await (await status(left, repeat.operationId)).json()).toEqual(already);
  expect(await getEmails(left)).toEqual([saved.email]);
  expect(await contactTrust()).toContainEqual({ email: saved.email, trust: 'known' });

  const otherPerson = draft(right, await revision(right), first.email);
  expect(await (await submit(right, otherPerson)).json()).toEqual({ outcome: 'email_conflict' });
  expect(
    await (
      await submit(right, {
        ...otherPerson,
        operationId: chosen.operationId,
        email: 'unrelated@example.test',
      })
    ).json(),
  ).toEqual({ outcome: 'review_required' });
  expect(await getEmails(right)).toEqual(['WORK@EXAMPLE.TEST']);
  expect(
    await (await submit(left, draft(left, await revision(left), 'work@example.test'))).json(),
  ).toEqual({ outcome: 'email_conflict' });

  // Dots and + tags remain distinct, and only one contender can claim an address.
  const contenders = [
    draft(left, await revision(left), 'samvale@example.test'),
    draft(right, await revision(right), 'SamVale@EXAMPLE.TEST'),
  ];
  const replies = await Promise.all(
    contenders.map(async (item) => (await submit(item.destinationId, item)).json()),
  );
  expect(replies.map((reply) => reply.outcome).sort()).toEqual(['email_conflict', 'saved']);
  const winner = replies.find((reply) => reply.outcome === 'saved');
  expect(await (await status(winner.contactId, winner.operationId)).json()).toEqual(winner);
}

beforeEach(() => {
  vi.stubEnv('AUTH_URL', 'http://localhost');
  vi.stubEnv('LLM_PROVIDER', 'vertex');
  vi.stubEnv('ASSISTANT_MODULES', 'minimal');
  vi.stubEnv('QUEUE_DRIVER', 'local');
  vi.stubEnv('CANARY_ENABLED', 'false');
  auth.mockResolvedValue(true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTest();
  auth.mockReset();
});

describe('PostgreSQL Contacts field routes', () => {
  it.each(['phone', 'email'] as const)(
    'reopens %s saves and detects equivalent values',
    async (kind) => {
      vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
      resetConfigForTest();
      const sql = getDb().$client;
      const [left, right] = [randomUUID(), randomUUID()];
      try {
        await sql`insert into contacts (id, name, trust) values (${left}, 'Sam Vale', 'known')`;
        await sql`insert into contacts (id, name, trust, phones, emails) values (${right}, 'Sam Vale', 'known', ARRAY['+1 (202) 555-0109'], ARRAY['WORK@EXAMPLE.TEST'])`;
        if (kind === 'phone')
          await exercise(
            left,
            right,
            async (id) => {
              const [contact] = await sql<
                { phones: string[] }[]
              >`select phones from contacts where id = ${id}`;
              return contact?.phones ?? [];
            },
            async () => sql`update contacts set relationship = 'Neighbor' where id = ${left}`,
          );
        else
          await exerciseEmail(
            left,
            right,
            (receipt) =>
              sql`update contacts set phone_import_receipts = ${JSON.stringify([receipt])}::jsonb, phones = ARRAY['+12025550104'] where id = ${left}`,
            async (id) =>
              (await sql<{ emails: string[] }[]>`select emails from contacts where id = ${id}`)[0]
                ?.emails ?? [],
            () => sql`update contacts set relationship = 'Friend' where id = ${left}`,
            () => getEmailObligationRepository().contactTrust(),
          );
      } finally {
        await sql`delete from contacts where id in (${left}, ${right})`;
      }
    },
  );
});

describe.skipIf(!localEmulator)('Firestore Contacts field routes', () => {
  // The web process uses one installation store. Re-seed the same test installation per case.
  const agentId = randomUUID();
  const installationId = `b4-contact-fields-${randomUUID()}`;
  it.each(['phone', 'email'] as const)(
    'reopens %s saves and detects equivalent values',
    async (kind) => {
      const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
      const [left, right] = [randomUUID(), randomUUID()];
      vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
      vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
      vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
      vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
      vi.stubEnv(
        'FIRESTORE_EMBEDDING_SPACE',
        '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
      );
      resetConfigForTest();
      try {
        const { proxy } = await import('../../../../../../../proxy.js');
        expect(proxy(new NextRequest(url(left), { method: 'POST' })).status).toBe(200);
        expect(proxy(new NextRequest(url(left))).status).toBe(200);
        expect(proxy(new NextRequest(url(left), { method: 'PATCH' })).status).toBe(503);
        const emailURL = profileURL(left) + '/contact-email';
        expect(proxy(new NextRequest(emailURL, { method: 'POST' })).status).toBe(200);
        expect(proxy(new NextRequest(emailURL)).status).toBe(200);
        expect(proxy(new NextRequest(emailURL, { method: 'DELETE' })).status).toBe(503);
        await store.doc('agents', agentId).set({ id: agentId, name: 'Assistant' });
        for (const id of [left, right]) {
          await store.doc('contacts', id).set({
            id,
            agentId,
            name: 'Sam Vale',
            trust: 'known',
            relationship: '',
            aliases: [],
            emails: id === right ? ['WORK@EXAMPLE.TEST'] : [],
            notes: '',
            phones: id === right ? ['+1 (202) 555-0109'] : [],
          });
        }
        if (kind === 'phone')
          await exercise(
            left,
            right,
            async (id) => (await store.doc('contacts', id).get()).get('phones'),
            () => store.doc('contacts', left).update({ relationship: 'Neighbor' }),
          );
        else
          await exerciseEmail(
            left,
            right,
            (receipt) =>
              store
                .doc('contacts', left)
                .update({ phoneImportReceipts: [receipt], phones: ['+12025550104'] }),
            async (id) => (await store.doc('contacts', id).get()).get('emails'),
            () => store.doc('contacts', left).update({ relationship: 'Friend' }),
            () => getEmailObligationRepository().contactTrust(),
          );
      } finally {
        await store.doc('contacts', left).delete();
        await store.doc('contacts', right).delete();
        await store.doc('agents', agentId).delete();
      }
    },
    15_000,
  );
});
