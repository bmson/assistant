import type { Config } from '@assistant/config';
import { calendarDisplayProjection } from '@assistant/core/calendar-disclosure';
import {
  evaluateHouseholdConflict,
  householdAgendaEvents,
} from '@assistant/core/household-conflict';
import { appleDirections, mapKitCredentials } from '@assistant/core/maps';
import type { ExecutionPersistence, HouseholdHandoffRepository } from '@assistant/persistence';
import { parseCalendarSubjectAttribution } from '@assistant/persistence/calendar-household-day';
import { fetchHouseholdCalendarBusy } from './calendar.js';
import {
  PersonalCalendarSelectionChanged,
  personalCalendarAccountResolver,
  selectedHouseholdAgendaReader,
} from './personal-calendar-account.js';

type CalendarPort = Pick<
  ExecutionPersistence,
  'googleCalendarConnection' | 'listHouseholdCalendarContacts'
>;

class HouseholdSharingChanged extends Error {}

export function householdHandoffCalendar(config: Config, persistence: CalendarPort) {
  const resolve = personalCalendarAccountResolver(config, persistence);
  const readAgenda = selectedHouseholdAgendaReader(config, persistence);
  return async (agentId: string, timeMin: Date, timeMax: Date) => {
    const account = await resolve?.(agentId);
    const settings = account?.household?.settings;
    if (!account?.connectionId || !settings || !account.assertCalendarSettingsCurrent) return null;
    const agenda = await readAgenda({ agentId, timeMin, timeMax });
    const events = householdAgendaEvents(agenda);
    if (!events) return null;
    const contacts = (await persistence.listHouseholdCalendarContacts?.(agentId)) ?? [];
    const ownedBy = (id: string, role: 'owner' | 'spouse') =>
      contacts.find(
        (entry) =>
          entry.id === id &&
          entry.identityAuthority === 'owner' &&
          settings.roles?.some((item) => item.contactId === id && item.role === role),
      );
    const owners = contacts.filter(
      (person) => person.trust === 'owner' && ownedBy(person.id, 'owner'),
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    const adults = contacts.filter(
      (person) => person.trust !== 'owner' && ownedBy(person.id, 'spouse'),
    );
    const calendars = settings.choices
      .filter(({ purpose }) => purpose === 'work_free_busy')
      .map(({ id }) => id);
    // Use the same occurrence-level privacy boundary for the Settings picker,
    // the driving suggestion and the final recheck of an approved handoff.
    const privacy = calendarDisplayProjection(events);
    const appointments = events.flatMap((event) => {
      if (privacy.isPrivate(event)) return [];
      const attribution = parseCalendarSubjectAttribution(event.subjectAttribution);
      const subject =
        attribution?.state === 'attributed' && attribution.people.length === 1
          ? attribution.people[0]
          : null;
      const destination = event.location?.trim();
      if (
        !subject ||
        !destination ||
        event.allDay ||
        event.status !== 'confirmed' ||
        event.blocksTime === false ||
        !Number.isFinite(Date.parse(event.start)) ||
        Date.parse(event.start) <= +timeMin ||
        !Number.isFinite(Date.parse(event.end)) ||
        Date.parse(event.end) > +timeMax
      )
        return [];
      return [
        {
          title: event.summary,
          subjectLabel: subject.label,
          calendarId: event.calendarId,
          eventId: event.eventId,
          subjectId: subject.id,
          start: event.start,
          end: event.end,
          destination,
        },
      ];
    });
    await account.assertCalendarSettingsCurrent();
    return { agenda, account, settings, owner, adults, calendars, appointments };
  };
}

export function householdHandoffReader(input: {
  config: Config;
  persistence: CalendarPort;
  repository: HouseholdHandoffRepository;
  directions?: Parameters<typeof evaluateHouseholdConflict>[0]['directions'];
}) {
  const calendar = householdHandoffCalendar(input.config, input.persistence);
  return async (agentId: string, timeZone: string, now: Date) => {
    const saved = await input.repository.read(agentId);
    const plan = saved?.plan;
    const sharing = plan?.sharing;
    if (
      !saved ||
      !plan ||
      !sharing ||
      Date.parse(plan.availabilityEnd) <= +now ||
      Date.parse(plan.availabilityStart) > +now + 36 * 3600_000
    )
      return null;
    const result = await calendar(agentId, now, new Date(plan.availabilityEnd));
    const driver = result?.adults.find((person) => person.id === plan.recipientId);
    if (
      !result ||
      !driver ||
      result.owner?.id !== plan.ownerContactId ||
      result.account.connectionId !== plan.connectionId ||
      JSON.stringify(result.calendars.toSorted()) !==
        JSON.stringify(plan.ownerCalendarIds.toSorted()) ||
      !driver.emails.some((email) => email.toLowerCase() === plan.recipientEmail) ||
      result.adults.some(
        (other) =>
          other.id !== driver.id &&
          other.emails.some((email) => email.toLowerCase() === plan.recipientEmail),
      ) ||
      !driver.phones.includes(plan.recipientPhone) ||
      result.account.email.toLowerCase() === plan.recipientEmail ||
      plan.ownerCalendarIds.some((id) => id.toLowerCase() === plan.recipientEmail)
    )
      return null;
    const appointmentsCurrent = [plan.keeps, plan.currentlyCovers].every((expected) =>
      result.appointments.some(({ title: _title, subjectLabel: _label, ...event }) =>
        Object.entries(expected).every(
          ([key, value]) => event[key as keyof typeof event] === value,
        ),
      ),
    );
    if (!appointmentsCurrent) return null;
    const sharingIsCurrent = async () => {
      try {
        await result.account.assertCalendarSettingsCurrent?.();
      } catch (error) {
        if (error instanceof PersonalCalendarSelectionChanged) return false;
        throw error;
      }
      const current = await input.repository.read(agentId);
      return (
        current?.revision === saved.revision &&
        current.plan?.sharing?.googleSubject === sharing.googleSubject &&
        current.plan.sharing.tripOrigin === sharing.tripOrigin &&
        Date.parse(current.plan.availabilityEnd) > Date.now()
      );
    };
    const assertSharingCurrent = async () => {
      if (!(await sharingIsCurrent())) throw new HouseholdSharingChanged();
    };
    const credentials = mapKitCredentials(input.config);
    const requestDirections: typeof input.directions =
      input.directions ??
      (credentials
        ? (query) =>
            appleDirections({
              ...query,
              credentials,
              arriveBy: new Date(query.arriveBy),
              originLabel: query.origin,
              originIsCurrent: false,
              now,
              beforeDirectionsRequest: assertSharingCurrent,
            })
        : undefined);
    if (!requestDirections) return null;
    const directions: NonNullable<typeof input.directions> = async (query) => {
      // The Maps adapter rechecks after obtaining its token, at the boundary
      // where it is about to disclose the address.
      await assertSharingCurrent();
      const route = await requestDirections(query);
      await assertSharingCurrent();
      return route;
    };

    const window = { timeMin: plan.availabilityStart, timeMax: plan.availabilityEnd };
    const ownerBusy = await fetchHouseholdCalendarBusy(
      result.account.client,
      plan.ownerCalendarIds.map((id) => ({ id, name: 'Owner' })),
      window,
    );
    const driverBusy = await fetchHouseholdCalendarBusy(
      result.account.client,
      [{ id: plan.recipientEmail, name: 'Driver' }],
      window,
      assertSharingCurrent,
    ).catch((error: unknown) => {
      if (error instanceof HouseholdSharingChanged) return null;
      throw error;
    });
    if (!driverBusy || !(await sharingIsCurrent())) return null;
    const proposal = await evaluateHouseholdConflict({
      agenda: result.agenda,
      now,
      timeZone,
      directions,
      authorityRevision: `${saved.revision}:${result.settings.revision}`,
      owner: {
        id: plan.ownerContactId,
        name: 'You',
        origin: plan.ownerOrigin,
        keeps: plan.keeps,
        currentlyCovers: plan.currentlyCovers,
        availability: { complete: ownerBusy.complete, busy: ownerBusy.rows },
      },
      driver: {
        id: driver.id,
        name: driver.name,
        origin: sharing.tripOrigin,
        phone: plan.recipientPhone,
        availability: { complete: driverBusy.complete, busy: driverBusy.rows },
      },
      window: { start: window.timeMin, end: window.timeMax },
    });
    if (proposal.kind !== 'proposal' || !(await sharingIsCurrent())) return null;
    return {
      ...proposal,
      planRevision: saved.revision,
      isPublicationCurrent: sharingIsCurrent,
      deadline: new Date(
        Math.min(Date.parse(plan.keeps.start), Date.parse(plan.currentlyCovers.start)),
      ),
    };
  };
}
