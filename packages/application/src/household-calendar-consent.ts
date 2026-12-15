import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  type GoogleCalendarOAuthConfig,
  googleCalendarTokenRequest,
  validGoogleCalendarScopes,
} from '@assistant/core/google-calendar-oauth';
import { decryptStoredCredential, encryptStoredCredential } from '@assistant/core/mcp-secrets';
import {
  confirmedCareFence,
  confirmedCareIsCurrent,
  confirmedCareSelection,
  confirmedCareWindow,
  GOOGLE_CALENDAR_READ_SCOPE,
  GOOGLE_CALENDAR_WRITE_SCOPE,
  type GoogleCalendarConnectionRepository,
  type HouseholdCalendarConsent,
  type HouseholdCalendarConsentRepository,
  type HouseholdCalendarUse,
  householdCalendarUse,
  householdCalendarVisibility,
  nextCivilDay,
  ownerLocalDay,
  resolveBookingLocalDateTime,
} from '@assistant/persistence';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';

const opaque = () => randomBytes(32).toString('base64url');
const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const sessionSchema = z.object({
  generation: z.uuid(),
  expires: z.number(),
});
const pendingSchema = z.object({
  intent: z.enum(['connect', 'withdraw']),
  revision: z.uuid(),
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  expires: z.number(),
});
const calendarEntry = z.object({
  id: z.string().min(1).max(512),
  summary: z.string().max(250).optional(),
  accessRole: z.string(),
  primary: z.boolean().optional(),
  dataOwner: z.string().optional(),
  deleted: z.boolean().optional(),
});
const listSchema = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(calendarEntry).default([]),
});
const ownershipFields = 'id,accessRole,primary,dataOwner,deleted';
const calendarApi = 'https://www.googleapis.com/calendar/v3';
const localBoundary = 'household-calendar-consent-v2';

type Identity = { sub?: string; email?: string; email_verified?: boolean; nonce?: unknown };
type Participant = NonNullable<HouseholdCalendarConsent['participant']>;
type Grant = NonNullable<NonNullable<Participant['consumerGrants']>['agenda']>;
const calendarWindow = z
  .object({
    timeMin: z.iso.datetime({ offset: true }),
    timeMax: z.iso.datetime({ offset: true }),
  })
  .refine(({ timeMin, timeMax }) => {
    const duration = Date.parse(timeMax) - Date.parse(timeMin);
    return duration > 0 && duration <= 48 * 3600_000;
  });
type CalendarWindow = z.infer<typeof calendarWindow>;
const consumerUse = householdCalendarUse.exclude(['settings', 'coverage']);
const readReference = z.object({
  use: consumerUse,
  revision: z.uuid(),
  generation: z.uuid(),
  window: calendarWindow,
  expires: z.number(),
});
const workSelection = z.object({ connectionId: z.uuid(), revision: z.uuid() });
const workReference = z.discriminatedUnion('use', [
  readReference.extend({ use: z.literal('briefing'), work: workSelection }),
  readReference.extend({ use: z.literal('coverage'), work: workSelection, timeZone: z.string() }),
]);
type WorkSelection = z.infer<typeof workSelection>;
type ComparisonAuthority = { work: WorkSelection; expires: number };
type BusyInterval = { start: string; end: string };

export class HouseholdCalendarConsentError extends Error {}

export function createHouseholdCalendarConsentService(deps: {
  ownerId: string;
  authority: string;
  ownerEmail: string;
  assistantEmail: string;
  ownerCalendarIdentity?: () => Promise<{ subject: string; email: string } | null>;
  ownerCalendar?: Pick<GoogleCalendarConnectionRepository, 'get' | 'getHousehold'>;
  readOwnerWorkBusy?: (
    expected: WorkSelection,
    window: CalendarWindow,
    assertSharing: () => Promise<void>,
  ) => Promise<BusyInterval[]>;
  repository: HouseholdCalendarConsentRepository;
  oauth: GoogleCalendarOAuthConfig;
  sealKey: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  verifyIdentity?: (idToken: string, audience: string) => Promise<Identity | undefined>;
}) {
  const now = deps.now ?? (() => new Date());
  const fetcher = deps.fetcher ?? fetch;
  const origin = new URL(deps.oauth.callbackUrl).origin;
  const settingsUrl = new URL('/api/household-calendar-sharing', origin);
  const { ownerId, authority, repository, oauth } = deps;
  const audienceEmail = deps.ownerEmail.toLowerCase();
  const read = () => repository.read(ownerId);
  const seal = (kind: string, value: unknown) =>
    encryptStoredCredential(JSON.stringify([localBoundary, authority, ownerId, kind, value]));
  const unseal = <T>(kind: string, value: string, schema: z.ZodType<T>): T => {
    const opened = z
      .tuple([
        z.literal(localBoundary),
        z.literal(authority),
        z.literal(ownerId),
        z.literal(kind),
        z.unknown(),
      ])
      .parse(JSON.parse(decryptStoredCredential(value)));
    return schema.parse(opened[4]);
  };
  const inviteKey = (id: string) =>
    createHmac('sha256', deps.sealKey)
      .update(JSON.stringify([localBoundary, authority, ownerId, id]))
      .digest('base64url');
  const replace = async (
    current: HouseholdCalendarConsent | null,
    next: Omit<HouseholdCalendarConsent, 'revision'>,
  ) => {
    if (
      !(await repository.replace(ownerId, current?.revision ?? null, {
        ...next,
        revision: randomUUID(),
      }))
    )
      throw new HouseholdCalendarConsentError('Sharing changed. Open Settings again.');
  };
  const publicGrant = (grant: Grant | null | undefined) =>
    grant && grant.audienceEmail === audienceEmail
      ? { label: grant.label, visibility: grant.visibility }
      : null;
  function grantFor(participant: Participant | null | undefined, use: HouseholdCalendarUse) {
    const grant = use === 'settings' ? participant?.grant : participant?.consumerGrants?.[use];
    return grant?.audienceEmail === audienceEmail ? grant : null;
  }

  function confirmedCareReadback(participant: Participant | null | undefined) {
    const source = participant?.confirmedCare;
    return source?.audienceEmail === audienceEmail
      ? { ...source.selection, active: Date.parse(source.selection.window.timeMax) > +now() }
      : null;
  }

  const ensureCurrent = async (expected: HouseholdCalendarConsent, expires?: number) => {
    if ((await read())?.revision !== expected.revision)
      throw new HouseholdCalendarConsentError('Sharing changed. Open Settings again.');
    if (expires !== undefined && expires <= +now())
      throw new HouseholdCalendarConsentError('Sharing link expired.');
  };
  const participantState = async (cookie: string) => {
    const session = unseal('session', cookie, sessionSchema);
    const state = await read();
    if (session.expires <= +now() || state?.participant?.generation !== session.generation)
      throw new HouseholdCalendarConsentError('Sign in with your invitation again.');
    return { state, participant: state.participant };
  };
  const tokenRequest = (params: Record<string, string>) =>
    googleCalendarTokenRequest(
      new URLSearchParams({
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
        ...params,
      }),
      fetcher,
    );

  const assertDistinctAccount = async (subject: string, account: string) => {
    const owner = await deps.ownerCalendarIdentity?.();
    if (
      owner?.subject === subject ||
      [owner?.email, deps.ownerEmail, deps.assistantEmail].some(
        (value) => value?.toLowerCase() === account,
      )
    )
      throw new HouseholdCalendarConsentError(
        'Choose an account separate from the owner and assistant.',
      );
  };
  const ownsCalendar = (entry: z.infer<typeof calendarEntry>, participant: Participant) =>
    !entry.deleted &&
    entry.accessRole === 'owner' &&
    (entry.dataOwner
      ? entry.dataOwner.toLowerCase() === participant.email
      : entry.primary === true);

  // Every network hop, including refresh and pagination, uses the same revision.
  async function provider(
    state: HouseholdCalendarConsent,
    participant: Participant,
    comparison?: ComparisonAuthority,
  ) {
    const authorize = async () => {
      await assertDistinctAccount(participant.subject, participant.email);
      if (comparison && !(await workCurrent(comparison.work)))
        throw new HouseholdCalendarConsentError('Work sharing changed.');
      await ensureCurrent(state, comparison?.expires);
    };
    await authorize();
    const refreshToken = unseal('refresh', participant.sealedRefreshToken, z.string());
    const token = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    await authorize();
    return async (url: string, body?: unknown) => {
      await authorize();
      const response = await fetcher(`${calendarApi}${url}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new HouseholdCalendarConsentError('Calendar is unavailable.');
      const value: unknown = await response.json();
      await authorize();
      return value;
    };
  }

  async function ownedRoster(call: Awaited<ReturnType<typeof provider>>, participant: Participant) {
    const calendars: Array<{ id: string; label: string }> = [];
    const params = new URLSearchParams({
      maxResults: '250',
      minAccessRole: 'owner',
      fields: `nextPageToken,items(summary,${ownershipFields})`,
    });
    for (let page = 0; page < 5; page++) {
      const list = listSchema.parse(await call(`/users/me/calendarList?${params}`));
      for (const item of list.items) {
        // A duplicated/shared entry with provider access alone establishes no ownership.
        if (ownsCalendar(item, participant)) {
          calendars.push({ id: item.id, label: item.summary || 'Calendar' });
        }
      }
      if (!list.nextPageToken) return calendars;
      params.set('pageToken', list.nextPageToken);
    }
    throw new HouseholdCalendarConsentError('Calendar list is incomplete. Try again.');
  }

  async function readGrant(
    state: HouseholdCalendarConsent,
    participant: Participant,
    grant: Grant,
    window: CalendarWindow,
    comparison?: ComparisonAuthority,
  ) {
    const call = await provider(state, participant, comparison);
    const id = encodeURIComponent(grant.calendarId);
    const assertOwned = async () => {
      const ownership = calendarEntry.parse(
        await call(
          `/users/me/calendarList/${id}?${new URLSearchParams({ fields: ownershipFields })}`,
        ),
      );
      if (ownership.id !== grant.calendarId || !ownsCalendar(ownership, participant))
        throw new HouseholdCalendarConsentError('The shared calendar is unavailable.');
    };
    await assertOwned();
    const rows =
      grant.visibility === 'busy'
        ? await busyRows(call, grant.calendarId, window)
        : await titleRows(call, id, window);
    if (comparison) await assertOwned();
    await ensureCurrent(state, comparison?.expires);
    return { visibility: grant.visibility, rows };
  }

  async function currentWorkSelection(): Promise<WorkSelection | null> {
    const repository = deps.ownerCalendar;
    const state = repository?.getHousehold
      ? await repository.getHousehold(ownerId)
      : await repository?.get(ownerId);
    if (
      state?.ownerId !== ownerId ||
      state.connection?.status !== 'connected' ||
      !state.household?.choices.some(({ purpose }) => purpose === 'work_free_busy')
    )
      return null;
    return { connectionId: state.connection.id, revision: state.household.revision };
  }
  async function workCurrent(expected: WorkSelection) {
    const current = await currentWorkSelection();
    return (
      current?.connectionId === expected.connectionId && current.revision === expected.revision
    );
  }
  async function resolveConsumer(use: unknown, sealedReference: string) {
    // A comparison reference must never be interpreted by an older reader as a title-sharing reference.
    if (sealedReference.startsWith('work.')) return null;
    const ref = sealedReference.startsWith('coverage.')
      ? unseal('coverage-review', sealedReference.slice('coverage.'.length), workReference)
      : unseal('consumer', sealedReference, readReference);
    const work = 'work' in ref ? workSelection.parse(ref.work) : undefined;
    const state = await read();
    const participant = state?.participant;
    const grant = grantFor(participant, work ? 'coverage' : ref.use);
    if (
      ref.use !== use ||
      ref.expires <= +now() ||
      state?.revision !== ref.revision ||
      !participant ||
      participant.generation !== ref.generation ||
      !grant ||
      (work && !(await workCurrent(work)))
    )
      return null;
    await assertDistinctAccount(participant.subject, participant.email);
    await ensureCurrent(state);
    if (ref.expires <= +now()) return null;
    return {
      state,
      participant,
      grant,
      window: ref.window,
      work,
      expires: ref.expires,
      timeZone: ref.use === 'coverage' ? ref.timeZone : undefined,
    };
  }

  const issueSession = (participant: Participant) =>
    seal('session', {
      generation: participant.generation,
      expires: +now() + 30 * 86400_000,
    });
  function beginSignIn(state: HouseholdCalendarConsent, intent: 'connect' | 'withdraw') {
    const flow = {
      intent,
      revision: state.revision,
      state: `g4.${opaque()}`,
      nonce: opaque(),
      verifier: opaque(),
      expires: +now() + 5 * 60_000,
    };
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: oauth.clientId,
      redirect_uri: oauth.callbackUrl,
      response_type: 'code',
      ...(intent === 'connect'
        ? {
            scope: `openid email ${GOOGLE_CALENDAR_READ_SCOPE}`,
            access_type: 'offline',
            prompt: 'consent select_account',
            login_hint: state.invitation?.email ?? '',
          }
        : {
            scope: 'openid email',
            prompt: 'select_account',
          }),
      include_granted_scopes: 'false',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, attempt: seal('attempt', flow) };
  }

  return {
    origin,
    async invite(input: unknown) {
      const invited = email.parse(input);
      await assertDistinctAccount('', invited);
      const state = await read();
      await replace(state, {
        invitation: { id: randomUUID(), email: invited },
        participant: state?.participant ?? null,
      });
    },
    async confirmedCareSource() {
      const state = await read();
      const participant = state?.participant;
      const source = participant?.confirmedCare;
      if (
        !state?.recoveryEpoch ||
        !participant ||
        !source ||
        source.audienceEmail !== audienceEmail ||
        Date.parse(source.selection.window.timeMax) <= +now()
      )
        return null;
      await assertDistinctAccount(participant.subject, participant.email);
      await ensureCurrent(state);
      if (Date.parse(source.selection.window.timeMax) <= +now()) return null;
      const fence = {
        ownerId,
        revision: state.revision,
        recoveryEpoch: state.recoveryEpoch,
        sourceId: source.sourceId,
        expiresAt: source.selection.window.timeMax,
      };
      return { fence, reference: seal('confirmed-care', fence) };
    },
    async readConfirmedCare(reference: string, input: unknown) {
      const window = confirmedCareWindow.safeParse(input);
      if (!window.success) return null;
      const fence = unseal('confirmed-care', reference, confirmedCareFence);
      const state = await read();
      if (!confirmedCareIsCurrent(state, ownerId, fence, now()) || !state?.participant) return null;
      const participant = state.participant;
      const source = participant.confirmedCare;
      if (!source || source.audienceEmail !== audienceEmail) return null;
      const min = Date.parse(window.data.timeMin);
      const max = Date.parse(window.data.timeMax);
      if (min < Date.parse(source.selection.window.timeMin) || max > Date.parse(fence.expiresAt))
        return null;
      await assertDistinctAccount(participant.subject, participant.email);
      await ensureCurrent(state);
      if (Date.parse(fence.expiresAt) <= +now()) return null;
      const intervals = source.selection.intervals.flatMap(({ start, end }) => {
        const a = Math.max(min, Date.parse(start));
        const b = Math.min(max, Date.parse(end));
        return a < b ? [{ start: new Date(a).toISOString(), end: new Date(b).toISOString() }] : [];
      });
      return { fence, intervals };
    },
    async saveConfirmedCare(session: string, expected: string, input: unknown | null) {
      const { state, participant } = await participantState(session);
      if (state.revision !== expected)
        throw new HouseholdCalendarConsentError('Sharing changed. Open Settings again.');
      const updated = { ...participant };
      if (input === null) delete updated.confirmedCare;
      else {
        await assertDistinctAccount(participant.subject, participant.email);
        const selection = confirmedCareSelection.parse(input);
        if (
          !state.recoveryEpoch ||
          Date.parse(selection.window.timeMax) <= +now() ||
          Date.parse(selection.window.timeMin) > +now() + 8 * 86400_000
        )
          throw new HouseholdCalendarConsentError('Choose a current or upcoming care window.');
        updated.confirmedCare = { audienceEmail, sourceId: randomUUID(), selection };
      }
      await replace(state, { invitation: state.invitation, participant: updated });
    },
    async ownerSettings() {
      const state = await read();
      const link = new URL(settingsUrl);
      if (state?.invitation) link.searchParams.set('invite', inviteKey(state.invitation.id));
      return {
        invitation: state?.invitation ? link.href : null,
        invitedEmail: state?.invitation?.email ?? null,
        account: state?.participant?.email ?? null,
        grant: publicGrant(state?.participant?.grant),
        agenda: publicGrant(grantFor(state?.participant, 'agenda')),
        briefing: publicGrant(grantFor(state?.participant, 'briefing')),
        coverage: publicGrant(grantFor(state?.participant, 'coverage')),
        confirmedCare: confirmedCareReadback(state?.participant),
      };
    },
    async begin(invite: string) {
      const state = await read();
      if (!state?.invitation || invite !== inviteKey(state.invitation.id))
        throw new HouseholdCalendarConsentError('This invitation is unavailable.');
      return beginSignIn(state, 'connect');
    },
    async beginWithdrawal() {
      const state = await read();
      if (!state?.participant) throw new HouseholdCalendarConsentError('Sharing is unavailable.');
      return beginSignIn(state, 'withdraw');
    },
    async finish(attempt: string, callback: URLSearchParams) {
      const flow = unseal('attempt', attempt, pendingSchema);
      const code = callback.get('code');
      if (
        flow.expires <= +now() ||
        flow.state !== callback.get('state') ||
        !code ||
        callback.has('error')
      )
        throw new HouseholdCalendarConsentError('Sign-in did not complete.');
      const state = await read();
      if (!state || state.revision !== flow.revision)
        throw new HouseholdCalendarConsentError('This invitation has changed.');
      const result = await tokenRequest({
        grant_type: 'authorization_code',
        redirect_uri: oauth.callbackUrl,
        code,
        code_verifier: flow.verifier,
      });
      const scopes = typeof result.scope === 'string' ? result.scope.split(/\s+/) : [];
      if (typeof result.id_token !== 'string')
        throw new HouseholdCalendarConsentError('Account identity was missing.');
      await ensureCurrent(state);
      const identity = deps.verifyIdentity
        ? await deps.verifyIdentity(result.id_token, oauth.clientId)
        : (
            await new OAuth2Client().verifyIdToken({
              idToken: result.id_token,
              audience: oauth.clientId,
            })
          ).getPayload();
      if (!identity?.sub || identity.email_verified !== true || identity.nonce !== flow.nonce)
        throw new HouseholdCalendarConsentError('Account identity was not confirmed.');
      if (flow.intent === 'withdraw') {
        if (state.participant?.subject !== identity.sub)
          throw new HouseholdCalendarConsentError('Sign in with the account currently sharing.');
        const participant = {
          ...state.participant,
          grant: null,
          consumerGrants: { agenda: null, briefing: null },
        };
        delete participant.confirmedCare;
        await replace(state, { invitation: state.invitation, participant });
        return issueSession(participant);
      }
      if (!state.invitation || identity.email?.toLowerCase() !== state.invitation.email)
        throw new HouseholdCalendarConsentError('Sign in with the invited Google account.');
      if (!validGoogleCalendarScopes(scopes) || scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE))
        throw new HouseholdCalendarConsentError('Read-only sign-in was not confirmed.');
      await assertDistinctAccount(identity.sub, state.invitation.email);
      const previous =
        state.participant?.subject === identity.sub &&
        state.participant.email === state.invitation.email
          ? state.participant
          : null;
      const sealedRefreshToken =
        typeof result.refresh_token === 'string' && result.refresh_token
          ? seal('refresh', result.refresh_token)
          : previous?.sealedRefreshToken;
      if (!sealedRefreshToken)
        throw new HouseholdCalendarConsentError('Calendar access was not confirmed.');
      const participant = {
        subject: identity.sub,
        generation: previous?.generation ?? randomUUID(),
        email: state.invitation.email,
        sealedRefreshToken,
        grant: previous?.grant ?? null,
        ...(previous?.consumerGrants ? { consumerGrants: previous.consumerGrants } : {}),
        ...(previous?.confirmedCare ? { confirmedCare: previous.confirmedCare } : {}),
      };
      await replace(state, { invitation: state.invitation, participant });
      return issueSession(participant);
    },
    async participantSettings(session: string, loadCalendars = false) {
      const { state, participant } = await participantState(session);
      const calendars = loadCalendars
        ? await ownedRoster(await provider(state, participant), participant)
        : [];
      return {
        revision: state.revision,
        account: participant.email,
        audienceEmail,
        grant: publicGrant(participant.grant),
        selectedCalendar: participant.grant?.calendarId ?? null,
        agenda: publicGrant(grantFor(participant, 'agenda')),
        briefing: publicGrant(grantFor(participant, 'briefing')),
        coverage: publicGrant(grantFor(participant, 'coverage')),
        confirmedCare: confirmedCareReadback(participant),
        calendars,
      };
    },
    async save(
      session: string,
      expected: string,
      visibility: unknown,
      calendarId: unknown,
      target: unknown = 'settings',
    ) {
      const use =
        target === 'all' && visibility === 'off' ? 'all' : householdCalendarUse.parse(target);
      const { state, participant } = await participantState(session);
      if (state.revision !== expected)
        throw new HouseholdCalendarConsentError('Sharing changed. Open Settings again.');
      let grant: Grant | null = null;
      if (visibility !== 'off') {
        const selected = householdCalendarVisibility.parse(visibility);
        if (use === 'coverage' && selected !== 'busy')
          throw new HouseholdCalendarConsentError('Caregiver coverage only shares busy times.');
        const calendars = await ownedRoster(await provider(state, participant), participant);
        const source = calendars.find(({ id }) => id === calendarId);
        if (!source) throw new HouseholdCalendarConsentError('Select a calendar you own.');
        grant = {
          calendarId: source.id,
          label: source.label,
          audienceEmail,
          visibility: selected,
        };
      }
      const consumerGrants = {
        ...(participant.consumerGrants ?? { agenda: null, briefing: null }),
      };
      const updated = { ...participant };
      switch (use) {
        case 'all':
          updated.grant = null;
          delete updated.confirmedCare;
          updated.consumerGrants = { agenda: null, briefing: null };
          break;
        case 'settings':
          updated.grant = grant ? { ...grant, audience: 'owner_settings' } : null;
          break;
        case 'coverage':
          if (grant) consumerGrants.coverage = { ...grant, visibility: 'busy' };
          else delete consumerGrants.coverage;
          updated.consumerGrants = consumerGrants;
          break;
        default:
          consumerGrants[use] = grant;
          updated.consumerGrants = consumerGrants;
      }
      await replace(state, { invitation: state.invitation, participant: updated });
    },
    async preview() {
      const state = await read();
      const participant = state?.participant;
      const grant = grantFor(participant, 'settings');
      if (!participant || !grant) return { visibility: 'off' as const, rows: [] };
      const start = now();
      return readGrant(state, participant, grant, {
        timeMin: start.toISOString(),
        timeMax: new Date(+start + 86400_000).toISOString(),
      });
    },
    // The owner may compare busy intervals on demand even on a quiet evening.
    // Issuing a link reads only grant metadata. The separate Settings preview
    // grant never authorizes this comparison, and this link cannot open it.
    async tomorrowCoverageLink(timeZone: string) {
      const state = await read();
      const participant = state?.participant;
      if (!participant || !grantFor(participant, 'coverage') || !deps.readOwnerWorkBusy)
        return null;
      const work = await currentWorkSelection();
      if (!work) return null;
      const day = nextCivilDay(ownerLocalDay(timeZone, now()));
      const timeMin = resolveBookingLocalDateTime(`${day}T00:00`, timeZone);
      const timeMax = resolveBookingLocalDateTime(`${nextCivilDay(day)}T00:00`, timeZone);
      const window = calendarWindow.safeParse({ timeMin, timeMax });
      if (!window.success) return null;
      const link = new URL(settingsUrl);
      link.searchParams.set('view', 'coverage');
      link.searchParams.set(
        'ref',
        `coverage.${seal('coverage-review', {
          use: 'coverage',
          revision: state.revision,
          generation: participant.generation,
          window: window.data,
          work,
          timeZone,
          expires: Date.parse(window.data.timeMax),
        })}`,
      );
      return { href: link.href, day };
    },
    // Persist only this reference with an agenda or briefing. No calendar data,
    // bearer credentials, or replayable grant travels through a queue or cache.
    async consumerLink(
      use: z.infer<typeof consumerUse>,
      input: CalendarWindow,
      compareWork = false,
    ) {
      const window = calendarWindow.safeParse(input);
      if (!window.success) return null;
      const state = await read();
      const participant = state?.participant;
      if (!participant || !grantFor(participant, compareWork ? 'coverage' : use)) return null;
      const work = compareWork && use === 'briefing' ? await currentWorkSelection() : null;
      if (compareWork && !work) return null;
      const reference = {
        use,
        revision: state.revision,
        generation: participant.generation,
        window: window.data,
        expires: +now() + 48 * 3600_000,
      };
      const link = new URL(settingsUrl);
      link.searchParams.set('view', use);
      link.searchParams.set(
        'ref',
        work
          ? `coverage.${seal('coverage-review', { ...reference, work })}`
          : seal('consumer', reference),
      );
      return link.href;
    },
    async consumerActive(use: unknown, sealedReference: string) {
      return (await resolveConsumer(use, sealedReference)) !== null;
    },
    async openConsumer(use: unknown, sealedReference: string) {
      const resolved = await resolveConsumer(use, sealedReference);
      if (!resolved) return { visibility: 'off' as const, rows: [] };
      const { state, participant, grant, window, work, expires } = resolved;
      if (!work) return readGrant(state, participant, grant, window);
      if (!deps.readOwnerWorkBusy)
        throw new HouseholdCalendarConsentError('Work hours are unavailable.');
      const assertSharing = () => ensureCurrent(state, expires);
      await assertSharing();
      const owner = await deps.readOwnerWorkBusy(work, window, assertSharing);
      const shared = owner.length
        ? (await readGrant(state, participant, grant, window, { work, expires })).rows
        : [];
      if (!(await workCurrent(work)))
        throw new HouseholdCalendarConsentError('Work sharing changed.');
      await assertSharing();
      return {
        visibility: 'busy' as const,
        comparison: 'work' as const,
        ...(resolved.timeZone && { timeZone: resolved.timeZone }),
        rows: commonBusyTimes(owner, shared, window),
      };
    },
  };
}

/** Merge only intersections of two complete busy reads, clipped to the requested civil window. */
function commonBusyTimes(owner: BusyInterval[], shared: BusyInterval[], window: CalendarWindow) {
  const bounds = (slots: BusyInterval[]) =>
    slots
      .map(({ start, end }) => {
        const a = Date.parse(start);
        const b = Date.parse(end);
        if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b)
          throw new HouseholdCalendarConsentError('Busy times are unavailable.');
        return [
          Math.max(a, Date.parse(window.timeMin)),
          Math.min(b, Date.parse(window.timeMax)),
        ] as const;
      })
      .filter(([start, end]) => start < end)
      .sort((a, b) => a[0] - b[0]);
  const left = bounds(owner);
  const right = bounds(shared);
  const overlaps: Array<{ start: number; end: number }> = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];
    if (!a || !b) break;
    const start = Math.max(a[0], b[0]);
    const end = Math.min(a[1], b[1]);
    if (start < end) {
      const previous = overlaps.at(-1);
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
      else overlaps.push({ start, end });
    }
    if (a[1] <= b[1]) i++;
    else j++;
  }
  return overlaps.map(({ start, end }) => ({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  }));
}

type CalendarCall = (path: string, body?: unknown) => Promise<unknown>;
const interval = z.object({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
});
async function busyRows(call: CalendarCall, id: string, window: CalendarWindow) {
  const result = z
    .object({
      calendars: z.record(
        z.string(),
        z.object({
          busy: z.array(interval),
          errors: z.array(z.unknown()).optional(),
        }),
      ),
    })
    .parse(await call('/freeBusy', { ...window, items: [{ id }] }));
  const calendar = Object.hasOwn(result.calendars, id) ? result.calendars[id] : undefined;
  if (!calendar || calendar.errors?.length)
    throw new HouseholdCalendarConsentError('Busy times are unavailable.');
  return calendar.busy;
}

const endpoint = z.object({
  date: z.iso.date().optional(),
  dateTime: z.iso.datetime({ offset: true }).optional(),
});
async function titleRows(call: CalendarCall, id: string, window: CalendarWindow) {
  const params = new URLSearchParams({
    ...window,
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100',
    fields:
      'nextPageToken,items(summary,start(date,dateTime),end(date,dateTime),visibility,status)',
  });
  const result = z
    .object({
      nextPageToken: z.string().optional(),
      items: z
        .array(
          z.object({
            summary: z.string().optional(),
            start: endpoint.optional(),
            end: endpoint.optional(),
            visibility: z.string().optional(),
            status: z.string().optional(),
          }),
        )
        .default([]),
    })
    .parse(await call(`/calendars/${id}/events?${params}`));
  if (result.nextPageToken) throw new HouseholdCalendarConsentError('Preview is incomplete.');
  return result.items.flatMap((event) => {
    const start = event.start?.dateTime ?? event.start?.date;
    const end = event.end?.dateTime ?? event.end?.date;
    return start && end && event.status !== 'cancelled'
      ? [
          {
            start,
            end,
            title:
              event.visibility === 'private' || event.visibility === 'confidential'
                ? 'Busy'
                : event.summary || 'Busy',
          },
        ]
      : [];
  });
}
