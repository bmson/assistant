import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { googleCalendarTokenRequest as googleTokenRequest } from '@assistant/core/google-calendar-oauth';
import { decryptStoredCredential, encryptStoredCredential } from '@assistant/core/mcp-secrets';
import {
  emptyHouseholdMailConsent,
  extractSchoolFormDeadline,
  type HouseholdMailConsent,
  type HouseholdMailConsentRepository,
  householdSchoolMailUse,
} from '@assistant/persistence';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';

const purpose = 'household-mail-count-v1';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const metadataScope = 'https://www.googleapis.com/auth/gmail.metadata';
const identityScopes = ['openid', 'email', 'https://www.googleapis.com/auth/userinfo.email'];
const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const labelId = z.string().regex(/^Label_[A-Za-z0-9_-]{1,128}$/);
const label = z.object({ id: labelId, name: z.string().min(1).max(250), type: z.literal('user') });
const boundSession = z.object({ generation: z.uuid(), expires: z.number() });
const flowSchema = z.object({
  intent: z.enum(['share', 'withdraw']),
  revision: z.uuid(),
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  expires: z.number(),
});
const reference = boundSession.extend({ revision: z.uuid() });
export const householdSchoolMessageId = z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/u);
const schoolAction = reference.extend({ messageId: householdSchoolMessageId });
const opaque = () => randomBytes(32).toString('base64url');
type Participant = NonNullable<HouseholdMailConsent['participant']>;
type Identity = { sub?: string; email?: string; email_verified?: boolean; nonce?: unknown };
type CountView =
  | { state: 'off' | 'unavailable' }
  | { state: 'active'; unread: number; reference: string };

/** Server-verified, temporary access for the participant's explicit action on one open message. */
export interface OpenHouseholdSchoolMessage {
  account: { subject: string; email: string };
  id: string;
  readLabelIds(): Promise<readonly string[]>;
  readSenderLines(): Promise<readonly string[]>;
}

export function createHouseholdMailConsentService({
  ownerId,
  ownerEmail,
  assistantEmail,
  installation,
  epoch,
  secret,
  repository,
  oauth,
  now = Date.now,
  fetcher = fetch,
  verifyIdentity,
}: {
  ownerId: string;
  ownerEmail: string;
  assistantEmail: string;
  installation: string;
  epoch: string;
  secret: string;
  repository: HouseholdMailConsentRepository;
  oauth: { clientId: string; clientSecret: string; callbackUrl: string };
  now?: () => number;
  fetcher?: typeof fetch;
  verifyIdentity?: (token: string, audience: string) => Promise<Identity | undefined>;
}) {
  const audience = email.parse(ownerEmail);
  const origin = new URL(oauth.callbackUrl).origin;
  const boundary = JSON.stringify([purpose, installation, ownerId, epoch]);
  const seal = (kind: string, value: unknown) =>
    encryptStoredCredential(JSON.stringify([boundary, kind, value]));
  const open = <T>(kind: string, token: string, shape: z.ZodType<T>) => {
    const [, , payload] = z
      .tuple([z.literal(boundary), z.literal(kind), z.unknown()])
      .parse(JSON.parse(decryptStoredCredential(token)));
    return shape.parse(payload);
  };
  const key = (id: string) =>
    createHmac('sha256', secret).update(boundary).update(id).digest('base64url');
  const read = async () => {
    const record = await repository.read(ownerId);
    if (record && record.epoch !== epoch) throw new Error('Mail sharing needs recovery.');
    return record;
  };
  const save = async (prior: HouseholdMailConsent | null, next: HouseholdMailConsent) => {
    if (
      !(await repository.replace(ownerId, prior?.revision ?? null, {
        ...next,
        revision: randomUUID(),
      }))
    )
      throw new Error('Mail permission changed.');
  };
  const current = async (expected: HouseholdMailConsent) => {
    if ((await read())?.revision !== expected.revision) throw new Error('Mail permission changed.');
  };
  const canUse = (participant: Participant | null | undefined) =>
    participant?.credential && participant.grant?.audience === audience ? participant.grant : null;
  const schoolGrant = (participant: Participant | null | undefined) =>
    participant?.credential && participant.schoolSharing?.audience === audience
      ? participant.schoolSharing
      : null;
  const readSession = async (cookie: string) => {
    const session = open('session', cookie, boundSession);
    const record = await read();
    if (
      !record?.participant ||
      session.generation !== record.participant.generation ||
      session.expires <= now()
    )
      throw new Error('Sign in again.');
    return { record, participant: record.participant, expires: session.expires };
  };
  const exchange = async (params: Record<string, string>) =>
    z
      .object({
        access_token: z.string().min(1),
        scope: z.string().optional(),
        id_token: z.string().optional(),
        refresh_token: z.string().min(1).optional(),
      })
      .parse(
        await googleTokenRequest(
          new URLSearchParams({
            client_id: oauth.clientId,
            client_secret: oauth.clientSecret,
            ...params,
          }),
          fetcher,
        ),
      );
  function validateScopes(scope: string | undefined, forMail: boolean) {
    const accepted = new Set([...identityScopes, ...(forMail ? [metadataScope] : [])]);
    const grants = new Set(scope?.split(/\s+/).filter(Boolean));
    if ([...grants].some((item) => !accepted.has(item)) || (forMail && !grants.has(metadataScope)))
      throw new Error('Mail scope did not match.');
  }
  async function get(path: string, token: string, record: HouseholdMailConsent): Promise<unknown> {
    await current(record);
    const response = await fetcher(`${gmail}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('Mail metadata is unavailable.');
    const value: unknown = await response.json();
    await current(record);
    return value;
  }
  async function verifyMailbox(token: string, record: HouseholdMailConsent, expected: string) {
    const profile = z
      .object({ emailAddress: email })
      .parse(await get('/profile?fields=emailAddress', token, record));
    if (profile.emailAddress !== expected) throw new Error('Mailbox identity changed.');
  }
  async function metadata(record: HouseholdMailConsent, participant: Participant) {
    await current(record);
    const refresh = open('credential', participant.credential ?? '', z.string().min(1));
    const token = await exchange({ grant_type: 'refresh_token', refresh_token: refresh });
    await current(record);
    if (token.scope !== undefined) validateScopes(token.scope, true);
    await verifyMailbox(token.access_token, record, participant.email);
    return (path: string) => get(path, token.access_token, record);
  }
  async function verifyLabel(record: HouseholdMailConsent, participant: Participant, id: string) {
    const exact = label.parse(
      await (await metadata(record, participant))(
        `/labels/${encodeURIComponent(id)}?fields=id,name,type`,
      ),
    );
    if (id !== exact.id) throw new Error('Label changed.');
  }
  function beginFlow(record: HouseholdMailConsent, intent: 'share' | 'withdraw') {
    const flow = {
      intent,
      revision: record.revision,
      state: opaque(),
      nonce: opaque(),
      verifier: opaque(),
      expires: now() + 5 * 60_000,
    };
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: oauth.clientId,
      redirect_uri: oauth.callbackUrl,
      response_type: 'code',
      scope: intent === 'share' ? `openid email ${metadataScope}` : 'openid email',
      ...(intent === 'share'
        ? {
            access_type: 'offline',
            prompt: 'consent select_account',
            login_hint: record.invitation?.email ?? '',
          }
        : { prompt: 'select_account' }),
      include_granted_scopes: 'false',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, attempt: seal('attempt', flow) };
  }
  function session(participant: Participant) {
    return seal('session', { generation: participant.generation, expires: now() + 24 * 3600_000 });
  }
  async function withdraw(record: HouseholdMailConsent, participant: Participant) {
    const updated = { ...participant, generation: randomUUID(), credential: null, grant: null };
    delete updated.schoolSharing;
    await save(record, { ...record, participant: updated });
    return session(updated);
  }

  function matchingSchoolGrant(
    participant: Participant,
    account: OpenHouseholdSchoolMessage['account'],
  ) {
    return account.subject === participant.subject &&
      email.safeParse(account.email).data === participant.email
      ? schoolGrant(participant)
      : null;
  }

  async function admitSchoolForm(
    record: HouseholdMailConsent,
    participant: Participant,
    message: OpenHouseholdSchoolMessage,
    expires: number,
  ) {
    const grant = matchingSchoolGrant(participant, message.account);
    if (!grant || !householdSchoolMessageId.safeParse(message.id).success) return false;

    const onSelectedLabel = async () => {
      await current(record);
      if (expires <= now()) return false;
      const labels = await message.readLabelIds();
      return (
        expires > now() &&
        labels.includes(grant.labelId) &&
        !labels.includes('SPAM') &&
        !labels.includes('TRASH')
      );
    };
    if (!(await onSelectedLabel())) return false;
    await current(record);
    if (expires <= now()) return false;
    const lines = await message.readSenderLines();
    const evidence = z.array(z.string().max(2000)).max(200).safeParse(lines);
    const deadline = evidence.success ? extractSchoolFormDeadline(evidence.data) : null;
    if (!deadline || !(await onSelectedLabel())) return false;

    const source = createHmac('sha256', secret)
      .update(JSON.stringify([boundary, participant.generation, grant.labelId, message.id]))
      .digest('hex');
    const prior = grant.forms.find((form) => form.source === source);
    if (prior) {
      await current(record);
      return (
        expires > now() && prior.formName === deadline.formName && prior.cutoffDate === deadline.iso
      );
    }
    if (expires <= now() || grant.forms.length >= 50) return false;
    await save(record, {
      ...record,
      participant: {
        ...participant,
        schoolSharing: {
          ...grant,
          forms: [
            ...grant.forms,
            { source, formName: deadline.formName, cutoffDate: deadline.iso },
          ],
        },
      },
    });
    return true;
  }

  return {
    origin,
    async invite(value: unknown) {
      const invited = email.parse(value);
      if ([audience, assistantEmail.toLowerCase()].includes(invited))
        throw new Error('Choose the other adult’s account.');
      const record = await read();
      await save(record, {
        ...(record ?? emptyHouseholdMailConsent(epoch)),
        invitation: { id: randomUUID(), email: invited, audience, expires: now() + 24 * 3600_000 },
      });
    },
    async ownerSettings() {
      const record = await read();
      const invitation = record?.invitation;
      const url = new URL(oauth.callbackUrl);
      if (invitation) url.searchParams.set('invite', key(invitation.id));
      const pending = invitation?.audience === audience && invitation.expires > now();
      return {
        state: canUse(record?.participant) ? ('enabled' as const) : ('off' as const),
        schoolEnabled: !!schoolGrant(record?.participant),
        invitation: pending ? url.href : null,
        invitedEmail: pending ? invitation.email : null,
      };
    },
    async begin(invitationKey: string) {
      const record = await read();
      const invitation = record?.invitation;
      if (
        !invitation ||
        invitation.audience !== audience ||
        invitation.expires <= now() ||
        !/^[A-Za-z0-9_-]{43}$/.test(invitationKey) ||
        !timingSafeEqual(Buffer.from(invitationKey), Buffer.from(key(invitation.id)))
      )
        throw new Error('Invitation is unavailable.');
      return beginFlow(record, 'share');
    },
    async beginWithdrawal() {
      const record = await read();
      if (!record?.participant) throw new Error('Sharing is off.');
      return beginFlow(record, 'withdraw');
    },
    async finish(attempt: string, query: URLSearchParams) {
      const flow = open('attempt', attempt, flowSchema);
      const code = query.get('code');
      const record = await read();
      if (
        !record ||
        record.revision !== flow.revision ||
        flow.expires <= now() ||
        !code ||
        query.has('error') ||
        query.get('state') !== flow.state
      )
        throw new Error('Sign-in did not complete.');
      const token = await exchange({
        grant_type: 'authorization_code',
        code,
        code_verifier: flow.verifier,
        redirect_uri: oauth.callbackUrl,
      });
      await current(record);
      validateScopes(token.scope, flow.intent === 'share');
      if (!token.id_token) throw new Error('Identity was not confirmed.');
      const identity = verifyIdentity
        ? await verifyIdentity(token.id_token, oauth.clientId)
        : (
            await new OAuth2Client().verifyIdToken({
              idToken: token.id_token,
              audience: oauth.clientId,
            })
          ).getPayload();
      const verified = email.parse(identity?.email);
      if (!identity?.sub || identity.email_verified !== true || identity.nonce !== flow.nonce)
        throw new Error('Identity was not confirmed.');
      if (flow.intent === 'withdraw') {
        const participant = record.participant;
        if (!participant || participant.subject !== identity.sub || participant.email !== verified)
          throw new Error('Sign in with the sharing account.');
        return withdraw(record, participant);
      }
      const invitation = record.invitation;
      if (
        !invitation ||
        invitation.expires <= now() ||
        invitation.email !== verified ||
        invitation.audience !== audience ||
        verified === audience ||
        verified === assistantEmail.toLowerCase() ||
        !token.refresh_token
      )
        throw new Error('Sign in with the invited mailbox.');
      await verifyMailbox(token.access_token, record, verified);
      const participant = {
        subject: identity.sub,
        email: verified,
        generation: randomUUID(),
        credential: seal('credential', token.refresh_token),
        grant: null,
      };
      await save(record, { ...record, invitation: null, participant });
      return session(participant);
    },
    async participantSettings(cookie: string, choose = false) {
      const { record, participant } = await readSession(cookie);
      const labels = choose
        ? (z
            .object({ labels: z.array(z.unknown()).max(10000).optional() })
            .parse(
              await (await metadata(record, participant))('/labels?fields=labels(id,name,type)'),
            ).labels ?? [])
        : [];
      return {
        revision: record.revision,
        account: participant.email,
        audience,
        sharing: !!canUse(participant),
        canChoose: !!participant.credential,
        selectedLabel: participant.grant?.labelId ?? null,
        schoolLabel: schoolGrant(participant)?.labelId ?? null,
        labels: labels
          .flatMap((item) => {
            const parsed = label.safeParse(item);
            return parsed.success ? [parsed.data] : [];
          })
          .slice(0, 200),
      };
    },
    async change(cookie: string, revision: unknown, action: 'approve' | 'off', selected?: unknown) {
      const { record, participant } = await readSession(cookie);
      if (revision !== record.revision) throw new Error('Mail permission changed.');
      if (action === 'off') return withdraw(record, participant);
      const id = labelId.parse(selected);
      await verifyLabel(record, participant, id);
      await save(record, {
        ...record,
        participant: {
          ...participant,
          grant: {
            labelId: id,
            audience,
            category: 'household-logistics',
            use: 'owner-settings',
            field: 'unread-count',
          },
        },
      });
      return cookie;
    },
    async approveSchoolSharing(cookie: string, revision: string, selected: unknown, use: unknown) {
      const { record, participant } = await readSession(cookie);
      if (revision !== record.revision) throw new Error('Mail permission changed.');
      const id = labelId.parse(selected);
      const approvedUse = householdSchoolMailUse.parse(use);
      await verifyLabel(record, participant, id);
      const grant = schoolGrant(participant);
      const forms = grant?.labelId === id && grant.use === approvedUse ? grant.forms : [];
      await save(record, {
        ...record,
        participant: {
          ...participant,
          schoolSharing: { labelId: id, audience, use: approvedUse, forms },
        },
      });
    },
    async revokeSchoolSharing(cookie: string, revision: string) {
      const { record, participant } = await readSession(cookie);
      if (revision !== record.revision) throw new Error('Mail permission changed.');
      const updated = { ...participant };
      delete updated.schoolSharing;
      await save(record, { ...record, participant: updated });
    },
    async admitSchoolForm(cookie: string, revision: string, message: OpenHouseholdSchoolMessage) {
      const { record, participant, expires } = await readSession(cookie);
      return revision === record.revision && admitSchoolForm(record, participant, message, expires);
    },
    async prepareSchoolMessage(account: OpenHouseholdSchoolMessage['account'], messageId: string) {
      const record = await read();
      const participant = record?.participant;
      if (!record || !participant || !matchingSchoolGrant(participant, account)) return null;
      const id = householdSchoolMessageId.parse(messageId);
      return seal('school-action', {
        generation: participant.generation,
        revision: record.revision,
        messageId: id,
        expires: now() + 5 * 60_000,
      });
    },
    async admitOpenedSchoolMessage(token: string, message: OpenHouseholdSchoolMessage) {
      const action = open('school-action', token, schoolAction);
      const record = await read();
      const participant = record?.participant;
      if (
        !record ||
        !participant ||
        action.expires <= now() ||
        action.revision !== record.revision ||
        action.generation !== participant.generation ||
        action.messageId !== message.id
      )
        return false;
      return admitSchoolForm(record, participant, message, action.expires);
    },
    async schoolForms() {
      const record = await read();
      const participant = record?.participant;
      const grant = schoolGrant(participant);
      if (!record || !participant || !grant) return { state: 'off' as const };
      return {
        state: 'active' as const,
        forms: grant.forms.map(({ formName, cutoffDate }) => ({
          formName,
          cutoffDate,
          source: 'participant-shared' as const,
        })),
        reference: seal('school-view', {
          revision: record.revision,
          generation: participant.generation,
          expires: now() + 30 * 60_000,
        }),
      };
    },
    async count(): Promise<CountView> {
      try {
        const record = await read();
        const participant = record?.participant;
        const grant = canUse(participant);
        if (!record || !participant || !grant) return { state: 'off' };
        const path = `/labels/${encodeURIComponent(grant.labelId)}?fields=id,type,messagesUnread`;
        const result = z
          .object({
            id: labelId,
            type: z.literal('user'),
            messagesUnread: z.number().int().nonnegative(),
          })
          .parse(await (await metadata(record, participant))(path));
        if (result.id !== grant.labelId) return { state: 'unavailable' };
        await current(record);
        return {
          state: 'active',
          unread: result.messagesUnread,
          reference: seal('reference', {
            revision: record.revision,
            generation: participant.generation,
            expires: now() + 30 * 60_000,
          }),
        };
      } catch {
        const record = await read().catch(() => undefined);
        return {
          state: record !== undefined && !canUse(record?.participant) ? 'off' : 'unavailable',
        };
      }
    },
    async permission(token: string, use: 'count' | 'school' = 'count') {
      const ref = open(use === 'school' ? 'school-view' : 'reference', token, reference);
      const record = await read();
      const grant =
        use === 'school' ? schoolGrant(record?.participant) : canUse(record?.participant);
      if (!record || !grant) return 'off';
      return ref.expires > now() &&
        record.revision === ref.revision &&
        record.participant?.generation === ref.generation
        ? 'active'
        : 'unavailable';
    },
  };
}
