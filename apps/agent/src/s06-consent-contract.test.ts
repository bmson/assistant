import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';
import { resetConfigForTest } from '@assistant/config';
import {
  createGoogleCalendarConnectionRepository,
  emptyGoogleCalendarConnection,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
  type HouseholdCalendarConsent,
  householdCalendarConsent,
} from '@assistant/persistence';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTest();
});

it('S06 companion opens only independently authorized Work and participant busy intersections', async () => {
  const sealKey = '6'.repeat(64);
  vi.stubEnv('MCP_ENC_KEY', sealKey);
  resetConfigForTest();
  const ownerId = randomUUID();
  const connectionId = randomUUID();
  const owner = { subject: 'fixture-owner', email: 'owner@example.test' };
  const adult = { subject: 'fixture-participant', email: 'participant@example.test' };
  const work = {
    id: 'selected-work',
    name: 'Work',
    accessRole: 'owner',
    primary: false,
    dataOwner: owner.email,
  };
  const unselected = { ...work, id: 'other-work' };
  const calendarId = 'participant-calendar';
  const privacyMarker = 'synthetic private event title';
  const initialTime = '2026-11-25T19:30:00-08:00';
  const zone = 'America/Los_Angeles';
  const window = { timeMin: '2026-11-26T08:00:00.000Z', timeMax: '2026-11-27T08:00:00.000Z' };
  const overlap = { start: '2026-11-27T04:05:00.000Z', end: '2026-11-27T04:45:00.000Z' };
  let now = new Date(initialTime);
  let expireDuring: 'owner roster' | 'participant busy' | 'participant final ownership' | null =
    null;
  let deadline = new Date(window.timeMax);

  let ownerState: GoogleCalendarConnectionState = {
    ...emptyGoogleCalendarConnection(ownerId),
    connection: {
      id: connectionId,
      credentialVersion: 0,
      refreshLease: null,
      status: 'connected',
      account: owner,
      refreshTokenEncrypted: 'inert-fixture',
      accessTokenEncrypted: 'inert-fixture',
      accessTokenExpiresAt: '2026-11-27T08:00:00.000Z',
      scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
      connectedAt: now.toISOString(),
    },
  };
  let sharingState: HouseholdCalendarConsent | null = null;
  const ownerReads: string[] = [];
  const participantReads: string[] = [];
  const ownerRepository = createGoogleCalendarConnectionRepository({
    async read(id) {
      expect(id).toBe(ownerId);
      return structuredClone(ownerState);
    },
    async update(id, change) {
      expect(id).toBe(ownerId);
      const { state, result } = change(structuredClone(ownerState));
      ownerState = state;
      return result;
    },
  });
  const picker = createGoogleHouseholdCalendarService(ownerRepository, () => ({
    async roster() {
      ownerReads.push('roster');
      if (expireDuring === 'owner roster') now = deadline;
      return { complete: true, calendars: [work, unselected] };
    },
    async details() {
      throw new Error('A Work comparison must never read event details');
    },
    async busy(sources, bounds) {
      expect(sources.map(({ id }) => id)).toEqual([work.id]);
      expect(Date.parse(bounds.timeMin)).toBe(Date.parse(window.timeMin));
      expect(Date.parse(bounds.timeMax)).toBe(Date.parse(window.timeMax));
      ownerReads.push('busy');
      return {
        complete: true,
        rows: [
          {
            ...overlap,
            id: 'private-owner-id',
            title: privacyMarker,
            calendar: work.name,
            allDay: false,
          },
          {
            start: '2026-11-27T06:00:00Z',
            end: '2026-11-27T07:00:00Z',
            id: 'unmatched',
            title: privacyMarker,
            calendar: work.name,
            allDay: false,
          },
        ],
      };
    },
  }));
  const participantSource = {
    id: calendarId,
    accessRole: 'owner',
    dataOwner: adult.email,
    summary: 'Private calendar label',
  };
  let nonce: string | null = null;
  const service = createHouseholdCalendarConsentService({
    ownerId,
    authority: 'synthetic-s06',
    ownerEmail: owner.email,
    assistantEmail: 'assistant@example.test',
    ownerCalendarIdentity: async () => owner,
    ownerCalendar: ownerRepository,
    readOwnerWorkBusy: (expected, bounds, assertSharing) =>
      picker.workBusy(ownerId, expected, bounds, assertSharing),
    repository: {
      async read(id) {
        expect(id).toBe(ownerId);
        return structuredClone(sharingState);
      },
      async replace(id, expected, next) {
        expect(id).toBe(ownerId);
        if ((sharingState?.revision ?? null) !== expected) return false;
        sharingState = householdCalendarConsent.parse(next);
        return true;
      },
    },
    oauth: {
      clientId: 'fixture-client',
      clientSecret: 'fixture-unused',
      callbackUrl: 'https://assistant.example.test/api/oauth/google-calendar/callback',
    },
    sealKey,
    now: () => now,
    verifyIdentity: async (token, audience) => {
      expect(token).toBe('fixture-identity');
      expect(audience).toBe('fixture-client');
      if (!nonce) throw new Error('Missing participant sign-in nonce');
      return { sub: adult.subject, email: adult.email, email_verified: true, nonce };
    },
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(String(init?.body));
        if (form.get('grant_type') === 'authorization_code') {
          expect(form.get('code')).toBe('fixture-code');
          return Response.json({
            id_token: 'fixture-identity',
            refresh_token: 'fixture-refresh',
            access_token: 'fixture-access',
            token_type: 'Bearer',
            scope: `openid email ${GOOGLE_CALENDAR_READ_SCOPE}`,
          });
        }
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe('fixture-refresh');
        participantReads.push('refresh');
        return Response.json({ access_token: 'fixture-access', token_type: 'Bearer' });
      }
      expect(url.origin).toBe('https://www.googleapis.com');
      if (url.pathname.endsWith('/calendarList')) {
        participantReads.push('roster');
        return Response.json({ items: [participantSource] });
      }
      if (url.pathname.endsWith(`/calendarList/${calendarId}`)) {
        participantReads.push('ownership');
        if (expireDuring === 'participant final ownership' && participantReads.includes('busy'))
          now = deadline;
        return Response.json(participantSource);
      }
      if (url.pathname.endsWith('/freeBusy')) {
        const payload = JSON.parse(String(init?.body));
        expect(payload.items).toEqual([{ id: calendarId }]);
        expect(Date.parse(payload.timeMin)).toBe(Date.parse(window.timeMin));
        expect(Date.parse(payload.timeMax)).toBe(Date.parse(window.timeMax));
        participantReads.push('busy');
        if (expireDuring === 'participant busy') now = deadline;
        return Response.json({
          calendars: {
            [calendarId]: {
              busy: [
                {
                  start: '2026-11-27T01:45:00Z',
                  end: '2026-11-27T05:15:00Z',
                  summary: privacyMarker,
                },
              ],
            },
          },
        });
      }
      throw new Error('Unexpected participant Calendar read');
    },
  });

  await service.invite(adult.email);
  const { invitation } = await service.ownerSettings();
  if (!invitation) throw new Error('Missing independent invitation');
  const invitationKey = new URL(invitation).searchParams.get('invite');
  if (!invitationKey) throw new Error('Missing invitation key');
  const { attempt, url } = await service.begin(invitationKey);
  const signIn = new URL(url);
  nonce = signIn.searchParams.get('nonce');
  const session = await service.finish(
    attempt,
    new URLSearchParams({
      code: 'fixture-code',
      state: signIn.searchParams.get('state') ?? '',
    }),
  );
  const setGrant = async (visibility: 'busy' | 'titles' | 'off', use: 'briefing' | 'coverage') => {
    const { revision } = await service.participantSettings(session);
    await service.save(session, revision, visibility, calendarId, use);
  };
  await setGrant('titles', 'briefing');
  await setGrant('busy', 'coverage');
  expect(await service.tomorrowCoverageLink(zone)).toBeNull();
  await setGrant('off', 'coverage');
  const saved = await picker.save(ownerId, {
    connectionId,
    revision: null,
    choices: [{ id: work.id, purpose: 'work_free_busy' }],
  });
  expect(saved.calendars.find(({ id }) => id === work.id)?.purpose).toBe('work_free_busy');
  expect(await service.tomorrowCoverageLink(zone)).toBeNull();
  await expect(setGrant('titles', 'coverage')).rejects.toThrow('only shares busy times');
  await setGrant('busy', 'coverage');
  expect((await service.ownerSettings()).coverage?.visibility).toBe('busy');

  ownerReads.length = 0;
  participantReads.length = 0;
  const link = await service.tomorrowCoverageLink(zone);
  expect(link?.day).toBe('2026-11-26');
  if (!link) throw new Error('Missing caregiver coverage preview');
  const target = new URL(link.href);
  const ref = target.searchParams.get('ref') ?? '';
  expect(target.pathname).toBe('/api/household-calendar-sharing');
  expect(target.searchParams.get('view')).toBe('coverage');
  expect(ref).toMatch(/^coverage\./);
  for (const value of [calendarId, work.id, adult.email, privacyMarker, overlap.start]) {
    expect(link.href).not.toContain(value);
  }
  expect(ownerReads).toEqual([]);
  expect(participantReads).toEqual([]);

  const off = { visibility: 'off', rows: [] };
  expect(await service.openConsumer('briefing', ref)).toEqual(off);
  const result = await service.openConsumer('coverage', ref);
  expect(result).toEqual({
    visibility: 'busy',
    comparison: 'work',
    timeZone: zone,
    rows: [overlap],
  });
  expect(ownerReads).toEqual(['roster', 'busy']);
  expect(participantReads).toEqual(['refresh', 'ownership', 'busy', 'ownership']);

  ownerReads.length = 0;
  participantReads.length = 0;
  now = new Date(window.timeMax);
  expect(await service.consumerActive('coverage', ref)).toBe(false);
  expect(await service.openConsumer('coverage', ref)).toEqual(off);
  now = new Date(initialTime);
  expect(await service.consumerActive('coverage', ref)).toBe(true);
  for (const [stage, expectedOwner, expectedParticipant] of [
    ['owner roster', ['roster'], []],
    ['participant busy', ['roster', 'busy'], ['refresh', 'ownership', 'busy']],
    [
      'participant final ownership',
      ['roster', 'busy'],
      ['refresh', 'ownership', 'busy', 'ownership'],
    ],
  ] as const) {
    now = new Date(initialTime);
    expect(await service.consumerActive('coverage', ref)).toBe(true);
    expireDuring = stage;
    await expect(service.openConsumer('coverage', ref)).rejects.toThrow('Sharing link expired');
    expect(ownerReads.splice(0)).toEqual(expectedOwner);
    expect(participantReads.splice(0)).toEqual(expectedParticipant);
    expect(await service.consumerActive('coverage', ref)).toBe(false);
  }
  expireDuring = null;
  now = new Date(initialTime);
  const briefingLink = await service.consumerLink('briefing', window, true);
  if (!briefingLink) throw new Error('Missing scheduled caregiver comparison');
  const briefingRef = new URL(briefingLink).searchParams.get('ref') ?? '';
  deadline = new Date(+now + 48 * 3600_000);
  now = new Date(+deadline - 1);
  expect(await service.consumerActive('briefing', briefingRef)).toBe(true);
  expireDuring = 'owner roster';
  await expect(service.openConsumer('briefing', briefingRef)).rejects.toThrow(
    'Sharing link expired',
  );
  expect(ownerReads.splice(0)).toEqual(['roster']);
  expect(participantReads).toEqual([]);
  expect(await service.consumerActive('briefing', briefingRef)).toBe(false);
  expireDuring = null;
  now = new Date(initialTime);
  await setGrant('off', 'coverage');
  expect(await service.consumerActive('coverage', ref)).toBe(false);
  expect(await service.openConsumer('coverage', ref)).toEqual(off);
  expect(await service.tomorrowCoverageLink(zone)).toBeNull();
  expect((await service.ownerSettings()).briefing?.visibility).toBe('titles');
  expect(ownerReads).toEqual([]);
  expect(participantReads).toEqual([]);

  const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
  if (directory) {
    const receipt = {
      id: 'S06',
      driver: 'service',
      evidence: {
        use: 'coverage',
        workSelection: 'work_free_busy',
        visibility: result.visibility,
        localDay: link.day,
        timeZone: zone,
        intervalCount: result.rows.length,
        intervals: result.rows,
        ownerBusyReads: 1,
        participantBusyReads: 1,
        eventDetailReads: 0,
        expiredRows: 0,
        revokedRows: 0,
        providerReadsAfterDenial: 0,
        separateBriefingGrantRetained: true,
      },
    };
    writeFileSync(join(directory, 'service-S06-contract.json'), JSON.stringify(receipt, null, 2), {
      flag: 'wx',
    });
  }
});
