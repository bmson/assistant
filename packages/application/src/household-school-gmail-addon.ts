import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { z } from 'zod';
import {
  type createHouseholdMailConsentService,
  householdSchoolMessageId,
} from './household-mail-consent.js';
import { readBoundedJson } from './http-body.js';

const token = z.string().regex(/^[A-Za-z0-9._~-]{1,4096}$/u);
const eventShape = z.object({
  commonEventObject: z.object({
    hostApp: z.literal('GMAIL'),
    parameters: z.object({ shareSchoolForm: z.string().min(1).max(4096).optional() }).optional(),
  }),
  authorizationEventObject: z.object({ userIdToken: token, userOAuthToken: token }),
  gmail: z.object({ messageId: householdSchoolMessageId, accessToken: token }),
});
const labelIds = z.array(z.string()).max(1000);
const mimePart = z.object({
  mimeType: z.string(),
  filename: z.string().optional(),
  body: z.object({ data: z.string().max(96_000) }).optional(),
});
const messagePayload = mimePart.extend({
  headers: z
    .array(z.object({ name: z.string() }))
    .max(200)
    .optional(),
  parts: z.array(mimePart).max(20).optional(),
});
const noStore = { 'Cache-Control': 'no-store' };

const identity = z.object({
  sub: z.string().min(1).max(255),
  email: z.email(),
  email_verified: z.literal(true),
});

function plainMessageLines(value: unknown): string[] {
  const payload = messagePayload.parse(value);
  if (payload.headers?.some(({ name }) => /^(?:in-reply-to|references|resent-from)$/iu.test(name)))
    return [];
  const parts = payload.mimeType === 'multipart/alternative' ? (payload.parts ?? []) : [payload];
  const textParts = parts.filter((part) => part.mimeType === 'text/plain' && !part.filename);
  const data = textParts.length === 1 && textParts[0]?.body?.data;
  if (!data || !/^[A-Za-z0-9_-]+={0,2}$/u.test(data)) return [];
  const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(data, 'base64url'));
  const lines = body.split(/\r\n|\n|\r/u).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^(?:>|-{2,}\s*(?:forwarded message|original message)|on .+ wrote:)/iu.test(line),
    )
  )
    return [];
  return lines;
}

export type HouseholdSchoolAddonConfig = { clientId: string; serviceAccount: string };
type MailService = ReturnType<typeof createHouseholdMailConsentService>;
const verifier = new OAuth2Client();
const verifyToken = async (idToken: string, audience: string) =>
  (await verifier.verifyIdToken({ idToken, audience })).getPayload();

export async function respondToHouseholdSchoolAddon(
  request: Request,
  service: MailService,
  endpoint: string,
  config: HouseholdSchoolAddonConfig,
  {
    verify = verifyToken,
    fetcher = fetch,
  }: {
    verify?: (idToken: string, audience: string) => Promise<Partial<TokenPayload> | undefined>;
    fetcher?: typeof fetch;
  } = {},
): Promise<Response> {
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: noStore });
  const notify = (text: string) => reply({ renderActions: { action: { notification: { text } } } });
  const claim = async (idToken: string, audience: string) => {
    try {
      return await verify(idToken, audience);
    } catch {
      return undefined;
    }
  };
  const bearer = token.safeParse(
    request.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/u)?.[1],
  );
  if (!bearer.success) return reply({}, 401);
  const caller = await claim(bearer.data, endpoint);
  if (caller?.email_verified !== true || caller.email !== config.serviceAccount)
    return reply({}, 401);
  try {
    const input = await readBoundedJson(request, 24 * 1024, 5_000);
    if (!input.ok) return reply({}, input.status);
    const event = eventShape.parse(input.value);
    const { userIdToken, userOAuthToken } = event.authorizationEventObject;
    const user = identity.safeParse(await claim(userIdToken, config.clientId));
    if (!user.success) return reply({}, 401);
    const account = { subject: user.data.sub, email: user.data.email };
    const { messageId, accessToken } = event.gmail;
    const ref = event.commonEventObject.parameters?.shareSchoolForm;
    if (!ref) {
      const action = await service.prepareSchoolMessage(account, messageId);
      const widgets = action
        ? [
            {
              textParagraph: {
                text: 'Share the form name and due date from this message in the household owner’s Settings.',
              },
            },
            {
              buttonList: {
                buttons: [
                  {
                    text: 'Share form deadline',
                    onClick: {
                      action: {
                        function: endpoint,
                        parameters: [{ key: 'shareSchoolForm', value: action }],
                      },
                    },
                  },
                ],
              },
            },
          ]
        : [
            {
              textParagraph: {
                text: 'Approve school sharing in Household Mail Settings to share a form deadline.',
              },
            },
          ];
      return reply({ action: { navigations: [{ pushCard: { sections: [{ widgets }] } }] } });
    }

    const authHeaders = { Authorization: `Bearer ${userOAuthToken}` };
    const get = async (url: string, headers: Record<string, string>, max: number) => {
      const response = await fetcher(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error('Provider request failed.');
      const result = await readBoundedJson(response, max, 5_000);
      if (!result.ok) throw new Error('Provider response could not be read.');
      return result.value;
    };
    let bearerVerified = false;
    async function assertBearerAccount() {
      if (bearerVerified) return;
      const profile = identity.parse(
        await get('https://openidconnect.googleapis.com/v1/userinfo', authHeaders, 8_192),
      );
      if (
        profile.sub !== account.subject ||
        profile.email.toLowerCase() !== account.email.toLowerCase()
      )
        throw new Error('Gmail bearer account did not match.');
      bearerVerified = true;
    }

    const readMessage = async (format: 'minimal' | 'full', fields: string, max: number) => {
      await assertBearerAccount();
      const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?${new URLSearchParams({ format, fields })}`;
      const message = z
        .object({
          id: householdSchoolMessageId,
          labelIds: labelIds.optional(),
          payload: z.unknown().optional(),
        })
        .parse(await get(url, { ...authHeaders, 'X-Goog-Gmail-Access-Token': accessToken }, max));
      if (message.id !== messageId) throw new Error('Current mail message did not match.');
      return message;
    };
    const saved = await service.admitOpenedSchoolMessage(ref, {
      account,
      id: messageId,
      readLabelIds: async () =>
        (await readMessage('minimal', 'id,labelIds', 16_384)).labelIds ?? [],
      readSenderLines: async () =>
        plainMessageLines(
          (
            await readMessage(
              'full',
              'id,payload(mimeType,filename,headers(name),body(data),parts(mimeType,filename,body(data)))',
              128 * 1024,
            )
          ).payload,
        ),
    });
    return notify(
      saved
        ? 'Form deadline shared.'
        : 'Form deadline was not shared. Check the selected label and permission.',
    );
  } catch {
    return reply({}, 409);
  }
}
