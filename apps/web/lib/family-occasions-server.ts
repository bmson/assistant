import {
  confirmReviewedFamilyOccasion,
  familyOccasionReviewInputSchema,
  reviewFamilyOccasions,
} from '@assistant/application/profile';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  belongsToFamilyOccasion,
  confirmedBirthday,
  shippingLeadRevision,
} from '@assistant/persistence';
import { isAuthed } from '@/auth';
import { readBoundedJson } from '@/lib/bounded-json';
import {
  assertPostgresInstallationOwner,
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
  getDb,
  getFamilyOccasionCalendarClaims,
  getFirestoreInstallationStore,
} from '@/lib/server';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function handleFamilyOccasionReview(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!config.AUTH_URL || request.headers.get('origin') !== new URL(config.AUTH_URL).origin)
    return json({ error: 'This action must start in People.' }, 403);
  if (!(await isAuthed())) return json({ error: 'Sign in again to review family occasions.' }, 401);
  if (
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.RESTORE_REHEARSAL ||
    (config.PERSISTENCE_DRIVER !== 'firestore' && config.POSTGRES_SOURCE_WRITES_FENCED)
  )
    return json({ error: 'Family occasion review is temporarily unavailable.' }, 503);
  const bounded = await readBoundedJson(request, 300_000, 5_000);
  if (!bounded.ok) return json({ error: 'This request could not be read.' }, bounded.status);
  const parsed = familyOccasionReviewInputSchema.safeParse(bounded.value);
  if (!parsed.success)
    return json({ error: 'Choose a valid occasion date or Contacts export.' }, 400);
  const input = parsed.data;
  try {
    const postgres = config.PERSISTENCE_DRIVER !== 'firestore' ? getDb() : null;
    if (!postgres && validateAgentPersistenceConfig(config).length)
      throw new Error('Occasion persistence is unavailable');
    const agentId = postgres
      ? await assertPostgresInstallationOwner(postgres)
      : config.FIRESTORE_AGENT_ID;
    const firestore = postgres ? null : getFirestoreInstallationStore();
    if (firestore) await assertFirestoreInstallationOwner(firestore, agentId);
    const fence = firestore ? await readPrivacyErasureFence(firestore, agentId) : null;
    const read = firestore
      ? new FirestoreProfilePeopleReadRepository(firestore, agentId)
      : createPostgresProfilePeopleReadRepository(
          postgres as NonNullable<typeof postgres>,
          agentId,
        );
    if (input.action === 'review') {
      const calendar = input.includeCalendar
        ? await getFamilyOccasionCalendarClaims(agentId)
        : { events: [], status: 'not_requested' };

      const review = await reviewFamilyOccasions(read, calendar.events, input.vcard);
      if (firestore) await assertPrivacyErasureFenceUnchanged(firestore, agentId, fence);
      return json({ review, calendar: calendar.status });
    }
    const writer = firestore
      ? new FirestoreProfileOccasionCommandRepository(firestore, agentId)
      : createPostgresFamilyOccasionWriter(postgres as NonNullable<typeof postgres>, agentId);
    if (input.action === 'shipping-lead') {
      const saved = await writer.confirmFamilyOccasion({ ...input, kind: 'birthday' });
      const record = confirmedBirthday(await read.listOccasions(input.contactId));
      if (firestore) await assertPrivacyErasureFenceUnchanged(firestore, agentId, fence);
      if (
        !saved ||
        record?.id !== saved.id ||
        record.shippingLeadDays !== input.shippingLeadDays ||
        shippingLeadRevision(record) !== shippingLeadRevision(saved)
      )
        return json(
          {
            error: 'The shipping lead could not be verified. Refresh to check the saved birthday.',
          },
          409,
        );
      return json({
        id: record.id,
        shippingLeadDays: record.shippingLeadDays,
        expected: shippingLeadRevision(record),
      });
    }
    const saved = await confirmReviewedFamilyOccasion(read, writer, input);
    if (!saved)
      return json(
        {
          error:
            'The date could not be confirmed. Refresh the review and check the person and date.',
        },
        409,
      );
    const canonical = (await read.listOccasions(input.contactId)).filter(
      (row) => belongsToFamilyOccasion(row, input.kind) && !row.quarantined,
    );
    const [record] = canonical;
    if (
      canonical.length !== 1 ||
      record?.id !== saved.id ||
      !record.ownerConfirmed ||
      record.month !== saved.month ||
      record.day !== saved.day ||
      record.recurrence !== 'annual' ||
      Boolean(record.deceased) !== Boolean(saved.deceased)
    )
      return json(
        { error: 'The saved date could not be verified. Refresh the review to check it.' },
        409,
      );
    return json({
      id: record.id,
      month: record.month,
      day: record.day,
      deceased: Boolean(record.deceased),
    });
  } catch {
    return json(
      {
        error: 'Family occasions could not be checked. Refresh the review and check what is saved.',
      },
      503,
    );
  }
}
