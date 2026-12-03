'use server';

import { revalidatePath } from 'next/cache';
import { requireOwner } from '@/auth';
import { saveHouseholdHandoffFromSettings } from '@/lib/server';

export async function changeHouseholdHandoff(_previous: string, form: FormData) {
  await requireOwner();
  try {
    await saveHouseholdHandoffFromSettings(form);
    revalidatePath('/settings');
    return '';
  } catch {
    return 'The plan could not be saved. Reopen Settings and check the selected appointments, calendars and people.';
  }
}
