import { randomUUID } from 'node:crypto';
import {
  type CalendarRosterContact,
  calendarSourceSubject,
  calendarSubjectLabel,
  canConfirmHouseholdRole,
  canShowHouseholdCalendarBusy as canShowBusy,
  canShowHouseholdCalendarDetails as canShowDetails,
  eligibleCalendarDriver,
  type GoogleCalendarConnectionRepository,
  type GoogleCalendarConnectionState,
  type HouseholdCalendarSettings,
  householdAttendeeEmails,
  householdCalendarChoices,
  householdCalendarContacts,
  householdCalendarPurpose,
  householdRole,
  isExtendedHouseholdCalendarPurpose as isExtendedPurpose,
  isOnCallCalendarPurpose,
  resolveCalendarUsualDriver,
  selectHouseholdCalendarSources,
} from '@assistant/persistence';
import { z } from 'zod';

export const householdCalendarSave = z
  .object({
    connectionId: z.string().uuid(),
    revision: z
      .string()
      .uuid()
      .nullish()
      .transform((value) => value ?? null),
    choices: householdCalendarChoices,
  })
  .strict();
export const householdCalendarSaveRole = z
  .object({
    connectionId: z.string().uuid(),
    revision: z.string().uuid().nullable(),
    contactId: z.string().trim().min(1).max(512),
    role: householdRole.nullable(),
  })
  .strict();

export const householdCalendarClearBindings = z
  .object({
    connectionId: z.string().uuid(),
    revision: z.string().uuid(),
    driverOnly: z.literal(true).optional(),
    clearBindingsFor: z
      .array(z.string().min(1).max(512))
      .min(1)
      .max(50)
      .refine((ids) => ids.length === new Set(ids).size),
  })
  .strict();

export const householdCalendarOnCallSave = z
  .object({
    onCallCalendarId: z.string().min(1).max(512).nullable(),
    connectionId: z.string().uuid(),
    revision: z.string().uuid().nullable(),
  })
  .strict();

export const householdCalendarOnCallWindow = z
  .object({
    timeMin: z.iso.datetime({ offset: true }),
    timeMax: z.iso.datetime({ offset: true }),
  })
  .refine(({ timeMin, timeMax }) => {
    const duration = Date.parse(timeMax) - Date.parse(timeMin);
    return duration > 0 && duration <= 170 * 3_600_000;
  });

export const householdCalendarPreview = z
  .object({
    connectionId: z.string().uuid(),
    revision: z.string().uuid().nullable(),
    timeMin: z.string().datetime({ offset: true }),
    timeMax: z.string().datetime({ offset: true }),
  })
  .refine(({ timeMin, timeMax }) => {
    const duration = Date.parse(timeMax) - Date.parse(timeMin);
    return duration > 0 && duration <= 26 * 60 * 60 * 1000;
  });

interface CalendarSource {
  id: string;
  name: string;
  accessRole: string;
  primary: boolean;
  dataOwner?: string;
  timeZone?: string;
}
interface Roster {
  calendars: CalendarSource[];
  complete: boolean;
}
interface PreviewWindow {
  timeMin: string;
  timeMax: string;
}
interface PreviewResult {
  complete: boolean;
  rows: Array<{
    id: string;
    title: string;
    calendar: string;
    start: string;
    end: string;
    allDay: boolean;
    attendeeEmails?: string[];
    subjectLabel?: string;
    usualDriverLabel?: string;
  }>;
}
interface HouseholdCalendarProvider {
  roster(): Promise<Roster>;
  details(
    calendar: CalendarSource,
    window: PreviewWindow,
    includeAttendees?: boolean,
    preserveCivilDates?: boolean,
  ): Promise<PreviewResult>;
  busy(calendars: CalendarSource[], window: PreviewWindow): Promise<PreviewResult>;
  readOnCall?(
    calendarId: string,
    email: string,
    window: PreviewWindow,
    now: Date,
  ): Promise<
    | { state: 'unknown' | 'unsupported' }
    | {
        state: 'ready';
        timeZone: string;
        publishedAt: string;
        expiresAt: string;
        shifts: {
          occurrenceId: string;
          duty: 'primary' | 'secondary';
          start: string;
          end: string;
        }[];
      }
  >;
}

export class HouseholdCalendarConflict extends Error {}

function supportedPurpose(purpose: string, supportsExtended: boolean, supportsOnCall = false) {
  if (isOnCallCalendarPurpose(purpose)) return supportsOnCall;
  return (
    householdCalendarPurpose.safeParse(purpose).success &&
    (supportsExtended || !isExtendedPurpose(purpose))
  );
}

function canSelectOnCall(calendar: CalendarSource, email: string) {
  return (
    !calendar.primary &&
    !['primary', '.', '..'].includes(calendar.id) &&
    canShowDetails(calendar, email)
  );
}

function eligible(
  purpose: string,
  calendar: CalendarSource,
  accountEmail: string,
  supportsExtended: boolean,
  supportsOnCall = false,
) {
  if (!supportedPurpose(purpose, supportsExtended, supportsOnCall)) return false;
  if (isOnCallCalendarPurpose(purpose)) return canSelectOnCall(calendar, accountEmail);
  if (purpose === 'ignore') return true;
  if (purpose === 'work_free_busy') return canShowBusy(calendar);
  return canShowDetails(calendar, accountEmail);
}

function setupView(
  connectionId: string,
  household: HouseholdCalendarSettings | undefined,
  roster: Roster,
  accountEmail: string,
  supportsExtended: boolean,
  extendedPurposesAvailable: boolean,
  contacts?: CalendarRosterContact[],
  supportsDriver = false,
  supportsOnCall = false,
  onCallEnabled = false,
) {
  const choices = new Map(household?.choices.map((choice) => [choice.id, choice]));
  const onCall = household?.choices.find(({ purpose }) => isOnCallCalendarPurpose(purpose));
  const people =
    contacts &&
    householdCalendarContacts(contacts, household?.roles).map((contact) => ({
      id: contact.id,
      name: contact.name,
      emails: householdAttendeeEmails(contact, contacts),
    }));
  const calendars = roster.calendars.map((calendar) => {
    const saved = choices.get(calendar.id);
    const purpose = saved?.purpose;
    const canShowBindings =
      purpose &&
      eligible(purpose, calendar, accountEmail, supportsExtended, supportsOnCall) &&
      purpose !== 'work_free_busy' &&
      !isOnCallCalendarPurpose(purpose) &&
      purpose !== 'ignore';
    return {
      id: calendar.id,
      name: calendar.name,
      canShowDetails: canShowDetails(calendar, accountEmail),
      canShowBusy: canShowBusy(calendar),
      purpose:
        purpose && eligible(purpose, calendar, accountEmail, supportsExtended, supportsOnCall)
          ? isOnCallCalendarPurpose(purpose)
            ? 'on_call'
            : purpose
          : null,
      ...(supportsOnCall &&
      onCallEnabled &&
      canSelectOnCall(calendar, accountEmail) &&
      (!purpose || purpose === 'ignore' || isOnCallCalendarPurpose(purpose))
        ? { canSelectOnCall: true }
        : {}),
      ...(people && saved && canShowBindings
        ? {
            subjectContactIds: saved.subjectContactIds ?? [],
            attendeeSubjectContactIds: [
              ...new Set([
                ...(saved.attendeeSubjectContactIds ?? []),
                ...(saved.attendeeSubjectIdentities ?? []).map(({ contactId }) => contactId),
              ]),
            ],
            attendeeSubjectIdentities: saved.attendeeSubjectIdentities ?? [],
            ...(supportsDriver
              ? {
                  usualDriver: saved.usualDriver ?? null,
                  usualDriverEligible: Boolean(
                    saved.usualDriver &&
                      household &&
                      contacts &&
                      eligibleCalendarDriver(household, contacts, saved.usualDriver),
                  ),
                }
              : {}),
          }
        : {}),
    };
  });
  const available = new Set(
    calendars.filter(({ purpose }) => purpose !== null).map(({ id }) => id),
  );
  const complete =
    roster.complete &&
    (household?.choices.every(
      ({ id, purpose }) =>
        purpose === 'ignore' ||
        (supportsOnCall && isOnCallCalendarPurpose(purpose)) ||
        available.has(id),
    ) ??
      true);
  const unavailableBindings =
    people &&
    (household?.choices ?? []).flatMap((choice) => {
      if (
        (available.has(choice.id) && (complete || !supportsDriver)) ||
        !(
          choice.subjectContactIds?.length ||
          choice.attendeeSubjectContactIds?.length ||
          choice.attendeeSubjectIdentities?.length ||
          (supportsDriver && choice.usualDriver)
        )
      )
        return [];
      return [
        {
          id: choice.id,
          ...(supportsDriver ? { hasUsualDriver: Boolean(choice.usualDriver) } : {}),
          name: roster.calendars.find(({ id }) => id === choice.id)?.name ?? choice.id,
        },
      ];
    });
  return {
    state: complete ? 'ready' : 'incomplete',
    connectionId,
    extendedPurposesAvailable,
    revision: household?.revision ?? null,
    remaining: complete ? calendars.filter(({ purpose }) => purpose === null).length : null,
    calendars,
    ...(supportsOnCall
      ? {
          onCallAvailable: onCallEnabled,
          onCall: onCall
            ? {
                id: onCall.id,
                name: roster.calendars.find(({ id }) => id === onCall.id)?.name ?? onCall.id,
                needsConfirmation:
                  onCall.purpose !== 'on_call' || household?.choicesConfigured !== true,
              }
            : null,
        }
      : {}),
    ...(people ? { accountEmail, people, unavailableBindings } : {}),
    ...(supportsDriver
      ? {
          householdRoles: (household?.roles ?? []).flatMap((entry) => {
            const contact = contacts?.find((contact) => contact.id === entry.contactId);
            return contact && canConfirmHouseholdRole(contact)
              ? [{ ...entry, name: contact.name }]
              : [];
          }),
        }
      : {}),
  };
}

export interface OnCallBinding {
  ownerId: string;
  connectionId: string;
  accountSubject: string;
  revision: string;
  calendarId: string;
}

export function onCallBindingCurrent(
  state: GoogleCalendarConnectionState | null,
  binding: OnCallBinding,
) {
  const sources = state?.household?.choices.filter(({ purpose }) =>
    isOnCallCalendarPurpose(purpose),
  );
  return (
    state?.ownerId === binding.ownerId &&
    state.connection?.id === binding.connectionId &&
    state.connection.account.subject === binding.accountSubject &&
    state.connection.status === 'connected' &&
    state.household?.revision === binding.revision &&
    state.household.choicesConfigured === true &&
    sources?.length === 1 &&
    sources[0]?.id === binding.calendarId &&
    sources[0]?.purpose === 'on_call'
  );
}

/** The private B2 receipt used by Settings and the scheduled owner review. */
export function createGoogleOnCallReader(
  repository: GoogleCalendarConnectionRepository,
  makeProvider: (
    ownerId: string,
    connectionId: string,
    assertCurrent: () => Promise<void>,
  ) => Pick<HouseholdCalendarProvider, 'readOnCall'>,
  onCallEnabled: boolean,
) {
  const readState = (ownerId: string) =>
    repository.getHousehold ? repository.getHousehold(ownerId) : repository.get(ownerId);
  return async function readOnCall(ownerId: string, window: PreviewWindow, now = new Date()) {
    const initial = await readState(ownerId);
    if (initial?.ownerId !== ownerId || !initial.connection || !initial.household)
      return { state: 'off' as const };
    const { connection, household } = initial;
    const sources = household.choices.filter(({ purpose }) => isOnCallCalendarPurpose(purpose));
    const selected = sources[0];
    if (!selected) return { state: 'off' as const };
    if (
      !onCallEnabled ||
      sources.length !== 1 ||
      selected.purpose !== 'on_call' ||
      household.choicesConfigured !== true ||
      connection.status !== 'connected' ||
      ['primary', '.', '..'].includes(selected.id) ||
      !householdCalendarOnCallWindow.safeParse(window).success
    )
      return { state: 'unknown' as const };
    const binding = {
      ownerId,
      connectionId: connection.id,
      accountSubject: connection.account.subject,
      revision: household.revision,
      calendarId: selected.id,
    };
    const assertCurrent = async () => {
      if (!onCallBindingCurrent(await readState(ownerId), binding))
        throw new HouseholdCalendarConflict();
    };
    try {
      const provider = makeProvider(ownerId, connection.id, assertCurrent);
      const readCurrent = async (at: Date) => {
        await assertCurrent();
        const result = await provider.readOnCall?.(
          selected.id,
          connection.account.email,
          window,
          at,
        );
        await assertCurrent();
        return result;
      };
      const result = await readCurrent(now);
      if (result?.state !== 'ready') return { state: result?.state ?? 'unknown' };
      return {
        ...result,
        window,
        binding,
        async stillCurrent(at: Date) {
          if (!(+at >= +now && +at < Date.parse(result.expiresAt))) return false;
          const latest = await readCurrent(at).catch(() => undefined);
          return (
            latest?.state === 'ready' &&
            latest.timeZone === result.timeZone &&
            latest.publishedAt === result.publishedAt &&
            JSON.stringify(latest.shifts) === JSON.stringify(result.shifts)
          );
        },
      };
    } catch {
      return { state: 'unknown' as const };
    }
  };
}

export type GoogleOnCallReader = ReturnType<typeof createGoogleOnCallReader>;

export function createGoogleHouseholdCalendarService(
  repository: GoogleCalendarConnectionRepository,
  makeProvider: (
    ownerId: string,
    connectionId: string,
    assertCurrent: () => Promise<void>,
  ) => HouseholdCalendarProvider,
  extendedPurposesEnabled = false,
  listContacts: (ownerId: string) => Promise<CalendarRosterContact[]> = async () => [],
  ownSourcesOnly = false,
  onCallEnabled = false,
) {
  const readState = (ownerId: string, attribution: boolean) =>
    attribution && repository.getHousehold
      ? repository.getHousehold(ownerId)
      : repository.get(ownerId);

  async function open(
    ownerId: string,
    expected?: { connectionId: string; revision: string | null },
    allowUnavailable = false,
    attribution = false,
    assertSharing?: () => Promise<void>,
  ) {
    const state = await readState(ownerId, attribution);
    const connection = state?.connection;
    if (
      state?.ownerId !== ownerId ||
      !connection ||
      (!allowUnavailable && connection.status === 'reconnect_required')
    )
      throw new Error('Personal Calendar unavailable');
    const connectionId = connection.id;
    const revision = state.household?.revision ?? null;
    if (expected && (expected.connectionId !== connectionId || expected.revision !== revision))
      throw new HouseholdCalendarConflict();
    const assertCurrent = async () => {
      const current = await readState(ownerId, attribution);
      if (
        current?.connection?.id !== connectionId ||
        current.ownerId !== ownerId ||
        current.connection.account.subject !== connection.account.subject ||
        current.connection.status !== 'connected' ||
        (current.household?.revision ?? null) !== revision
      )
        throw new HouseholdCalendarConflict();
      await assertSharing?.();
    };
    const provider = makeProvider(ownerId, connectionId, assertCurrent);
    let roster: Roster;
    try {
      roster = await provider.roster();
      await assertCurrent();
    } catch (error) {
      if (!allowUnavailable) throw error;
      const latest = await readState(ownerId, attribution);
      if (
        latest?.connection?.id !== connectionId ||
        (latest.household?.revision ?? null) !== revision
      )
        throw new HouseholdCalendarConflict();
      roster = { complete: false, calendars: [] };
    }
    return {
      provider,
      roster,
      connectionId,
      accountEmail: connection.account.email,
      household: state.household,
      assertCurrent,
    };
  }

  async function roleSetup(
    ownerId: string,
    expected?: { connectionId: string; revision: string | null },
  ) {
    const state = await readState(ownerId, true);
    const connection = state?.connection;
    if (!connection) throw new HouseholdCalendarConflict();
    const revision = state.household?.revision ?? null;
    if (expected && (connection.id !== expected.connectionId || revision !== expected.revision))
      throw new HouseholdCalendarConflict();
    const contacts = await listContacts(ownerId).catch(() => []);
    return {
      connectionId: connection.id,
      revision,
      accountEmail: connection.account.email,
      roles: state.household?.roles ?? [],
      eligible: contacts
        .filter(canConfirmHouseholdRole)
        .map(({ id, trust }) => ({ id, isOwner: trust === 'owner' })),
    };
  }

  return {
    async schoolSources(ownerId: string) {
      const { roster, accountEmail, household, assertCurrent } = await open(ownerId);
      if (!roster.complete) return [];
      const selected = new Set(
        household?.choices.filter(({ purpose }) => purpose === 'school').map(({ id }) => id),
      );
      await assertCurrent();
      return roster.calendars
        .filter((calendar) => selected.has(calendar.id) && canShowDetails(calendar, accountEmail))
        .map(({ id, name }) => ({ id, name }));
    },
    roleSetup,
    async saveRole(ownerId: string, input: z.infer<typeof householdCalendarSaveRole>) {
      const setup = await roleSetup(ownerId, input);
      const target = setup.eligible.find(({ id }) => id === input.contactId);
      if (
        input.role
          ? !target || target.isOwner !== (input.role === 'owner')
          : !setup.roles.some(({ contactId }) => contactId === input.contactId)
      )
        throw new HouseholdCalendarConflict();
      const revision = randomUUID();
      if (
        !(await repository.saveHouseholdRole?.(
          ownerId,
          input.connectionId,
          input.revision,
          revision,
          input.contactId,
          input.role,
        ))
      )
        throw new HouseholdCalendarConflict();
      return roleSetup(ownerId, { ...input, revision });
    },
    async setup(
      ownerId: string,
      supportsExtended = false,
      supportsBindings = false,
      supportsDriver = false,
      supportsOnCall = false,
    ) {
      const current = await open(ownerId, undefined, supportsBindings, supportsBindings);
      const contacts = supportsBindings ? await listContacts(ownerId).catch(() => []) : undefined;
      return setupView(
        current.connectionId,
        current.household,
        current.roster,
        current.accountEmail,
        supportsExtended,
        supportsExtended && extendedPurposesEnabled,
        contacts,
        supportsDriver,
        supportsOnCall,
        onCallEnabled,
      );
    },
    async saveOnCall(ownerId: string, input: z.infer<typeof householdCalendarOnCallSave>) {
      const id = input.onCallCalendarId;
      const revision = randomUUID();
      if (id === null) {
        if (
          !input.revision ||
          !(await repository.clearOnCall?.(ownerId, input.connectionId, input.revision, revision))
        )
          throw new HouseholdCalendarConflict();
      } else {
        if (!onCallEnabled) throw new HouseholdCalendarConflict();
        const current = await open(ownerId, input, false, true);
        const source = current.roster.calendars.find((entry) => entry.id === id);
        const choices = current.household?.choices ?? [];
        const saved = choices.find((choice) => choice.id === id);
        if (
          !current.roster.complete ||
          !source ||
          !canSelectOnCall(source, current.accountEmail) ||
          (saved && saved.purpose !== 'ignore' && !isOnCallCalendarPurpose(saved.purpose)) ||
          choices.some((choice) => isOnCallCalendarPurpose(choice.purpose) && choice.id !== id)
        )
          throw new HouseholdCalendarConflict();
        await current.assertCurrent();
        if (
          !(await repository.saveHousehold(
            ownerId,
            input.connectionId,
            input.revision,
            {
              ...current.household,
              choicesConfigured: true,
              revision,
              choices: [
                ...choices.filter((choice) => choice.id !== id),
                { id, purpose: 'on_call' },
              ],
            },
            true,
          ))
        )
          throw new HouseholdCalendarConflict();
      }
      const verified = await readState(ownerId, true);
      if (
        verified?.ownerId !== ownerId ||
        verified.connection?.id !== input.connectionId ||
        verified.household?.revision !== revision
      )
        throw new HouseholdCalendarConflict();
      return { revision };
    },
    readOnCall: createGoogleOnCallReader(repository, makeProvider, onCallEnabled),
    async save(
      ownerId: string,
      input: z.infer<typeof householdCalendarSave>,
      supportsExtended = false,
      supportsBindings = false,
      supportsDriver = false,
      supportsOnCall = false,
    ) {
      const current = await open(ownerId, input, false, supportsBindings);
      if (!current.roster.complete) throw new Error('Household calendar roster incomplete');
      if (
        current.household?.choices.some(
          ({ purpose }) => !supportedPurpose(purpose, supportsExtended, supportsOnCall),
        )
      )
        throw new HouseholdCalendarConflict();
      const rosterById = new Map(
        current.roster.calendars.map((calendar) => [calendar.id, calendar]),
      );
      const prior = new Map(current.household?.choices.map((choice) => [choice.id, choice]));
      const contacts = supportsBindings ? await listContacts(ownerId).catch(() => []) : undefined;
      const rosterContacts = new Map(
        householdCalendarContacts(contacts ?? [], current.household?.roles).map((person) => [
          person.id,
          person,
        ]),
      );
      for (const choice of input.choices) {
        const calendar = rosterById.get(choice.id);
        const wasOnCall = isOnCallCalendarPurpose(prior.get(choice.id)?.purpose ?? '');
        if (isOnCallCalendarPurpose(choice.purpose) || wasOnCall) {
          if (
            !supportsOnCall ||
            !wasOnCall ||
            choice.purpose !== 'on_call' ||
            Object.keys(choice).length !== 2
          )
            throw new HouseholdCalendarConflict();
          continue;
        }
        if (
          choice.usualDriver !== undefined &&
          (!supportsDriver ||
            (choice.usualDriver &&
              (choice.purpose === 'work_free_busy' ||
                choice.purpose === 'ignore' ||
                !current.household ||
                !eligibleCalendarDriver(current.household, contacts ?? [], choice.usualDriver))))
        )
          throw new HouseholdCalendarConflict();
        if (supportsBindings) {
          const previous = prior.get(choice.id);
          const samePurpose = previous?.purpose === choice.purpose;
          if (
            ((choice.subjectContactIds?.length ||
              choice.attendeeSubjectIdentities?.length ||
              choice.attendeeSubjectContactIds?.length) &&
              (choice.purpose === 'work_free_busy' || choice.purpose === 'ignore')) ||
            choice.subjectContactIds?.some(
              (id) =>
                !rosterContacts.has(id) &&
                !(samePurpose && previous?.subjectContactIds?.includes(id)),
            ) ||
            choice.attendeeSubjectContactIds?.some(
              (id) => !(samePurpose && previous?.attendeeSubjectContactIds?.includes(id)),
            ) ||
            choice.attendeeSubjectIdentities?.some(({ contactId, emails }) => {
              if (
                samePurpose &&
                previous?.attendeeSubjectIdentities?.some(
                  (entry) =>
                    entry.contactId === contactId &&
                    entry.emails.length === emails.length &&
                    entry.emails.every((email) => emails.includes(email)),
                )
              )
                return false;
              const person = rosterContacts.get(contactId);
              const current = person ? householdAttendeeEmails(person, contacts ?? []) : [];
              return (
                emails.length !== current.length || emails.some((email) => !current.includes(email))
              );
            })
          )
            throw new HouseholdCalendarConflict();
        } else if (
          choice.subjectContactIds !== undefined ||
          choice.attendeeSubjectContactIds !== undefined ||
          choice.attendeeSubjectIdentities !== undefined
        ) {
          throw new HouseholdCalendarConflict();
        }
        if (
          !calendar ||
          !eligible(choice.purpose, calendar, current.accountEmail, supportsExtended) ||
          (isExtendedPurpose(choice.purpose) &&
            !extendedPurposesEnabled &&
            prior.get(choice.id)?.purpose !== choice.purpose)
        )
          throw new HouseholdCalendarConflict();
      }
      const submitted = new Set(input.choices.map(({ id }) => id));
      const held =
        current.household?.choices.filter(({ id, purpose }) => {
          if (submitted.has(id)) return false;
          const calendar = rosterById.get(id);
          return (
            isOnCallCalendarPurpose(purpose) ||
            !calendar ||
            !eligible(purpose, calendar, current.accountEmail, supportsExtended)
          );
        }) ?? [];
      const choices = input.choices.map((choice) => {
        const saved = prior.get(choice.id);
        if (saved && isOnCallCalendarPurpose(saved.purpose)) return saved;
        if (saved?.purpose !== choice.purpose) return choice;
        const merged = { ...saved, ...choice };
        const changedAttribution = (
          ['subjectContactIds', 'attendeeSubjectContactIds', 'attendeeSubjectIdentities'] as const
        ).some(
          (key) =>
            choice[key] !== undefined && JSON.stringify(choice[key]) !== JSON.stringify(saved[key]),
        );
        if (changedAttribution && choice.usualDriver === undefined && saved.usualDriver)
          merged.usualDriver = null;
        return merged;
      });
      await current.assertCurrent();
      const settings = {
        ...(current.household?.roles ? { roles: current.household.roles } : {}),
        revision: randomUUID(),
        choices: [...choices, ...held],
      };
      if (
        !(await repository.saveHousehold(
          ownerId,
          input.connectionId,
          input.revision,
          settings,
          supportsBindings,
        ))
      )
        throw new HouseholdCalendarConflict();
      const persisted = await readState(ownerId, supportsBindings);
      if (
        persisted?.connection?.id !== input.connectionId ||
        persisted.connection.status !== 'connected' ||
        persisted.household?.revision !== settings.revision
      )
        throw new HouseholdCalendarConflict();
      return setupView(
        input.connectionId,
        persisted.household,
        current.roster,
        current.accountEmail,
        supportsExtended,
        supportsExtended && extendedPurposesEnabled,
        contacts,
        supportsDriver,
        supportsOnCall,
        onCallEnabled,
      );
    },
    async clearBindings(
      ownerId: string,
      input: z.infer<typeof householdCalendarClearBindings>,
      supportsExtended: boolean,
      supportsDriver = false,
    ) {
      const revision = randomUUID();
      if (
        !(await repository.clearHouseholdBindings?.(
          ownerId,
          input.connectionId,
          input.revision,
          revision,
          input.clearBindingsFor,
          input.driverOnly,
        ))
      )
        throw new HouseholdCalendarConflict();
      const current = await open(ownerId, { ...input, revision }, true, true);
      const contacts = await listContacts(ownerId).catch(() => []);
      return setupView(
        current.connectionId,
        current.household,
        current.roster,
        current.accountEmail,
        supportsExtended,
        supportsExtended && extendedPurposesEnabled,
        contacts,
        supportsDriver,
      );
    },
    async personAgenda(ownerId: string, personId: string, window: PreviewWindow) {
      const current = await open(ownerId, undefined, false, true);
      const { details } = selectHouseholdCalendarSources(
        current.roster.calendars,
        current.household,
        current.accountEmail,
        extendedPurposesEnabled,
      );
      if (!current.roster.complete || !details.length) {
        return { state: 'unavailable', events: [] } as const;
      }
      const contacts = await listContacts(ownerId);
      if (
        !householdCalendarContacts(contacts, current.household?.roles).some(
          ({ id }) => id === personId,
        )
      ) {
        return { state: 'unavailable', events: [] } as const;
      }
      const choices = new Map(current.household?.choices.map((choice) => [choice.id, choice]));
      const readable = new Set(details.map(({ id }) => id));
      let complete = [...choices.values()].every(
        ({ id, purpose }) =>
          purpose === 'ignore' || purpose === 'work_free_busy' || readable.has(id),
      );
      let unresolved = false;
      let readSources = 0;
      const events = new Map<string, Omit<PreviewResult['rows'][number], 'attendeeEmails'>>();
      for (const entry of details) {
        const choice = choices.get(entry.id);
        if (!choice) continue;
        try {
          const result = await current.provider.details(
            entry,
            window,
            Boolean(
              choice.attendeeSubjectIdentities?.length || choice.attendeeSubjectContactIds?.length,
            ),
          );
          readSources += 1;
          complete &&= result.complete;
          for (const { attendeeEmails, ...row } of result.rows) {
            if (
              Date.parse(row.start) >= Date.parse(window.timeMax) ||
              Date.parse(row.end) <= Date.parse(window.timeMin)
            )
              continue;
            const subject = calendarSourceSubject({
              title: row.title,
              attendees: attendeeEmails ?? [],
              contacts,
              choice,
              roles: current.household?.roles,
            });
            if (subject.state !== 'attributed') unresolved = true;
            else if (subject.people.some(({ id }) => id === personId)) events.set(row.id, row);
          }
        } catch {
          complete = false;
        }
      }
      await current.assertCurrent();
      // An identity edit can make a previously unique name or attendee ambiguous.
      const currentContacts = await listContacts(ownerId);
      const rosterKey = (rows: CalendarRosterContact[]) =>
        JSON.stringify(
          [...rows]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map(({ id, name, aliases, emails, relationship, identityAuthority, trust }) => [
              id,
              name,
              aliases,
              emails,
              relationship,
              identityAuthority,
              trust,
            ]),
        );
      if (rosterKey(contacts) !== rosterKey(currentContacts)) throw new HouseholdCalendarConflict();
      await current.assertCurrent();
      if (!readSources) return { state: 'unavailable', events: [] } as const;
      return {
        state: complete ? 'complete' : 'partial',
        unresolved,
        events: [...events.values()].sort((a, b) => a.start.localeCompare(b.start)),
      } as const;
    },
    /** Current owner-approved Work windows. The provider only receives exact, verified-owned IDs. */
    async workBusy(
      ownerId: string,
      expected: { connectionId: string; revision: string },
      window: PreviewWindow,
      assertSharing: () => Promise<void>,
    ) {
      const current = await open(ownerId, expected, false, true, assertSharing);
      const ids = new Set(
        current.household?.choices
          .filter(({ purpose }) => purpose === 'work_free_busy')
          .map(({ id }) => id),
      );
      const sources = current.roster.calendars.filter(
        (source) =>
          ids.has(source.id) &&
          canShowDetails(source, current.accountEmail) &&
          (!source.dataOwner ||
            source.dataOwner.toLowerCase() === current.accountEmail.toLowerCase()),
      );
      if (
        !current.roster.complete ||
        !ids.size ||
        sources.length !== ids.size ||
        new Set(sources.map(({ id }) => id)).size !== ids.size
      )
        throw new HouseholdCalendarConflict();
      const busy = await current.provider.busy(sources, window);
      await current.assertCurrent();
      if (!busy.complete) throw new HouseholdCalendarConflict();
      return busy.rows.map(({ start, end }) => ({ start, end }));
    },
    /** Owner-selected Calendar coverage for a civil day, with no account fallback. */
    async selectedDay(
      ownerId: string,
      window: PreviewWindow,
      supportsExtended: boolean,
      attribution: boolean,
    ) {
      const state = await readState(ownerId, attribution);
      const connection = state?.connection;
      if (!connection) return { state: 'not_configured', rows: [] } as const;
      if (connection.status !== 'connected') return { state: 'unavailable', rows: [] } as const;
      const selected = state.household?.choices.filter(({ purpose }) => purpose !== 'ignore') ?? [];
      if (!selected.length) return { state: 'not_configured', rows: [] } as const;
      const current = await open(
        ownerId,
        { connectionId: connection.id, revision: state.household?.revision ?? null },
        false,
        attribution,
      );
      if (!current.roster.complete) return { state: 'unavailable', rows: [] } as const;
      const { details, busy } = selectHouseholdCalendarSources(
        current.roster.calendars,
        current.household,
        current.accountEmail,
        supportsExtended,
      );
      const reads = details.map(
        (calendar) => () => current.provider.details(calendar, window, false, true),
      );
      if (busy.length) reads.push(() => current.provider.busy(busy, window));
      const results: PromiseSettledResult<PreviewResult>[] = [];
      // Keep sibling source reads independent while bounding provider fan-out.
      for (let offset = 0; offset < reads.length; offset += 4) {
        results.push(
          ...(await Promise.allSettled(reads.slice(offset, offset + 4).map((read) => read()))),
        );
      }
      await current.assertCurrent();
      const successful = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      if (!successful.some((result) => result.complete || result.rows.length))
        return { state: 'unavailable', rows: [] } as const;
      const complete =
        details.length + busy.length === selected.length &&
        successful.length === results.length &&
        successful.every((result) => result.complete);
      return {
        state: complete ? ('complete' as const) : ('partial' as const),
        rows: [
          ...new Map(successful.flatMap(({ rows }) => rows).map((row) => [row.id, row])).values(),
        ],
      };
    },
    async preview(
      ownerId: string,
      input: z.infer<typeof householdCalendarPreview>,
      supportsExtended = false,
      supportsBindings = false,
      supportsDriver = false,
      supportsOnCall = false,
    ) {
      const current = await open(ownerId, input, false, supportsBindings);
      if (!current.roster.complete) return { complete: false, rows: [] };
      // The picker still manages readable work calendars for its existing
      // scoped workflows. The preview reads only sources with proven ownership.
      const previewSources = ownSourcesOnly
        ? current.roster.calendars.filter((calendar) =>
            canShowDetails(calendar, current.accountEmail),
          )
        : current.roster.calendars;
      const { details, busy } = selectHouseholdCalendarSources(
        previewSources,
        current.household,
        current.accountEmail,
        supportsExtended,
      );
      const window = { timeMin: input.timeMin, timeMax: input.timeMax };
      const results = [];
      // Bound provider fan-out. Do not request details for Work or any excluded calendar.
      const choices = new Map(current.household?.choices.map((choice) => [choice.id, choice]));
      const readDetails: Array<{
        choice?: HouseholdCalendarSettings['choices'][number];
        result: PreviewResult;
      }> = [];
      for (const entry of details) {
        const choice = choices.get(entry.id);
        const includeAttendees =
          supportsBindings &&
          Boolean(
            choice?.attendeeSubjectIdentities?.length || choice?.attendeeSubjectContactIds?.length,
          );
        readDetails.push({
          choice,
          result: await current.provider.details(entry, window, includeAttendees),
        });
      }
      const contacts = supportsBindings ? await listContacts(ownerId).catch(() => []) : undefined;
      for (const { choice, result } of readDetails) {
        results.push({
          complete: result.complete,
          rows: result.rows.map(({ attendeeEmails, ...row }) => {
            if (!contacts || !choice) return row;
            const subject = calendarSourceSubject({
              title: row.title,
              attendees: attendeeEmails ?? [],
              contacts,
              choice,
              roles: current.household?.roles,
            });
            const preference =
              supportsDriver &&
              current.household &&
              resolveCalendarUsualDriver({
                settings: current.household,
                contacts,
                choice,
                subject,
                connectionId: current.connectionId,
              });
            return {
              ...row,
              subjectLabel: calendarSubjectLabel(subject),
              ...(preference ? { usualDriverLabel: preference.driverLabel } : {}),
            };
          }),
        });
      }
      if (busy.length) results.push(await current.provider.busy(busy, window));
      await current.assertCurrent();
      const included = new Set([...details, ...busy].map(({ id }) => id));
      const complete =
        results.every((result) => result.complete) &&
        (current.household?.choices.every(
          ({ id, purpose }) =>
            purpose === 'ignore' ||
            (supportsOnCall && isOnCallCalendarPurpose(purpose)) ||
            included.has(id),
        ) ??
          true);
      const ordered = results
        .flatMap(({ rows }) => rows)
        .sort((a, b) => a.start.localeCompare(b.start));
      const rows = [...new Map(ordered.map((row) => [row.id, row])).values()];
      return { complete, rows };
    },
  };
}
