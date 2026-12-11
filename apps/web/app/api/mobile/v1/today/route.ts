import {
  type TodaySourceState,
  todayCalendarItems,
  todayOccasions,
  todayPhoneCalendar,
  todayWindow,
} from '@assistant/application/today';
import { loadConfig } from '@assistant/config';
import {
  assertFirestoreInstallationOwner,
  assertPrivacyErasureFenceUnchanged,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  getDb,
  getFirestoreInstallationStore,
  getPhoneCalendarPorts,
  getTodayPorts,
  postgresPrivacyObservationFence,
} from '@/lib/server';
import {
  authenticateMobileBearer,
  mobileJson,
  mobileUnauthorized,
  resolveMobileOwner,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const unavailable = { state: 'unavailable', rows: [] } as const;
const notConfigured = { state: 'not_configured', rows: [] } as const;
const ITEM_LIMIT = 50;

function bounded<Row>(state: TodaySourceState, rows: Row[]) {
  return {
    state: state === 'complete' && rows.length > ITEM_LIMIT ? 'partial' : state,
    rows: rows.slice(0, ITEM_LIMIT),
  };
}

async function readDay(ownerId: string) {
  const now = new Date();
  const store =
    loadConfig().PERSISTENCE_DRIVER === 'firestore' ? getFirestoreInstallationStore() : null;
  const fence = store ? await readPrivacyErasureFence(store, ownerId) : null;
  const postgresFence = store ? null : await postgresPrivacyObservationFence(getDb(), ownerId);
  if (store) await assertFirestoreInstallationOwner(store, ownerId);
  const ports = await getTodayPorts(ownerId);
  const window = todayWindow(now, ports.timeZone);
  const [googleCalendar, occasions, commitments] = await Promise.allSettled([
    Promise.resolve()
      .then(() => ports.googleCalendar(window))
      .then(({ state, rows }) => bounded(state, todayCalendarItems([...rows], window))),
    ports.occasions
      .list(ownerId)
      .then((rows) => bounded('complete', todayOccasions(rows, window.day))),
    ports.commitments
      .listOpenCommitments({
        agentId: ownerId,
        now,
        dueWindow: { start: new Date(window.timeMin), endExclusive: new Date(window.timeMax) },
        limit: ITEM_LIMIT + 1,
      })
      .then((rows) => ({
        state: rows.length > ITEM_LIMIT ? 'partial' : 'complete',
        rows: rows
          .slice(0, ITEM_LIMIT)
          .flatMap(({ id, title, nextAction, dueAt }) =>
            dueAt ? [{ id, title, nextAction, dueAt: dueAt.toISOString() }] : [],
          )
          .sort((a, b) => a.dueAt.localeCompare(b.dueAt)),
      })),
  ]);
  // Check the shared-phone consent after provider reads have settled.
  const phoneCalendar = await (async () => {
    if (!ports.sharing?.readSnapshot) return unavailable;
    const phoneReadAt = new Date();
    const { state, snapshot } = await ports.sharing.readSnapshot(ownerId, phoneReadAt);
    if (!state?.enabled || !state.calendars.length) return notConfigured;
    if (!snapshot) return unavailable;
    const result = todayPhoneCalendar(snapshot, window, phoneReadAt);
    return bounded(result.state, result.rows);
  })().catch(() => unavailable);
  const latest = await getPhoneCalendarPorts();
  if (latest.agentId !== ownerId) throw new Error('Today owner changed');
  if (store) {
    await assertFirestoreInstallationOwner(store, ownerId);
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
  } else if ((await postgresPrivacyObservationFence(getDb(), ownerId)) !== postgresFence) {
    throw new Error('Privacy erasure changed during the read');
  }
  const generatedAt = new Date();
  if (latest.timeZone !== window.timeZone || generatedAt.getTime() >= Date.parse(window.timeMax))
    return null;
  const value = <T>(source: PromiseSettledResult<T>) =>
    source.status === 'fulfilled' ? source.value : unavailable;
  return {
    day: window.day,
    timeZone: window.timeZone,
    nextRefreshAt: window.timeMax,
    generatedAt: generatedAt.toISOString(),
    googleCalendar: value(googleCalendar),
    phoneCalendar,
    occasions: value(occasions),
    commitments: value(commitments),
  };
}

export async function GET(request: Request): Promise<Response> {
  const principal = await authenticateMobileBearer(request);
  if (!principal) return mobileUnauthorized();
  const owner = await resolveMobileOwner(principal);
  try {
    if (!owner.ok) throw new Error('Today owner unavailable');
    const result = (await readDay(owner.ownerId)) ?? (await readDay(owner.ownerId));
    if (result) return mobileJson(result);
  } catch {
    // A failed installation, owner or privacy fence must withhold the whole day.
  }
  return mobileJson({ error: 'Today is unavailable' }, { status: 503 });
}
