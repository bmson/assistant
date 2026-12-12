import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  CalendarDigestAuthority,
  CalendarDigestRepository,
} from './calendar-change-digest.js';

export const GOOGLE_CALENDAR_READ_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
export const GOOGLE_CALENDAR_WRITE_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
export const googleCalendarFlowOutcome = z.enum([
  'pending',
  'processing',
  'connected',
  'denied',
  'cancelled',
  'expired',
  'invalid_grant',
  'invalid_identity',
  'missing_scope',
  'provider_unavailable',
  'superseded',
]);
export type GoogleCalendarFlowOutcome = z.infer<typeof googleCalendarFlowOutcome>;
const instant = z.string().datetime({ offset: true });
const account = z.object({ subject: z.string().min(1), email: z.string().email() }).strict();
export const householdCalendarPurpose = z.enum([
  'household',
  'work_free_busy',
  'ignore',
  'school',
  'activity',
  'holidays',
  'on_call',
  'on_call_review_required',
]);
export function isOnCallCalendarPurpose(purpose: string) {
  return purpose === 'on_call' || purpose === 'on_call_review_required';
}
const householdContactId = z.string().trim().min(1).max(512);
export const householdRole = z.enum([
  'owner',
  'spouse',
  'child',
  'parent',
  'relative',
  'caregiver',
]);
export const householdDriverChoice = z
  .object({
    subjectId: householdContactId,
    driverId: householdContactId,
  })
  .strict()
  .refine(({ subjectId, driverId }) => subjectId !== driverId);
const householdRoles = z
  .array(z.object({ contactId: householdContactId, role: householdRole }).strict())
  .max(50)
  .refine((roles) => new Set(roles.map(({ contactId }) => contactId)).size === roles.length);
export type HouseholdRole = z.infer<typeof householdRole>;

function calendarChoices<T extends z.ZodType<string>>(purpose: T) {
  const contactIds = z
    .array(z.string().trim().min(1).max(512))
    .max(12)
    .refine((ids) => new Set(ids).size === ids.length);
  return z
    .array(
      z
        .object({
          id: z.string().min(1).max(512),
          purpose,
          usualDriver: householdDriverChoice.nullable().optional(),
          subjectContactIds: contactIds.optional(),
          attendeeSubjectContactIds: contactIds.optional(),
          attendeeSubjectIdentities: z
            .array(
              z
                .object({
                  contactId: z.string().trim().min(1).max(512),
                  emails: z
                    .array(z.string().trim().min(3).max(254))
                    .min(1)
                    .max(20)
                    .refine((emails) => new Set(emails).size === emails.length),
                })
                .strict(),
            )
            .max(12)
            .refine((rows) => new Set(rows.map(({ contactId }) => contactId)).size === rows.length)
            .optional(),
        })
        .strict(),
    )
    .max(50)
    .refine((choices) => new Set(choices.map(({ id }) => id)).size === choices.length);
}

interface HouseholdCalendarSource {
  id: string;
  accessRole: string;
  primary: boolean;
  dataOwner?: string;
}

export function isExtendedHouseholdCalendarPurpose(purpose: string) {
  return purpose === 'school' || purpose === 'activity' || purpose === 'holidays';
}

export function canShowHouseholdCalendarDetails(
  entry: HouseholdCalendarSource,
  accountEmail: string,
) {
  return (
    entry.accessRole === 'owner' &&
    (entry.primary || entry.dataOwner?.toLowerCase() === accountEmail.toLowerCase())
  );
}

export function canShowHouseholdCalendarBusy(entry: Pick<HouseholdCalendarSource, 'accessRole'>) {
  return ['owner', 'writer', 'writerWithoutPrivateAccess', 'reader', 'freeBusyReader'].includes(
    entry.accessRole,
  );
}

/** Use the same selection policy in settings preview and the ordinary calendar read. */
export function selectHouseholdCalendarSources<T extends HouseholdCalendarSource>(
  calendars: T[],
  settings: HouseholdCalendarSettings | undefined,
  accountEmail: string,
  supportsExtended: boolean,
) {
  const purposes = new Map(settings?.choices.map(({ id, purpose }) => [id, purpose]));
  return {
    details: calendars.filter((entry) => {
      const purpose = purposes.get(entry.id);
      return (
        (purpose === 'household' ||
          (supportsExtended &&
            purpose !== undefined &&
            isExtendedHouseholdCalendarPurpose(purpose))) &&
        canShowHouseholdCalendarDetails(entry, accountEmail)
      );
    }),
    busy: calendars.filter(
      (entry) => purposes.get(entry.id) === 'work_free_busy' && canShowHouseholdCalendarBusy(entry),
    ),
  };
}

export const householdCalendarChoices = calendarChoices(householdCalendarPurpose);
// Older readers preserve a newer purpose without admitting it through their write schema.
const storedCalendarChoices = calendarChoices(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/));
export const householdCalendarSettings = z
  .object({
    revision: z.string().uuid(),
    choices: householdCalendarChoices,
    choicesConfigured: z.boolean().optional(),
    roles: householdRoles.optional(),
  })
  .strict();
const readableHouseholdCalendarSettings = householdCalendarSettings.extend({
  choices: storedCalendarChoices,
});
export type HouseholdCalendarSettings = z.infer<typeof readableHouseholdCalendarSettings>;
export const googleCalendarConnectionSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    adopted: z.boolean(),
    ownerId: z.string().min(1),
    revision: z.number().int().nonnegative(),
    connection: z
      .object({
        id: z.string().uuid(),
        credentialVersion: z.number().int().nonnegative(),
        accessTokenEncrypted: z.string().nullable(),
        accessTokenExpiresAt: instant.nullable(),
        refreshLease: z.object({ id: z.string().uuid(), expiresAt: instant }).strict().nullable(),
        account,
        refreshTokenEncrypted: z.string().min(1),
        scopes: z.array(z.string()),
        status: z.enum(['connected', 'reconnect_required', 'provider_unavailable']),
        connectedAt: instant,
      })
      .strict()
      .nullable(),
    flow: z
      .object({
        id: z.string().uuid(),
        stateHash: z.string().regex(/^[a-f0-9]{64}$/),
        verifierEncrypted: z.string().nullable(),
        nonce: z.string().min(1),
        expiresAt: instant,
        outcome: googleCalendarFlowOutcome,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((state, ctx) => {
    if (state.connection?.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE) && state.version !== 2)
      ctx.addIssue({
        code: 'custom',
        message: 'Calendar event-write credentials require connection contract version 2',
      });
  });
export type GoogleCalendarConnectionState = z.infer<typeof googleCalendarConnectionSchema> & {
  household?: HouseholdCalendarSettings;
};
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

// Storage consumed by B2 schema-143. Keep this shape aligned with its strict decoder.
export const storedHouseholdCalendarSettings = z
  .object({
    connectionId: z.string().uuid(),
    revision: z.string().uuid(),
    choices: z
      .array(
        z
          .object({
            id: z.string().min(1).max(512),
            purpose: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
          })
          .strict(),
      )
      .max(50)
      .refine((choices) => new Set(choices.map(({ id }) => id)).size === choices.length),
  })
  .strict();

export function readHouseholdCalendarSettings(value: unknown, connectionId?: string) {
  if (value == null || !connectionId) return undefined;
  const { connectionId: savedConnectionId, ...settings } =
    storedHouseholdCalendarSettings.parse(value);
  return savedConnectionId === connectionId ? settings : undefined;
}

export function householdCalendarChoicesAfterRestore(value: unknown) {
  const settings = storedHouseholdCalendarSettings.parse(value);
  if (!settings.choices.some(({ purpose }) => purpose === 'on_call')) return undefined;
  return {
    ...settings,
    choices: settings.choices.map((choice) =>
      choice.purpose === 'on_call' ? { ...choice, purpose: 'on_call_review_required' } : choice,
    ),
  };
}

const extensionRule = storedCalendarChoices.element.omit({ purpose: true });
export const householdAttributionSettings = z
  .object({
    version: z.literal(1),
    ownerId: z.string().min(1),
    connectionId: z.string().uuid(),
    selectionRevision: z.string().uuid().nullable(),
    revision: z.string().uuid(),
    state: z.enum(['active', 'review_required']),
    roles: householdRoles.optional(),
    rules: z
      .array(extensionRule)
      .max(50)
      .refine((choices) => new Set(choices.map(({ id }) => id)).size === choices.length),
  })
  .strict();

export function withHouseholdAttribution(
  base: GoogleCalendarConnectionState,
  raw: unknown,
): GoogleCalendarConnectionState {
  const parsed = householdAttributionSettings.safeParse(raw);
  if (!parsed.success) return base;
  const extension = parsed.data;
  if (
    extension.state !== 'active' ||
    extension.ownerId !== base.ownerId ||
    base.connection?.id !== extension.connectionId ||
    (base.household?.revision ?? null) !== extension.selectionRevision
  )
    return base;
  const rules = new Map(extension.rules.map((rule) => [rule.id, rule]));
  return {
    ...base,
    household: {
      revision: extension.revision,
      choicesConfigured: Boolean(base.household),
      roles: extension.roles,
      choices: (base.household?.choices ?? []).map((choice) => {
        const rule = rules.get(choice.id);
        return rule &&
          choice.purpose !== 'ignore' &&
          choice.purpose !== 'work_free_busy' &&
          !isOnCallCalendarPurpose(choice.purpose)
          ? { ...choice, ...rule }
          : choice;
      }),
    },
  };
}

/** Return null for the base write when the classifications are unchanged. */
export function splitHouseholdAttribution(
  base: GoogleCalendarConnectionState,
  next: HouseholdCalendarSettings,
) {
  if (!base.connection) throw new Error('Household Calendar disconnected');
  const choices = next.choices.map(({ id, purpose }) => ({ id, purpose }));
  const prior = new Map(base.household?.choices.map(({ id, purpose }) => [id, purpose]));
  const unchanged =
    next.choicesConfigured === false ||
    (base.household !== undefined &&
      prior.size === choices.length &&
      choices.every(({ id, purpose }) => prior.get(id) === purpose));
  const selection = unchanged
    ? null
    : storedHouseholdCalendarSettings.parse({
        connectionId: base.connection.id,
        revision: randomUUID(),
        choices,
      });
  const attribution = householdAttributionSettings.parse({
    version: 1,
    ownerId: base.ownerId,
    connectionId: base.connection.id,
    selectionRevision: selection?.revision ?? base.household?.revision ?? null,
    revision: next.revision,
    state: 'active',
    roles: next.roles,
    rules: next.choices.flatMap(({ purpose, ...rule }) =>
      purpose !== 'ignore' &&
      purpose !== 'work_free_busy' &&
      !isOnCallCalendarPurpose(purpose) &&
      Object.keys(rule).length > 1
        ? [rule]
        : [],
    ),
  });
  return { selection, attribution };
}

export function householdAttributionAfterRestore(raw: unknown, ownerId: string) {
  const settings = householdAttributionSettings.parse(raw);
  if (settings.ownerId !== ownerId) throw new Error('Household attribution owner mismatch');
  return { ...settings, state: 'review_required' as const };
}

// Only explicitly selected personal detail calendars are eligible. Household
// grants for an agenda or briefing do not authorize unattended digest storage.
export function calendarDigestAuthority(
  state: GoogleCalendarConnectionState | null,
): CalendarDigestAuthority | null {
  const connection = state?.connection;
  const selection = state?.household;
  if (
    connection?.status !== 'connected' ||
    !selection ||
    !connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE)
  )
    return null;
  return {
    sourceId: connection.id,
    selectionRevision: selection.revision,
    calendarIds: selection.choices
      .filter(({ purpose }) => ['household', 'school', 'activity', 'holidays'].includes(purpose))
      .map(({ id }) => id)
      .sort(),
  };
}

export type GoogleCalendarPendingFlow = NonNullable<GoogleCalendarConnectionState['flow']>;
export type GoogleCalendarCredential = NonNullable<GoogleCalendarConnectionState['connection']>;
export interface GoogleCalendarConnectionStorage {
  read(ownerId: string): Promise<GoogleCalendarConnectionState | null>;
  /** Serializes all changes, including creation, for this owner. */
  update<T>(
    ownerId: string,
    change: (state: GoogleCalendarConnectionState) => {
      state: GoogleCalendarConnectionState;
      result: T;
    },
  ): Promise<T>;
  readHousehold?(ownerId: string): Promise<GoogleCalendarConnectionState | null>;
  updateHousehold?<T>(
    ownerId: string,
    change: (state: GoogleCalendarConnectionState) => {
      state: GoogleCalendarConnectionState;
      result: T;
    },
  ): Promise<T>;
}
export type GoogleCalendarRefreshClaim =
  | { kind: 'ready'; credential: GoogleCalendarCredential }
  | { kind: 'claimed'; credential: GoogleCalendarCredential }
  | { kind: 'wait' }
  | { kind: 'disconnected' };
export interface GoogleCalendarConnectionRepository extends Partial<CalendarDigestRepository> {
  get(ownerId: string): Promise<GoogleCalendarConnectionState | null>;
  getHousehold?(ownerId: string): Promise<GoogleCalendarConnectionState | null>;
  saveHousehold(
    ownerId: string,
    connectionId: string,
    expectedRevision: string | null,
    settings: HouseholdCalendarSettings,
    attribution?: boolean,
  ): Promise<boolean>;
  clearOnCall?(
    ownerId: string,
    connectionId: string,
    revision: string,
    next: string,
  ): Promise<boolean>;
  clearHouseholdBindings?(
    ownerId: string,
    connectionId: string,
    expectedRevision: string,
    nextRevision: string,
    calendarIds: string[],
    driverOnly?: boolean,
  ): Promise<boolean>;
  saveHouseholdRole?(
    ownerId: string,
    connectionId: string,
    expectedRevision: string | null,
    nextRevision: string,
    contactId: string,
    role: HouseholdRole | null,
  ): Promise<boolean>;
  begin(
    ownerId: string,
    flow: GoogleCalendarPendingFlow,
    expectedConnectionId?: string,
  ): Promise<void>;
  consume(
    ownerId: string,
    flowId: string,
    stateHash: string,
    now: Date,
  ): Promise<{ flow: GoogleCalendarPendingFlow; revision: number } | null>;
  finish(
    ownerId: string,
    flowId: string,
    revision: number,
    outcome: GoogleCalendarFlowOutcome,
    credential: GoogleCalendarCredential | null,
    now: Date,
    expectedConnectionId?: string,
  ): Promise<boolean>;
  disconnect(ownerId: string): Promise<void>;
  cancel(ownerId: string, flowId: string): Promise<boolean>;
  acquireRefresh(
    ownerId: string,
    generation: string,
    leaseId: string,
    now: Date,
    force: boolean,
    rejectedAccessTokenEncrypted?: string,
  ): Promise<GoogleCalendarRefreshClaim>;
  completeRefresh(
    ownerId: string,
    generation: string,
    leaseId: string,
    credentialVersion: number,
    credential: GoogleCalendarCredential,
  ): Promise<boolean>;
  /** Same connection/version only; rejects active refresh leases and advances credentialVersion. */
  updateCredential(
    ownerId: string,
    revision: number,
    credential: GoogleCalendarCredential,
  ): Promise<boolean>;
}
export function emptyGoogleCalendarConnection(ownerId: string): GoogleCalendarConnectionState {
  return { version: 1, adopted: false, ownerId, revision: 0, connection: null, flow: null };
}
export function parseGoogleCalendarConnection(
  value: unknown,
  ownerId: string,
): GoogleCalendarConnectionState {
  const row = googleCalendarConnectionSchema.parse(value);
  if (row.ownerId !== ownerId) throw new Error('Google Calendar owner mismatch');
  return row;
}
/** Shared transactional rules keep both stores' expiry/replay/revision behavior identical. */
export function createGoogleCalendarConnectionRepository(
  storage: GoogleCalendarConnectionStorage,
): GoogleCalendarConnectionRepository {
  const updateHousehold = <T>(
    ownerId: string,
    change: (state: GoogleCalendarConnectionState) => {
      state: GoogleCalendarConnectionState;
      result: T;
    },
  ) => {
    if (!storage.updateHousehold) throw new Error('Household attribution storage unavailable');
    return storage.updateHousehold(ownerId, change);
  };
  return {
    getHousehold: (ownerId) =>
      storage.readHousehold ? storage.readHousehold(ownerId) : storage.read(ownerId),
    get: (ownerId) => storage.read(ownerId),
    saveHousehold: (ownerId, connectionId, expectedRevision, settings, attribution = false) =>
      (attribution ? updateHousehold : storage.update.bind(storage))(ownerId, (s) => {
        if (
          s.connection?.id !== connectionId ||
          s.connection.status !== 'connected' ||
          (s.household?.revision ?? null) !== expectedRevision ||
          (s.household && !householdCalendarChoices.safeParse(s.household.choices).success)
        )
          return { state: s, result: false };
        const validated = householdCalendarSettings.parse(settings);
        const household = attribution
          ? validated
          : {
              revision: validated.revision,
              choices: validated.choices.map(({ id, purpose }) => ({ id, purpose })),
            };
        return { state: { ...s, household }, result: true };
      }),
    clearOnCall: (ownerId, connectionId, revision, next) =>
      updateHousehold(ownerId, (state) => {
        const settings = state.household;
        if (
          state.ownerId !== ownerId ||
          state.connection?.id !== connectionId ||
          settings?.revision !== revision ||
          !settings.choices.some(({ purpose }) => isOnCallCalendarPurpose(purpose))
        )
          return { state, result: false };
        const choices = settings.choices.map(({ id, purpose, ...bindings }) =>
          isOnCallCalendarPurpose(purpose)
            ? { id, purpose: 'ignore' }
            : { id, purpose, ...bindings },
        );
        return {
          state: { ...state, household: { ...settings, revision: next, choices } },
          result: true,
        };
      }),
    clearHouseholdBindings: (
      ownerId,
      connectionId,
      expectedRevision,
      nextRevision,
      calendarIds,
      driverOnly,
    ) =>
      updateHousehold(ownerId, (state) => {
        const settings = state.household;
        const chosen = new Set(calendarIds);
        if (
          state.connection?.id !== connectionId ||
          settings?.revision !== expectedRevision ||
          !calendarIds.every((id) => settings.choices.some((choice) => choice.id === id))
        )
          return { state, result: false };
        const choices = settings.choices.map((choice) =>
          chosen.has(choice.id)
            ? driverOnly
              ? { ...choice, usualDriver: null }
              : { id: choice.id, purpose: choice.purpose }
            : choice,
        );
        return {
          state: { ...state, household: { ...settings, choices, revision: nextRevision } },
          result: true,
        };
      }),
    saveHouseholdRole: (ownerId, connectionId, expectedRevision, nextRevision, contactId, role) =>
      updateHousehold(ownerId, (state) => {
        const current = state.household;
        if (
          state.connection?.id !== connectionId ||
          (current?.revision ?? null) !== expectedRevision
        )
          return { state, result: false };
        const roles = (current?.roles ?? []).filter((entry) => entry.contactId !== contactId);
        if (role) roles.push({ contactId, role });
        if (!householdRoles.safeParse(roles).success) return { state, result: false };
        const changed =
          role !== (current?.roles?.find((entry) => entry.contactId === contactId)?.role ?? null);
        const choices = (current?.choices ?? []).map((choice) =>
          changed &&
          (choice.usualDriver?.subjectId === contactId ||
            choice.usualDriver?.driverId === contactId)
            ? { ...choice, usualDriver: null }
            : choice,
        );
        return {
          state: {
            ...state,
            household: {
              ...current,
              choicesConfigured: current ? (current.choicesConfigured ?? true) : false,
              revision: nextRevision,
              choices,
              roles,
            },
          },
          result: true,
        };
      }),
    begin: (ownerId, flow, expectedConnectionId) =>
      storage.update(ownerId, (s) => {
        if (
          expectedConnectionId !== undefined &&
          (s.connection?.id !== expectedConnectionId || s.connection.status !== 'connected')
        )
          throw new Error('Calendar connection changed before access upgrade');
        return { state: { ...s, revision: s.revision + 1, flow }, result: undefined };
      }),
    consume: (ownerId, flowId, stateHash, now) =>
      storage.update(ownerId, (s) => {
        const f = s.flow;
        if (!f || f.id !== flowId || f.stateHash !== stateHash || f.outcome !== 'pending')
          return { state: s, result: null };
        if (Date.parse(f.expiresAt) <= now.getTime())
          return {
            state: { ...s, flow: { ...f, verifierEncrypted: null, outcome: 'expired' } },
            result: null,
          };
        return {
          state: { ...s, flow: { ...f, verifierEncrypted: null, outcome: 'processing' } },
          result: { flow: f, revision: s.revision },
        };
      }),
    finish: (ownerId, flowId, revision, outcome, credential, now, expectedConnectionId) =>
      storage.update(ownerId, (s) => {
        if (s.revision !== revision || s.flow?.id !== flowId || s.flow.outcome !== 'processing')
          return { state: s, result: false };
        if (
          credential &&
          s.connection &&
          credential.account.subject !== s.connection.account.subject
        )
          return { state: s, result: false };
        if (
          credential &&
          expectedConnectionId !== undefined &&
          (!s.connection ||
            s.connection.id !== expectedConnectionId ||
            credential.id !== s.connection.id ||
            !credential.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE))
        )
          return { state: s, result: false };
        const expired = Date.parse(s.flow.expiresAt) <= now.getTime();
        return {
          state: {
            ...s,
            revision: s.revision + 1,
            adopted: s.adopted || (!expired && credential !== null),
            version:
              !expired && credential?.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE) ? 2 : s.version,
            connection:
              !expired && credential
                ? {
                    ...credential,
                    refreshLease: null,
                    credentialVersion:
                      s.connection?.id === credential.id
                        ? s.connection.credentialVersion + 1
                        : credential.credentialVersion,
                  }
                : s.connection,
            flow: { ...s.flow, verifierEncrypted: null, outcome: expired ? 'expired' : outcome },
          },
          result: !expired,
        };
      }),
    disconnect: (ownerId) =>
      storage.update(ownerId, ({ household: _household, ...s }) => ({
        state: {
          ...s,
          revision: s.revision + 1,
          connection: null,
          flow: s.flow ? { ...s.flow, verifierEncrypted: null, outcome: 'superseded' } : null,
        },
        result: undefined,
      })),
    cancel: (ownerId, flowId) =>
      storage.update(ownerId, (s) => {
        if (s.flow?.id !== flowId || !['pending', 'processing'].includes(s.flow.outcome))
          return { state: s, result: false };
        return {
          state: {
            ...s,
            revision: s.revision + 1,
            flow: { ...s.flow, verifierEncrypted: null, outcome: 'cancelled' },
          },
          result: true,
        };
      }),
    acquireRefresh: (ownerId, generation, leaseId, now, force, rejectedAccessTokenEncrypted) =>
      storage.update<GoogleCalendarRefreshClaim>(ownerId, (s) => {
        const c = s.connection;
        if (!c || c.id !== generation || c.status === 'reconnect_required')
          return { state: s, result: { kind: 'disconnected' as const } };
        const cached =
          c.accessTokenEncrypted &&
          c.accessTokenExpiresAt &&
          Date.parse(c.accessTokenExpiresAt) > now.getTime() + 60_000;
        if (
          cached &&
          (!force ||
            (rejectedAccessTokenEncrypted !== undefined &&
              rejectedAccessTokenEncrypted !== c.accessTokenEncrypted))
        )
          return { state: s, result: { kind: 'ready' as const, credential: c } };
        if (c.refreshLease && Date.parse(c.refreshLease.expiresAt) > now.getTime())
          return { state: s, result: { kind: 'wait' as const } };
        const credential = {
          ...c,
          refreshLease: { id: leaseId, expiresAt: new Date(now.getTime() + 60_000).toISOString() },
        };
        return {
          state: { ...s, connection: credential },
          result: { kind: 'claimed' as const, credential },
        };
      }),
    completeRefresh: (ownerId, generation, leaseId, credentialVersion, credential) =>
      storage.update(ownerId, (s) => {
        const c = s.connection;
        if (
          !c ||
          c.id !== generation ||
          c.refreshLease?.id !== leaseId ||
          c.credentialVersion !== credentialVersion
        )
          return { state: s, result: false };
        return {
          state: {
            ...s,
            connection: {
              ...credential,
              refreshLease: null,
              credentialVersion: c.credentialVersion + 1,
            },
          },
          result: true,
        };
      }),
    updateCredential: (ownerId, revision, credential) =>
      storage.update(ownerId, (s) => {
        if (
          s.revision !== revision ||
          !s.connection ||
          s.connection.refreshLease !== null ||
          s.connection.id !== credential.id ||
          s.connection.credentialVersion !== credential.credentialVersion ||
          s.connection.account.subject !== credential.account.subject
        )
          return { state: s, result: false };
        return {
          state: {
            ...s,
            connection: { ...credential, credentialVersion: s.connection.credentialVersion + 1 },
          },
          result: true,
        };
      }),
  };
}

/** Portable consent/refresh credentials survive; callback and token execution state does not. */
export function googleCalendarConnectionAfterMigration(
  value: unknown,
  ownerId: string,
): GoogleCalendarConnectionState {
  const state = parseGoogleCalendarConnection(value, ownerId);
  return {
    ...state,
    revision: state.revision + 1,
    connection: state.connection
      ? {
          ...state.connection,
          credentialVersion: state.connection.credentialVersion + 1,
          accessTokenEncrypted: null,
          accessTokenExpiresAt: null,
          refreshLease: null,
        }
      : null,
    flow: state.flow
      ? {
          ...state.flow,
          verifierEncrypted: null,
          outcome: ['pending', 'processing'].includes(state.flow.outcome)
            ? 'superseded'
            : state.flow.outcome,
        }
      : null,
  };
}
