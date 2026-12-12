'use server';

import { revalidatePath } from 'next/cache';
import { requireOwner } from '@/auth';
import {
  changeWeeklyAuditSettings,
  changeWeeklyCommitmentAuditSettings,
  changeWeeklySchoolAuditSettings,
  changeWeeklyShipmentAuditSettings,
} from '@/lib/server';

export async function saveWeeklyAudit(_: string | null, form: FormData): Promise<string | null> {
  await requireOwner();
  const revision = form.get('revision');
  const intent = form.get('intent');
  const calendarId = form.get('calendarId');
  if (typeof revision !== 'string') return 'Refresh Settings and try again.';
  if (
    intent !== 'withdraw' &&
    (intent !== 'enable' || typeof calendarId !== 'string' || form.get('consent') !== 'yes')
  )
    return 'Select a calendar and confirm your consent.';
  try {
    if (
      !(await changeWeeklyAuditSettings({
        revision: revision || null,
        calendarId: intent === 'withdraw' ? null : String(calendarId),
      }))
    )
      return 'The calendar or audit settings changed. Refresh Settings and try again.';
  } catch {
    return 'Weekly audit could not be updated. Refresh Settings and try again.';
  }
  revalidatePath('/settings');
  revalidatePath('/improvements/weekly');
  return null;
}

export async function saveWeeklyCommitmentAudit(
  _: string | null,
  form: FormData,
): Promise<string | null> {
  await requireOwner();
  const revision = form.get('revision');
  const intent = form.get('intent');
  if (typeof revision !== 'string') return 'Refresh Settings and try again.';
  if (intent !== 'withdraw' && (intent !== 'enable' || form.get('consent') !== 'yes'))
    return 'Confirm your consent to audit commitment alerts.';
  try {
    if (
      !(await changeWeeklyCommitmentAuditSettings({
        revision: revision || null,
        enabled: intent === 'enable',
      }))
    )
      return 'The commitment audit settings changed. Refresh Settings and try again.';
  } catch {
    return 'The commitment audit could not be updated. Refresh Settings and try again.';
  }
  revalidatePath('/settings');
  revalidatePath('/improvements/weekly');
  return null;
}

export async function saveWeeklyShipmentAudit(
  _: string | null,
  form: FormData,
): Promise<string | null> {
  await requireOwner();
  const revision = form.get('revision');
  const intent = form.get('intent');
  if (typeof revision !== 'string') return 'Refresh Settings and try again.';
  if (intent !== 'withdraw' && (intent !== 'enable' || form.get('consent') !== 'yes'))
    return 'Confirm your consent to audit verified shipment notices.';
  try {
    if (
      !(await changeWeeklyShipmentAuditSettings({
        revision: revision || null,
        enabled: intent === 'enable',
      }))
    )
      return 'The shipment audit settings changed. Refresh Settings and try again.';
  } catch {
    return 'The shipment audit could not be updated. Refresh Settings and try again.';
  }
  revalidatePath('/settings');
  revalidatePath('/improvements/weekly');
  return null;
}

export async function saveWeeklySchoolAudit(
  _: string | null,
  form: FormData,
): Promise<string | null> {
  await requireOwner();
  const revision = form.get('revision');
  const intent = form.get('intent');
  if (typeof revision !== 'string') return 'Refresh Settings and try again.';
  if (intent !== 'withdraw' && (intent !== 'enable' || form.get('consent') !== 'yes'))
    return 'Confirm your consent to audit verified owner-authored school-form reminders.';
  try {
    if (
      !(await changeWeeklySchoolAuditSettings({
        revision: revision || null,
        enabled: intent === 'enable',
      }))
    )
      return 'The school-form audit settings changed. Refresh Settings and try again.';
  } catch {
    return 'The school-form audit could not be updated. Refresh Settings and try again.';
  }
  revalidatePath('/settings');
  revalidatePath('/improvements/weekly');
  return null;
}
