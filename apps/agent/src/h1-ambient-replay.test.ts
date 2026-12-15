import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { updateSavedPlace } from '@assistant/application/saved-places';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import type { BriefingCalendarEvent, BriefingCalendarReader, ExecutorDeps } from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import * as scheduleJobs from '@assistant/core/workflow/schedules';
import {
  createPostgresHomeWeatherRepository,
  createPostgresSavedPlacesRepository,
  createPostgresSettingsRepository,
  postgresDerivedHealth,
} from '@assistant/db';
import {
  createFirestoreSavedPlacesRepository,
  FirestoreApplicationChatPersistence,
  FirestoreOwnerContextRepository,
  FirestorePulseCardRatingRepository,
  FirestoreSettingsRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestoreDerivedHealth,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import {
  changeDerivedHealthConsent,
  DAILY_BRIEFING,
  earlyBriefingGrant,
  GOOGLE_CALENDAR_READ_SCOPE,
  isWeeklyReviewSchedule,
  savedScheduledPublicationClaims,
  TOMORROW_CHECK_SCHEDULE,
  timelySleepSummary,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyLogisticsRows,
  writeDerivedHealthSummary,
} from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { clearMapsTokenCache } from '../../../packages/core/src/maps/apple.js';
import { codeJobName } from '../../../packages/core/src/memory/jobs.js';
import type { AgentDeps } from './deps.js';
import {
  holidayLead,
  holidayShippingReplay,
  holidayUnselected,
  rainEvening,
  rainImpactReplay,
  rainUnrelated,
  sameOccurrence,
  sleepBeforeWake,
  sleepWake,
  sleepWakeReplay,
} from './h1-ambient-replay-cases.js';
import {
  type AmbientFixture,
  ambientFixture,
  at,
  date,
  delivery,
  minute,
  quiet,
  zone,
} from './h1-ambient-replay-fixture.js';
import { outdoorCalendarReader } from './outdoor-calendar-reader.js';
import { type ReplayDriver, scoreReplayCase } from './proactive-replay-score.js';

const DAY = 24 * 60 * minute;
const marketCalendar = 'shared-household@example.test';
const foreignCalendar = 'foreign-holidays@example.test';
const shippingCalendar = 'approved-carrier-cutoffs@example.test';
const venue = 'Synthetic Quayside';
const address = '4 Example Road, Example Borough, EX 10001, Exampleland';
const daily = {
  name: DAILY_BRIEFING,
  cron: '45 7 * * *',
  taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
};
const weatherEvening = {
  name: 'weather-impact-evening',
  cron: '30 19 * * *',
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'weather-impact.evening' },
};

async function selectedCalendars(f: AmbientFixture) {
  const repo = f.persistence.googleCalendarConnection;
  if (!repo) throw new Error('Missing Google Calendar connection repository');
  const now = new Date();
  const id = randomUUID();
  const stateHash = 'a'.repeat(64);
  const expiresAt = new Date(+now + 2 * 60 * minute).toISOString();
  await repo.begin(f.ownerId, {
    id,
    stateHash,
    nonce: 'synthetic',
    verifierEncrypted: 'opaque',
    expiresAt,
    outcome: 'pending',
  });
  const claim = await repo.consume(f.ownerId, id, stateHash, now);
  if (!claim) throw new Error('Synthetic calendar connection did not claim');
  expect(
    await repo.finish(
      f.ownerId,
      id,
      claim.revision,
      'connected',
      {
        id,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: { subject: 'synthetic-ambient-owner', email: f.email },
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        refreshTokenEncrypted: encryptStoredCredential('synthetic-refresh'),
        accessTokenEncrypted: encryptStoredCredential('synthetic-access'),
        connectedAt: now.toISOString(),
        accessTokenExpiresAt: new Date(+now + 60 * DAY).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  let current: string | null = null;
  return {
    authorize: async (calendar: string) => {
      const state = await repo.getHousehold?.(f.ownerId);
      return (
        state?.connection?.id === id &&
        state.household?.choices.some(
          ({ id, purpose }) =>
            id === calendar && (purpose === 'household' || purpose === 'holidays'),
        ) === true
      );
    },
    select: async (
      choices: Array<{ id: string; purpose: 'household' | 'holidays' | 'ignore' }>,
    ) => {
      const revision = randomUUID();
      expect(await repo.saveHousehold(f.ownerId, id, current, { revision, choices })).toBe(true);
      const saved = await repo.getHousehold?.(f.ownerId);
      expect(saved?.household).toMatchObject({ revision, choices });
      current = revision;
      return { connectionId: id, revision, choices };
    },
  };
}

const parts = (message: { parts: unknown }): Array<{ type: string; data?: unknown }> =>
  Array.isArray(message.parts) ? message.parts : [];

function marketEvent() {
  return {
    eventId: 'fixture-market-D3',
    calendarId: marketCalendar,
    calendar: 'Selected household calendar',
    summary: 'Spouse’s outdoor market stall',
    start: at(4, 10).toISOString(),
    end: at(5, 17).toISOString(),
    calendarTimeZone: zone,
    allDay: false,
    status: 'confirmed',
    location: venue,
    ownerParticipation: { status: 'accepted', identityVerified: true, basis: 'attendee-email' },
  } satisfies BriefingCalendarEvent;
}

async function runRain(f: AmbientFixture) {
  const cals = await selectedCalendars(f);
  const selection = await cals.select([{ id: marketCalendar, purpose: 'household' }]);
  const event = marketEvent();
  const eventKey = createHash('sha256')
    .update(['calendar:' + marketCalendar, 'event:' + event.eventId].join(String.fromCharCode(0)))
    .digest('hex');
  const places = f.store
    ? createFirestoreSavedPlacesRepository(f.store)
    : createPostgresSavedPlacesRepository(f.db);
  expect(
    await updateSavedPlace(places, f.ownerId, {
      id: randomUUID(),
      revision: randomUUID(),
      expectedRevision: null,
      generation: null,
      details: { category: 'venue', label: venue, address },
    }),
  ).toHaveProperty('snapshot');
  const home = f.store
    ? new FirestoreOwnerContextRepository(f.store)
    : createPostgresHomeWeatherRepository(f.db);
  expect(
    await home.setHomeWeather(f.ownerId, {
      revision: randomUUID(),
      city: 'Synthetic Harbor',
      lat: 38.5,
      lng: -120.5,
      enabled: true,
    }),
  ).toBe(true);
  const provider: string[] = [];
  const dailyRain = [100, 91, 20, 75, 0, 0, 0];
  // The separate 18-member native ensemble cannot represent 75 percent exactly.
  const rainyMembers = 14;
  const timeAxis = [at(4, 10), at(4, 11)].map((time) => +time / 1000);
  const series = Object.fromEntries(
    Array.from({ length: 18 }, (_, n) => [
      n ? 'rain_member' + String(n).padStart(2, '0') : 'rain',
      [0, n < rainyMembers ? 0.25 : 0],
    ]),
  );
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    provider.push(url.hostname + url.pathname);
    if (url.hostname === 'www.googleapis.com') {
      const selectedId = encodeURIComponent(marketCalendar);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-access');
      if (url.pathname === `/calendar/v3/users/me/calendarList/${selectedId}`) {
        return Response.json({
          id: marketCalendar,
          summary: event.calendar,
          accessRole: 'owner',
          dataOwner: f.email,
          timeZone: zone,
        });
      }
      expect(url.pathname).toBe(`/calendar/v3/calendars/${selectedId}/events`);
      const timeMin = Date.parse(url.searchParams.get('timeMin') ?? '');
      const timeMax = Date.parse(url.searchParams.get('timeMax') ?? '');
      const inWindow = Date.parse(event.start) >= timeMin && Date.parse(event.start) < timeMax;
      return Response.json({
        items: inWindow
          ? [
              {
                id: event.eventId,
                summary: event.summary,
                start: { dateTime: event.start },
                end: { dateTime: event.end },
                status: event.status,
                location: event.location,
              },
            ]
          : [],
      });
    }
    if (url.hostname === 'maps-api.apple.com' && url.pathname === '/v1/token')
      return Response.json({ accessToken: 'synthetic-map-token' });
    if (url.hostname === 'maps-api.apple.com' && url.pathname === '/v1/geocode') {
      expect(url.searchParams.get('q')).toBe(address);
      return Response.json({
        results: [
          {
            formattedAddressLines: address.split(', '),
            structuredAddress: { subThoroughfare: '4', thoroughfare: 'Example Road' },
            coordinate: { latitude: 38.1, longitude: -120.1 },
          },
        ],
      });
    }
    if (url.hostname === 'ensemble-api.open-meteo.com') {
      return Response.json({
        timezone: zone,
        hourly: { time: timeAxis, ...series },
        hourly_units: Object.fromEntries(Object.keys(series).map((key) => [key, 'mm'])),
      });
    }
    if (url.hostname === 'api.open-meteo.com') {
      return Response.json({
        timezone: zone,
        current: {
          temperature_2m: 11,
          weather_code: 63,
          wind_speed_10m: 8,
          relative_humidity_2m: 80,
        },
        daily: {
          time: dailyRain.map((_, i) => date(at(i + 1, 12))),
          precipitation_probability_max: dailyRain,
          weather_code: dailyRain.map((chance) => (chance > 60 ? 63 : 0)),
          temperature_2m_min: dailyRain.map(() => 8),
          temperature_2m_max: dailyRain.map(() => 13),
        },
        hourly: {
          time: timeAxis.map((time) => new Date(time * 1000).toISOString().slice(0, 16)),
          weather_code: [63, 63],
          temperature_2m: [11, 11],
        },
      });
    }
    throw new Error('Unexpected synthetic provider: ' + url.hostname);
  });
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const readOutdoorCalendar = outdoorCalendarReader({
    db: f.db,
    persistence: f.persistence,
    firestoreStore: f.store ?? undefined,
    config: {
      ...loadConfig(),
      PERSISTENCE_DRIVER: f.store ? 'firestore' : 'postgres',
      FIRESTORE_AGENT_ID: f.ownerId,
      OWNER_EMAIL: f.email,
      ASSISTANT_MODULES: ['calendar'],
      GOOGLE_OAUTH_CLIENT_ID: 'synthetic-calendar',
      GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-calendar-secret',
      GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
        'https://assistant.example.test/api/oauth/google-calendar/callback',
    },
  } as AgentDeps);
  if (!readOutdoorCalendar) throw new Error('Synthetic outdoor Calendar reader missing');
  const calendar = vi.fn(readOutdoorCalendar);
  const extra: Partial<ExecutorDeps> = {
    outdoorCalendarReader: calendar,
    outdoorVenue: {
      places,
      credentials: {
        teamId: 'H1Synthetic',
        keyId: f.ownerId,
        privateKeyBase64: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString(
          'base64',
        ),
      },
    },
    eveningCalendarReader: {
      list: async ({ agentId }) => ({
        complete: true,
        events: agentId === f.ownerId && (await cals.authorize(marketCalendar)) ? [event] : [],
      }),
      current: async ({ calendarId, eventId }) =>
        calendarId === marketCalendar &&
        eventId === event.eventId &&
        (await cals.authorize(marketCalendar))
          ? event
          : null,
    },
  };
  const evening = codeJobName({ trigger: { payload: weatherEvening.taskTemplate } } as Parameters<
    typeof codeJobName
  >[0])
    ? weatherEvening
    : TOMORROW_CHECK_SCHEDULE;
  const ambient = {
    name: 'h1-weather-ambient',
    cron: '0 19 * * *',
    taskTemplate: { type: 'scheduled', job: 'ambient.refresh' },
  };
  try {
    await f.enroll(ambient, at(1, 19));
    await f.enroll(evening, at(1, 19, 30), 31);
    const observations = [];
    const snapshots = [];
    let eveningTask: Awaited<ReturnType<AmbientFixture['fire']>> | null = null;
    for (const day of [1, 2, 3]) {
      const refresh = await f.fire(ambient, at(day, 19));
      snapshots.push(await f.observe(refresh));
      eveningTask = await f.fire(evening, at(day, 19, 30));
      observations.push(await f.observe(eveningTask, extra));
    }
    const [before0, before1, due] = observations;
    if (!before0 || !before1 || !due || !eveningTask)
      throw new Error('Missing weather occurrence observations');
    const repeat = await f.repeat(eveningTask, extra);
    return scoreReplayCase(
      rainImpactReplay,
      [
        quiet(rainUnrelated, 'no event tomorrow', {
          messages: [...before0.messages, ...before1.messages],
          phone: before0.phone + before1.phone,
        }),
        delivery(rainEvening, at(3, 0), [due], (message) => {
          const saved = JSON.stringify(parts(message));
          if (!saved.includes('weatherImpact')) return null;
          return {
            kind: 'weather-impact',
            exactSource: saved.includes(eventKey),
            groundedCard:
              saved.includes(event.summary) &&
              saved.includes(venue) &&
              saved.includes(at(4, 10).toISOString()) &&
              /rain plan/i.test(saved),
          };
        }),
        quiet(sameOccurrence, 'same occurrence', repeat),
      ],
      {
        selectedCalendar: JSON.stringify(selection),
        source: JSON.stringify(event),
        dailyRain: JSON.stringify(dailyRain),
        ensembleMembers: rainyMembers,
        eveningOrigin: evening.name,
        providerReads: JSON.stringify(provider),
        calendarReads: calendar.mock.calls.length,
        observations: JSON.stringify(observations),
        ambientRefresh: JSON.stringify(snapshots),
        repeat: JSON.stringify(repeat),
      },
    );
  } finally {
    vi.unstubAllGlobals();
    clearMapsTokenCache();
  }
}

async function runHoliday(f: AmbientFixture) {
  const cals = await selectedCalendars(f);
  const previous = await cals.select([
    { id: foreignCalendar, purpose: 'ignore' },
    { id: shippingCalendar, purpose: 'ignore' },
  ]);
  // Choose a Sunday T−21 slot. The original episode’s D0 is eight days later.
  const leadDay = 1 + ((7 - at(1, 0).getUTCDay()) % 7);
  const dayZero = leadDay + 8;
  const abroad = 'Exampleland';
  const holiday = {
    calendarId: foreignCalendar,
    eventId: 'foreign-national-day',
    calendar: 'Approved holidays abroad',
    summary: abroad + ' National Day',
    start: date(at(dayZero + 13, 12)),
    end: date(at(dayZero + 14, 12)),
    calendarTimeZone: 'Europe/Paris',
    allDay: true,
    status: 'confirmed',
  } satisfies BriefingCalendarEvent;
  const cutoff = {
    calendarId: shippingCalendar,
    eventId: 'international-carrier-cutoff',
    calendar: 'Approved carrier calendar',
    summary: 'International shipping cutoff for ' + holiday.summary,
    description: 'Ship to ' + abroad + ' by 16:00 local for delivery before the holiday.',
    start: at(dayZero + 3, 16).toISOString(),
    end: at(dayZero + 3, 16, 15).toISOString(),
    allDay: false,
    status: 'confirmed',
  } satisfies BriefingCalendarEvent;
  const sources = [holiday, cutoff];
  const points: string[] = [];
  const selected = async () => {
    const rows: BriefingCalendarEvent[] = [];
    for (const event of sources) if (await cals.authorize(event.calendarId)) rows.push(event);
    return rows;
  };
  const read = vi.fn<BriefingCalendarReader>(async ({ timeMin, timeMax, agentId }) => {
    if (agentId && agentId !== f.ownerId) return { complete: false, events: [] };
    const events = (await selected()).filter(
      (event) => +new Date(event.start) >= +timeMin && +new Date(event.start) < +timeMax,
    );
    points.push(...events.map(({ eventId }) => eventId ?? ''));
    return { complete: true, events };
  });
  const extra = { calendarReader: read, weeklyReviewJob: f.weekly(read) };
  const schedule = await f.enroll(WEEKLY_REVIEW_SCHEDULE, at(leadDay - 7, 18));
  const activeSchedule = await f.scheduler.getByName(f.ownerId, schedule.name);
  expect(activeSchedule && isWeeklyReviewSchedule(activeSchedule)).toBe(true);
  const withoutSelection = await f.observe(
    await f.fire(WEEKLY_REVIEW_SCHEDULE, at(leadDay - 7, 18)),
    extra,
  );
  if (f.store) {
    const read = firestoreBriefingPublicationEvidence(f.store, true);
    const rejected = await read(f.ownerId, new Date(Date.parse(withoutSelection.at) + 1));
    expect(rejected.weeklyHolidayShippingCandidates).toBeNull();
  }
  const selection = await cals.select([
    { id: foreignCalendar, purpose: 'holidays' },
    { id: shippingCalendar, purpose: 'household' },
  ]);
  expect(await selected()).toEqual(sources);
  const task = await f.fire(WEEKLY_REVIEW_SCHEDULE, at(leadDay, 18));
  const due = await f.observe(task, extra);
  const cursor = await f.readCursor('weekly-review-v1:' + f.ownerId);
  const repeat = await f.repeat(task, extra);
  const providerReads = read.mock.calls.length;
  if (f.store) {
    const store = f.store;
    const asOf = new Date(Date.parse(due.at) + 1);
    const publications = await firestoreBriefingCostPublications(f.store)(f.ownerId, asOf);
    const claims = await firestoreSavedPulseDeliveryClaims(f.store)(f.ownerId, asOf);
    const activity = await savedPulseDeliveriesView(
      async () => [...claims, ...savedScheduledPublicationClaims(publications)],
      f.ownerId,
      asOf,
    );
    const costs = proactivePublishingCostsView(claims, publications);
    expect(activity.byKind).toContainEqual({
      label: 'Holiday shipping leads',
      delivered: 1,
      recordOnly: 0,
    });
    expect(costs.byKind).toContainEqual({
      label: 'Holiday shipping leads',
      saved: 1,
      shared: 1,
      unknown: 0,
    });
    const read = firestoreBriefingPublicationEvidence(f.store, true);
    const counts = async (id = f.ownerId) => (await read(id, asOf)).weeklyHolidayShippingCandidates;
    const weeklyHolidayShippingCandidates = await counts();
    expect(weeklyHolidayShippingCandidates).toEqual({ produced: 1, capacityHeld: 0 });
    expect(await counts(randomUUID())).toBeNull();

    const [saved] = due.messages;
    if (!saved) throw new Error('Missing holiday shipping review');
    const receipts = (
      await f.store.collection('proactiveMoments').where('agentId', '==', f.ownerId).get()
    ).docs.filter((row) => row.get('kind') === 'weekly-holiday-shipping');
    expect(receipts).toHaveLength(1);
    const [receipt] = receipts;
    if (!receipt) throw new Error('Missing holiday shipping receipt');
    expect(receipt.get('messageId')).toBe(saved.id);
    const message = f.store.doc('messages', saved.id);
    const original = (await message.get()).data();
    if (!original || !Array.isArray(original.parts)) throw new Error('Missing weekly review parts');
    const witness = original.parts.find((part) => part.type === 'data-weekly-review-publication');
    expect(witness?.data?.holidayShippingCandidates).toEqual({
      messageId: saved.id,
      produced: 1,
      momentKey: receipt.get('momentKey'),
    });

    const [lead] = weeklyLogisticsRows(original.parts, task.id).filter(
      ({ kind }) => kind === 'weekly-holiday-shipping',
    );
    if (!lead) throw new Error('Missing saved holiday shipping row');
    expect(lead.momentKey).toBe(receipt.get('momentKey'));
    type ShippingRow = {
      weeklyHolidayShippingRatingId?: string;
      source?: { holiday: { eventId: string }; cutoff: { eventId: string } } | null;
    };
    const holidayRow = (
      parts: {
        type: string;
        data?: { kind?: string; sections?: { title: string; items: ShippingRow[] }[] };
      }[],
    ) => {
      const row = parts
        .find((part) => part.type === 'data-card' && part.data?.kind === 'briefing')
        ?.data?.sections?.find((section) => section.title === 'Holiday shipping')?.items[
        lead.index
      ];
      if (!row) throw new Error('Missing holiday shipping row');
      return row;
    };
    expect(holidayRow(original.parts).weeklyHolidayShippingRatingId).toBe(lead.momentKey);
    const target = {
      conversationId: saved.conversationId,
      messageId: saved.id,
      cardId: lead.momentKey,
    };
    const chat = new FirestoreApplicationChatPersistence(store, f.ownerId);
    const rating = new FirestorePulseCardRatingRepository(store);
    const feedback = async () => {
      const rows = await pulseCardRatingsView(firestorePulseCardRatings(store), f.ownerId, asOf);
      if (!rows) throw new Error('Missing Activity feedback');
      return rows.find(({ label }) => label === 'Holiday shipping leads');
    };
    const useful = { verdict: 'useful', operationId: randomUUID(), expectedRevision: 0 } as const;
    const vote = await pulseCardRating(chat, rating, target, useful);
    expect(vote).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
    expect(await pulseCardRating(chat, rating, target, useful)).toEqual(vote);
    const voted = { label: 'Holiday shipping leads', eligible: 1, rated: 1, useful: 1 };
    expect(await feedback()).toEqual(voted);
    const operationId = randomUUID();
    const dismissal = await dismissPulseCard(chat, rating, target, operationId);
    expect(dismissal).toMatchObject({ operationId });
    expect(await dismissPulseCard(chat, rating, target, operationId)).toEqual(dismissal);
    const reopened = () =>
      pulseCardRating(
        new FirestoreApplicationChatPersistence(store, f.ownerId),
        new FirestorePulseCardRatingRepository(store),
        target,
      );
    expect(await reopened()).toEqual({ ...vote, dismissal });
    const expected = { ...voted, dismissed: 1 };
    expect(await feedback()).toEqual(expected);
    expect(
      await firestorePulseCardRatings(store)({
        agentId: f.ownerId,
        since: new Date(+asOf - DAY),
        until: asOf,
        limit: 100,
      }),
    ).toContainEqual({ kind: 'weekly-holiday-shipping', verdict: 'useful', dismissed: true });
    const otherOwner = { ...target, agentId: randomUUID() };
    expect(await rating.rating(otherOwner, useful)).toBeNull();
    expect(await rating.dismiss(otherOwner, randomUUID())).toBeNull();
    const binding = store.doc('pulseCardRatings', saved.id);
    const cards = (await binding.get()).get('cards');
    const expectUnavailable = async () => {
      expect(await reopened()).toBeNull();
      expect(await pulseCardRating(chat, rating, target, useful)).toBeNull();
      expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
      expect(await feedback()).toBeUndefined();
      expect((await binding.get()).get('cards')).toEqual(cards);
    };

    // A valid delivery alone is not proof of how many candidates the producer selected.
    try {
      await receipt.ref.update({ messageId: randomUUID() });
      expect(await counts()).toBeNull();
      await expectUnavailable();
      await receipt.ref.update({ messageId: saved.id });
      const changed = (await message.get()).get('parts');
      const row = holidayRow(changed);
      if (!row.source) throw new Error('Missing carrier cutoff');
      row.source.cutoff.eventId = 'different-cutoff';
      await message.update({ parts: changed });
      await expectUnavailable();
      row.source = null;
      await message.update({ parts: changed });
      await expectUnavailable();
      await message.update({
        parts: original.parts.map((part) =>
          part === witness
            ? { ...part, data: { ...part.data, holidayShippingCandidates: null } }
            : part,
        ),
      });
      expect(await counts()).toBeNull();
      await message.update({ parts: original.parts, hiddenAt: asOf });
      expect(await counts()).toBeNull();
      await expectUnavailable();
    } finally {
      await receipt.ref.update({ messageId: saved.id });
      await message.update({ parts: original.parts, hiddenAt: null });
    }
    const copyId = randomUUID();
    const copy = f.store.doc('messages', copyId);
    await copy.create({ ...original, id: copyId });
    try {
      expect(await counts()).toBeNull();
    } finally {
      await copy.delete();
    }
    expect(await counts()).toEqual(weeklyHolidayShippingCandidates);
    const scheduleRef = store.doc('schedules', schedule.id);
    const choices = store.doc('googleHouseholdCalendarChoices', f.ownerId);
    const connection = store.doc('googleCalendarConnections', f.ownerId);
    const originalChoices = (await choices.get()).data();
    const originalConnection = (await connection.get()).data();
    if (!originalChoices || !originalConnection) throw new Error('Missing saved Calendar grant');
    try {
      await scheduleRef.update({ enabled: false });
      await expectUnavailable();
      await scheduleRef.update({ enabled: true });
      expect(await reopened()).toEqual({ ...vote, dismissal });
      await cals.select([
        { id: foreignCalendar, purpose: 'holidays' },
        { id: shippingCalendar, purpose: 'ignore' },
      ]);
      await expectUnavailable();
      // Reauthorizing the same pair does not restore its publication revision.
      await cals.select(selection.choices);
      await expectUnavailable();
    } finally {
      await scheduleRef.update({ enabled: true });
      await choices.set(originalChoices);
      await connection.set(originalConnection);
    }
    expect(await reopened()).toEqual({ ...vote, dismissal });
    const holidayFeedback = await feedback();
    expect(holidayFeedback).toEqual(expected);
    expect(await counts()).toEqual(weeklyHolidayShippingCandidates);
    expect((await message.get()).get('parts')).toEqual(original.parts);
    const output = process.env.H3_WEEKLY_LOGISTICS_EVIDENCE;
    if (output)
      writeFileSync(
        join(output, 'holiday-shipping.json'),
        JSON.stringify(
          {
            taskId: task.id,
            activity,
            costs,
            weeklyHolidayShippingCandidates,
            holidayFeedback,
          },
          null,
          2,
        ),
      );
  }
  expect(read).toHaveBeenCalledTimes(providerReads);
  const lead = at(leadDay, 0);
  expect(+at(dayZero + 13, 0) - +lead).toBe(21 * DAY);
  return scoreReplayCase(
    holidayShippingReplay,
    [
      quiet(holidayUnselected, 'no authorized holiday', withoutSelection),
      delivery(holidayLead, lead, [due], (message) => {
        const content = JSON.stringify(parts(message));
        if (!content.includes(holiday.summary) || !/ship(ping)?/i.test(content)) return null;
        return {
          kind: 'holiday-shipping',
          exactSource: content.includes(holiday.eventId) && content.includes(cutoff.eventId),
          groundedCard:
            content.includes(holiday.start) &&
            content.includes(cutoff.start) &&
            content.includes(abroad),
        };
      }),
      quiet(sameOccurrence, 'same occurrence', repeat),
    ],
    {
      holiday: JSON.stringify(holiday),
      shippingCutoff: JSON.stringify(cutoff),
      noSelection: JSON.stringify(previous),
      selection: JSON.stringify(selection),
      sourceEventsReadInProducer: JSON.stringify(points),
      requests: JSON.stringify(read.mock.calls),
      withoutSelection: JSON.stringify(withoutSelection),
      observed: JSON.stringify(due),
      cursor: typeof cursor === 'string' ? cursor : null,
      retry: JSON.stringify(repeat),
    },
  );
}

async function runWake(f: AmbientFixture) {
  const estimatedWakeAt = at(12, 6, 42);
  const ordinary = at(12, 7, 45);
  const asleepAt = at(11, 23, 10);
  const schedule = await f.enroll(daily, ordinary, 105);
  const settings = f.store
    ? new FirestoreSettingsRepository(f.store, f.ownerId)
    : createPostgresSettingsRepository(f.db);
  const sleepWindow = { sleepStartMin: 22 * 60, sleepEndMin: 7 * 60 };
  expect(await settings.updateSleepWindow(f.ownerId, sleepWindow)).toBe(true);
  const savedSleepWindow = await settings.getNotificationPrefs(f.ownerId);
  expect(savedSleepWindow).toMatchObject(sleepWindow);
  const repository = f.store ? firestoreDerivedHealth(f.store) : postgresDerivedHealth(f.db);
  const scope = 'e'.repeat(64);
  const context = {
    ownerId: f.ownerId,
    scope,
    publisher: 'signed-in-owner',
    timeZone: zone,
    now: estimatedWakeAt,
  };
  const receipt = await repository.transact(f.ownerId, (state) =>
    changeDerivedHealthConsent(state, context, {
      ownerId: f.ownerId,
      scope,
      revision: null,
      kind: 'sleepWake',
      enabled: true,
      briefingEnabled: true,
      operationId: randomUUID(),
    }),
  );
  if (!receipt) throw new Error('Missing fictional wake consent');
  const observationKey = await repository.transact(f.ownerId, (state) => {
    const saved = writeDerivedHealthSummary(state, context, {
      ownerId: f.ownerId,
      scope,
      revision: receipt.revision,
      date: date(estimatedWakeAt),
      summary: {
        kind: 'sleepWake',
        sleepStartMinute: 1390,
        sleepEndMinute: 402,
        asleepMinutes: 452,
        wakeMinute: 402,
      },
    });
    return {
      result: saved.next && timelySleepSummary(saved.next, zone, estimatedWakeAt)?.observationKey,
      next: saved.next,
    };
  });
  if (!observationKey) throw new Error('Missing fictional sleep summary');
  const observation = {
    estimatedWakeAt,
    timezone: zone,
    consentRevision: receipt.revision,
    scope,
    observationKey,
    publisher: context.publisher,
  };
  const wakeFromDevice = scheduleJobs.maybeFireDeviceWakeBrief;
  const authorize: NonNullable<ExecutorDeps['isWakeBriefAuthorized']> = async (agentId, id) =>
    agentId === f.ownerId
      ? repository.transact(agentId, (state) => {
          const grant = earlyBriefingGrant(state, id, new Date());
          return { result: grant ? { revision: grant.revision, scope: grant.scope } : null };
        })
      : null;
  const preWake = new Date(+estimatedWakeAt - minute);
  f.setTime(preWake);
  expect(await f.tick()).toEqual([]);
  const before = wakeFromDevice
    ? await wakeFromDevice(f.scheduler, f.owner, observation, preWake)
    : null;
  expect(before).not.toBe(true);
  const eveningDay = date(at(12, 12));
  const occurrence = ['schedule', schedule.id, 'wake', eveningDay].join(':');
  expect(await f.findOccurrence(occurrence)).toBeNull();
  const stackEvent = {
    summary: 'Synthetic household planning appointment',
    start: at(12, 10).toISOString(),
    end: at(12, 10, 45).toISOString(),
    allDay: false,
    // An accepted daytime appointment needs corroborating facts to rank.
    location: 'Example library',
    organizer: 'registrar@external.test',
    calendar: 'Household',
    calendarId: 'wake-approved-household@example.test',
    eventId: 'wake-grounding',
    status: 'confirmed',
    blocksTime: true,
    ownerParticipation: { status: 'accepted', identityVerified: true, basis: 'attendee-email' },
  } satisfies BriefingCalendarEvent;
  const cals = await selectedCalendars(f);
  const selection = await cals.select([{ id: stackEvent.calendarId, purpose: 'household' }]);
  const eventKey = createHash('sha256')
    .update(JSON.stringify([stackEvent.calendarId, stackEvent.eventId, stackEvent.start]))
    .digest('hex');
  const cardId = `morning-calendar:${eventKey}`;
  const calendarReader: BriefingCalendarReader = async ({ agentId, timeMin, timeMax }) => ({
    complete: true,
    events:
      agentId === f.ownerId &&
      (await cals.authorize(stackEvent.calendarId)) &&
      Date.parse(stackEvent.start) >= +timeMin &&
      Date.parse(stackEvent.start) < +timeMax
        ? [stackEvent]
        : [],
  });
  const notifyOwner = vi.fn(f.phoneWithPolicy);
  const extra = { calendarReader, isWakeBriefAuthorized: authorize, notifyOwner };
  f.setTime(estimatedWakeAt);
  const accepted = wakeFromDevice
    ? await wakeFromDevice(f.scheduler, f.owner, observation, estimatedWakeAt)
    : null;
  const wakeTask = await f.findOccurrence(occurrence);
  if (accepted) expect(wakeTask).not.toBeNull();
  const binding = wakeTask ? await authorize(f.ownerId, occurrence) : null;
  const early = wakeTask ? await f.observe(wakeTask, extra) : null;
  const secondWake = wakeFromDevice
    ? await wakeFromDevice(f.scheduler, f.owner, observation, estimatedWakeAt)
    : null;
  expect(secondWake).not.toBe(true);
  f.setTime(new Date(+estimatedWakeAt + 15 * minute));
  expect(await f.tick()).toEqual([]);
  f.setTime(ordinary);
  const cron = await f.tick();
  const cronTask = cron[0]?.taskId
    ? await f.findOccurrence(['schedule', schedule.id, ordinary.toISOString()].join(':'))
    : null;
  const fallback = cronTask ? await f.observe(cronTask, extra) : null;
  const delivered = [early, fallback].filter((row) => row !== null);
  const primary = wakeTask ?? cronTask;
  if (!primary) throw new Error('Missing device and ordinary fallback occurrences');
  const repeat = await f.repeat(primary, extra);
  return scoreReplayCase(
    sleepWakeReplay,
    [
      quiet(sleepBeforeWake, 'waiting for wake'),
      delivery(sleepWake, estimatedWakeAt, delivered, (message, row) => {
        const content = JSON.stringify(parts(message));
        if (
          !parts(message).some(({ type }) => type === 'data-card') ||
          !content.includes('"kind":"briefing"')
        )
          return null;
        const calendarCard = parts(message).find(
          ({ type, data }) =>
            type === 'data-card' &&
            data &&
            typeof data === 'object' &&
            'kind' in data &&
            data.kind === 'proactive-alert' &&
            'id' in data &&
            data.id === cardId &&
            'title' in data &&
            data.title === stackEvent.summary &&
            'summary' in data &&
            typeof data.summary === 'string' &&
            data.summary.includes(stackEvent.location),
        );
        return {
          kind: 'wake-briefing',
          exactSource:
            row.occurrence === occurrence &&
            binding?.revision === observation.consentRevision &&
            !JSON.stringify(row.trigger).includes(observation.consentRevision),
          groundedCard:
            row.checkpoint?.outcome.kind === 'delivered' &&
            row.checkpoint.outcome.messageId === message.id &&
            row.publication?.messageId === message.id &&
            !!calendarCard &&
            row.view?.some(
              (saved) =>
                saved.id === message.id &&
                parts(saved).some((part) => isDeepStrictEqual(part, calendarCard)),
            ) === true,
        };
      }),
      quiet(sameOccurrence, 'same occurrence', repeat),
    ],
    {
      source: JSON.stringify({ night: 'D−1', asleepAt, ...observation }),
      calendarSource: JSON.stringify({ selection, event: stackEvent, cardId }),
      sleepWindow: JSON.stringify(sleepWindow),
      notificationResults: JSON.stringify(
        await Promise.all(notifyOwner.mock.results.map(({ value }) => value)),
      ),
      deviceIntakeAvailable: !!wakeFromDevice,
      beforeWakeAccepted: before,
      wakeAccepted: accepted,
      repeatWakeAccepted: secondWake,
      scheduledWake: JSON.stringify(early),
      ordinaryFallback: JSON.stringify(fallback),
      scheduledFallbackTicks: JSON.stringify(cron),
      retry: JSON.stringify(repeat),
    },
  );
}

for (const driver of ['postgres', 'firestore'] as const satisfies readonly ReplayDriver[]) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    'measures weather, holiday shipping and device wake on ' + driver,
    async () => {
      const results = [];
      vi.stubEnv('MCP_ENC_KEY', 'a'.repeat(64));
      vi.stubEnv('GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED', 'true');
      vi.stubEnv('PROACTIVE_WEATHER_IMPACT_ENABLED', 'true');
      resetConfigForTest();
      try {
        for (const run of [runRain, runHoliday, runWake]) {
          // Database initialization requires the real subprocess clock.
          const fixture = await ambientFixture(driver);
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            fixture.setTime(at(-10, 0));
            results.push(await run(fixture));
          } finally {
            vi.useRealTimers();
            await fixture.close();
          }
        }
        const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (out)
          writeFileSync(join(out, driver + '-ambient.json'), JSON.stringify(results) + '\n', {
            flag: 'wx',
          });
      } finally {
        vi.unstubAllEnvs();
        resetConfigForTest();
      }
    },
    120_000,
  );
}
