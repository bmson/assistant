import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { emptyHouseholdMailConsent, type HouseholdMailConsent } from '@assistant/persistence';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createHouseholdMailConsentService } from './household-mail-consent.js';
import { respondToHouseholdSchoolAddon } from './household-school-gmail-addon.js';

const endpoint = 'https://assistant.example.test/api/household-mail-sharing';
const config = {
  clientId: 'school-fixture.apps.googleusercontent.com',
  serviceAccount: 'school-fixture@synthetic.iam.gserviceaccount.com',
};
const participant = {
  sub: 'fixture-participant',
  email: 'adult-b@example.test',
  email_verified: true,
};
const system = { sub: 'fixture-service', email: config.serviceAccount, email_verified: true };
const owner = 'adult-a@example.test';
const messageId = 'msg-f:fixture-school-form';
const labelId = 'Label_fixture_school';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function token(audience: string, identity: Partial<typeof system>, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture-key' })).toString(
    'base64url',
  );
  const claims = Buffer.from(
    JSON.stringify({
      iss: 'https://accounts.google.com',
      aud: audience,
      iat: now - 1,
      exp: now + 600,
      ...identity,
      ...extra,
    }),
  ).toString('base64url');
  const signed = [header, claims].join('.');
  return [signed, sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')].join(
    '.',
  );
}

beforeEach(() => {
  vi.stubEnv('MCP_ENC_KEY', 'b'.repeat(64));
  resetConfigForTest();
  // Keep audience, signature, claims, and expiry verification in the library.
  type CertificateResponse = Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>;
  vi.spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync').mockResolvedValue({
    certs: { 'fixture-key': publicKey.export({ format: 'pem', type: 'spki' }).toString() },
    format: 'PEM' as CertificateResponse['format'],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetConfigForTest();
});

function install() {
  const epoch = randomUUID();
  let record: HouseholdMailConsent = {
    ...emptyHouseholdMailConsent(epoch),
    participant: {
      subject: participant.sub,
      email: participant.email,
      generation: randomUUID(),
      credential: 'unused-fixture-credential',
      grant: null,
      schoolSharing: { labelId, audience: owner, use: 'school-deadline-review', forms: [] },
    },
  };
  const read = vi.fn(async () => record);
  const replace = vi.fn(
    async (_owner: string, revision: string | null, next: HouseholdMailConsent) => {
      if (revision !== record.revision) return false;
      record = next;
      return true;
    },
  );
  const service = createHouseholdMailConsentService({
    epoch,
    ownerEmail: owner,
    ownerId: randomUUID(),
    assistantEmail: 'assistant@example.test',
    installation: 'household-school-addon-fixture',
    secret: 'fixture-only',
    repository: { read, replace },
    oauth: { clientId: 'metadata-client-fixture', clientSecret: 'fixture', callbackUrl: endpoint },
  });
  const fetcher = vi.fn<typeof fetch>();
  const send = (
    caller: string = token(endpoint, system),
    user: string = token(config.clientId, participant),
    reference?: string,
  ) =>
    respondToHouseholdSchoolAddon(
      new Request(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${caller}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commonEventObject: {
            hostApp: 'GMAIL',
            ...(reference && { parameters: { shareSchoolForm: reference } }),
          },
          authorizationEventObject: { userIdToken: user, userOAuthToken: 'fictional-bearer' },
          gmail: { messageId, accessToken: 'fictional-message-token' },
        }),
      }),
      service,
      endpoint,
      config,
      { fetcher },
    );
  return { service, send, read, replace, fetcher };
}

const invalidCases = [
  {
    reason: 'wrong deployment audience',
    caller: () => token('https://other.example.test', system),
  },
  {
    reason: 'wrong deployment service account',
    caller: () => token(endpoint, { ...system, email: 'other@example.test' }),
  },
  {
    reason: 'invalid deployment signature',
    caller: () => {
      const original = token(endpoint, system);
      const start = original.lastIndexOf('.') + 1;
      const replacement = original[start] === 'A' ? 'B' : 'A';
      return original.slice(0, start) + replacement + original.slice(start + 1);
    },
  },
  {
    reason: 'wrong user audience',
    user: () => token(endpoint, participant),
  },
  {
    reason: 'expired user token',
    user: () => token(config.clientId, participant, { iat: 1, exp: 2 }),
  },
  {
    reason: 'unverified user identity',
    user: () => token(config.clientId, { ...participant, email_verified: false }),
  },
];

it.each(invalidCases)(
  'rejects $reason before reading consent or mail',
  async ({ caller, user }) => {
    const fixture = install();
    const denied = await fixture.send(caller?.(), user?.());
    expect(denied.status).toBe(401);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(await denied.json()).toEqual({});
    expect(fixture.read).not.toHaveBeenCalled();
    expect(fixture.replace).not.toHaveBeenCalled();
    expect(fixture.fetcher).not.toHaveBeenCalled();
  },
);

it('uses signed deployment and participant tokens before issuing and accepting a single-message action', async () => {
  const { service, send, fetcher, replace } = install();
  const card = await send();
  expect(card.status).toBe(200);
  const shareButton = z.object({
    text: z.literal('Share form deadline'),
    onClick: z.object({
      action: z.object({
        function: z.literal(endpoint),
        parameters: z.tuple([
          z.object({ key: z.literal('shareSchoolForm'), value: z.string().min(1) }),
        ]),
      }),
    }),
  });
  const body = z
    .object({
      action: z.object({
        navigations: z.tuple([
          z.object({
            pushCard: z.object({
              sections: z.tuple([
                z.object({
                  widgets: z.tuple([
                    z.unknown(),
                    z.object({ buttonList: z.object({ buttons: z.tuple([shareButton]) }) }),
                  ]),
                }),
              ]),
            }),
          }),
        ]),
      }),
    })
    .parse(await card.json());
  const widgets = body.action.navigations[0].pushCard.sections[0].widgets;
  const [{ onClick }] = widgets[1].buttonList.buttons;
  expect(fetcher).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();

  fetcher
    .mockResolvedValueOnce(Response.json(participant))
    .mockResolvedValueOnce(Response.json({ id: messageId, labelIds: [labelId] }))
    .mockResolvedValueOnce(
      Response.json({
        id: messageId,
        payload: {
          mimeType: 'text/plain',
          body: {
            data: Buffer.from(
              'The school music show is next week.\nSubmit the music permission form by 2030-02-20.',
            ).toString('base64url'),
          },
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ id: messageId, labelIds: [labelId] }));
  const result = await send(undefined, undefined, onClick.action.parameters[0].value);
  expect(await result.json()).toEqual({
    renderActions: { action: { notification: { text: 'Form deadline shared.' } } },
  });
  expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    '/v1/userinfo',
    ...Array(3).fill(`/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}`),
  ]);
  expect(replace).toHaveBeenCalledTimes(1);
  expect(await service.schoolForms()).toMatchObject({
    state: 'active',
    forms: [
      { formName: 'music permission form', cutoffDate: '2030-02-20', source: 'participant-shared' },
    ],
  });
});
