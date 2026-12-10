'use server';

import {
  leaveTripSettingsView,
  revokeLeaveTrip,
  saveLeaveTrip,
} from '@assistant/application/leave-trip';
import { revalidatePath } from 'next/cache';
import { requireOwner } from '@/auth';
import { leaveTripSettingsPorts } from '@/lib/server';

export async function listLeaveTripEvents() {
  await requireOwner();
  try {
    const { agentId, calendar, enabled } = await leaveTripSettingsPorts();
    if (!enabled) return { error: 'Leave alerts are unavailable.' };
    return { events: await calendar.list(agentId, new Date()) };
  } catch {
    return {
      error: 'Calendar events could not be loaded. Check your Calendar connection and try again.',
    };
  }
}

export async function confirmLeaveTrip(input: unknown) {
  await requireOwner();
  try {
    const ports = await leaveTripSettingsPorts();
    if (!ports.enabled) return { error: 'Leave alerts are unavailable.' };
    const result = await saveLeaveTrip({ ...ports, calendar: ports.calendar.read }, input);
    if (!result.record) return { error: result.error };
    const { revision, nextWakeAt } = result.record;
    if (ports.enqueue && nextWakeAt) {
      try {
        if (await ports.trips.alertsEnabled(ports.agentId))
          await ports.enqueue(revision, nextWakeAt);
      } catch {
        // The saved wake is recovered by the agent sweep.
        console.warn('Leave trip wake enqueue deferred to maintenance');
      }
    }
    revalidatePath('/settings');
    return { trip: leaveTripSettingsView(result.record) };
  } catch {
    return { error: 'The trip could not be confirmed. Reload Settings to check what was saved.' };
  }
}

export async function removeLeaveTripPermission(grantId: string) {
  await requireOwner();
  try {
    const { trips, agentId } = await leaveTripSettingsPorts();
    const result = await revokeLeaveTrip(trips, agentId, grantId);
    if (!result.record) return { error: result.error };
    revalidatePath('/settings');
    return { trip: leaveTripSettingsView(result.record) };
  } catch {
    return {
      error: 'Permission removal could not be confirmed. Reload Settings to check its status.',
    };
  }
}
