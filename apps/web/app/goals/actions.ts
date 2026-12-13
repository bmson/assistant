'use server';

import type { GoalInput, GoalStatus } from '@assistant/application/goals';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreGoalMutationRepository,
  FirestoreResearchAssignmentRepository,
} from '@assistant/firestore';
import type {
  ResearchAssignmentBriefPatch,
  ResearchAssignmentOptionsSubmission,
} from '@assistant/persistence';
import {
  assertResearchAssignmentBriefPatch,
  assertResearchAssignmentOptionsInput,
} from '@assistant/persistence';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireOwner } from '@/auth';
import { parseGoalTargetDate } from '@/lib/goal-input';
import {
  createFirestoreGoalWithWork,
  getFirestoreGoalScheduleUpdate,
  getFirestoreInstallationStore,
  startFirestoreGoalWork,
} from '@/lib/server';

export interface GoalFormState {
  error: string | null;
  /** Submitted fields echoed back on error — React resets the form after every action. */
  values?: Record<string, string>;
}

const FORM_FIELDS = ['title', 'description', 'priority', 'targetDate', 'progress', 'nextAction'];

function field(formData: FormData, name: string): string {
  return String(formData.get(name) ?? '').trim();
}

function echo(formData: FormData): Record<string, string> {
  return Object.fromEntries(FORM_FIELDS.map((name) => [name, field(formData, name)]));
}

function parseGoalForm(formData: FormData): { form: GoalInput } | { error: string } {
  const title = field(formData, 'title');
  if (!title) return { error: 'Title is required.' };

  const priority = Number.parseInt(field(formData, 'priority') || '3', 10);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
    return { error: 'Priority must be between 1 and 5.' };
  }

  const parsedTargetDate = parseGoalTargetDate(field(formData, 'targetDate'));
  if (!parsedTargetDate.ok) return { error: parsedTargetDate.error };

  return {
    form: {
      title,
      description: field(formData, 'description'),
      priority,
      targetDate: parsedTargetDate.value,
      progress: field(formData, 'progress'),
      nextAction: field(formData, 'nextAction'),
      mirrorToPrimary: formData.get('mirrorToPrimary') != null,
    },
  };
}

function revalidateGoalViews(): void {
  revalidatePath('/');
  revalidatePath('/goals');
  revalidatePath('/settings');
}

function workChatUrl(work: {
  conversationId: string;
  taskId: string;
  messageCursor: string;
}): string {
  const query = new URLSearchParams({ task: work.taskId, cursor: work.messageCursor });
  return `/chat/${work.conversationId}?${query.toString()}`;
}

function firestoreGoals(): FirestoreGoalMutationRepository {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  return new FirestoreGoalMutationRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
}

function firestoreResearchAssignments(): FirestoreResearchAssignmentRepository {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  return new FirestoreResearchAssignmentRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
}

export async function editResearchAssignment(
  goalId: string,
  patch: ResearchAssignmentBriefPatch,
): Promise<void> {
  await requireOwner();
  if (!goalId) throw new Error('Missing assignment id.');
  assertResearchAssignmentBriefPatch(patch);
  await firestoreResearchAssignments().edit(goalId, patch);
  revalidateGoalViews();
}

export async function reopenAssignment(goalId: string): Promise<void> {
  await requireOwner();
  if (!goalId) throw new Error('Missing assignment id.');
  await firestoreResearchAssignments().reopen(goalId);
  revalidateGoalViews();
}

export async function setAssignmentStoppedState(
  goalId: string,
  status: 'paused' | 'cancelled',
): Promise<void> {
  await requireOwner();
  if (!goalId) throw new Error('Missing assignment id.');
  await firestoreResearchAssignments().setStoppedState(goalId, status);
  revalidateGoalViews();
}

export async function acceptAssignmentShortlist(
  goalId: string,
  resultRevision: number,
): Promise<void> {
  await requireOwner();
  if (!goalId || !Number.isSafeInteger(resultRevision) || resultRevision < 1)
    throw new Error('Invalid assignment shortlist.');
  await firestoreResearchAssignments().acceptShortlist(goalId, resultRevision);
  revalidateGoalViews();
}

export async function recordAssignmentOptions(
  goalId: string,
  input: ResearchAssignmentOptionsSubmission,
): Promise<void> {
  await requireOwner();
  if (!goalId) throw new Error('Missing assignment id.');
  assertResearchAssignmentOptionsInput(input);
  await firestoreResearchAssignments().recordOptions(goalId, input);
  revalidateGoalViews();
}

export async function createGoal(_prev: GoalFormState, formData: FormData): Promise<GoalFormState> {
  await requireOwner();
  const parsed = parseGoalForm(formData);
  if ('error' in parsed) return { error: parsed.error, values: echo(formData) };

  const work = await createFirestoreGoalWithWork(parsed.form);
  revalidateGoalViews();
  redirect(workChatUrl(work));
}

export async function startGoalWork(goalId: string): Promise<void> {
  await requireOwner();
  const work = await startFirestoreGoalWork(goalId);
  revalidateGoalViews();
  redirect(workChatUrl(work));
}

export async function updateGoal(_prev: GoalFormState, formData: FormData): Promise<GoalFormState> {
  await requireOwner();
  const goalId = String(formData.get('goalId') ?? '');
  if (!goalId) return { error: 'Missing goal id.', values: echo(formData) };
  const parsed = parseGoalForm(formData);
  if ('error' in parsed) return { error: parsed.error, values: echo(formData) };

  await firestoreGoals().updateSettings(
    goalId,
    parsed.form,
    getFirestoreGoalScheduleUpdate(goalId, parsed.form),
  );
  revalidateGoalViews();
  return { error: null };
}

export async function setGoalStatus(goalId: string, status: GoalStatus): Promise<void> {
  await requireOwner();
  await firestoreGoals().setStatus(goalId, status);
  revalidateGoalViews();
}

export async function setGoalAutonomy(goalId: string, enabled: boolean): Promise<void> {
  await requireOwner();
  await firestoreGoals().setAutonomy(goalId, enabled);
  revalidateGoalViews();
}

export async function archiveGoal(goalId: string): Promise<void> {
  await requireOwner();
  await firestoreGoals().archive(goalId);
  revalidateGoalViews();
  redirect('/goals');
}

export async function restoreGoal(goalId: string): Promise<void> {
  await requireOwner();
  await firestoreGoals().restore(goalId);
  revalidateGoalViews();
  redirect('/goals');
}

export async function archiveInactiveGoals(): Promise<void> {
  await requireOwner();
  await firestoreGoals().archiveInactive();
  revalidateGoalViews();
  redirect('/goals');
}
