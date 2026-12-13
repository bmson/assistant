import { readWeeklyRenewals } from '@assistant/core';
import {
  type Db,
  listPostgresSignals,
  maintenanceCursors,
  readPostgresRenewalSource,
} from '@assistant/db';
import {
  type InstallationStore,
  listFirestoreSignals,
  readFirestoreRenewalSource,
} from '@assistant/firestore';
import { weeklyRenewalGrantRevision } from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';

type Owner = { agentId: string; timeZone: string };
export type WeeklyRenewal = Awaited<ReturnType<typeof readWeeklyRenewals>>[number];

export async function firestoreWeeklyRenewals(
  store: InstallationStore,
  owner: Owner,
  grantKey: string,
  now: Date,
  tx?: Transaction,
  expectedGrant?: string,
  scanLimit?: number,
) {
  const grantRef = store.doc('maintenanceCursors', grantKey);
  const grant = weeklyRenewalGrantRevision(
    (await (tx ? tx.get(grantRef) : grantRef.get())).get('cursor'),
  );
  const items =
    grant && (!expectedGrant || expectedGrant === grant)
      ? await readWeeklyRenewals(
          {
            mayReadMail: async () => true,
            signals: { list: (query) => listFirestoreSignals(store, query, tx, scanLimit) },
            source: (agentId, id) => readFirestoreRenewalSource(store, agentId, id, tx),
          },
          owner,
          now,
        )
      : [];
  return { grant, items };
}

export async function postgresWeeklyRenewals(
  db: Pick<Db, 'select'>,
  owner: Owner,
  grantKey: string,
  now: Date,
  expectedGrant?: string,
) {
  const [row] = await db
    .select({ cursor: maintenanceCursors.cursor })
    .from(maintenanceCursors)
    .where(eq(maintenanceCursors.name, grantKey))
    .for('share');
  const grant = weeklyRenewalGrantRevision(row?.cursor);
  const items =
    grant && (!expectedGrant || expectedGrant === grant)
      ? await readWeeklyRenewals(
          {
            mayReadMail: async () => true,
            signals: { list: (query) => listPostgresSignals(db, query) },
            source: (agentId, id) => readPostgresRenewalSource(db, agentId, id),
          },
          owner,
          now,
        )
      : [];
  return { grant, items };
}

export function retainWeeklyRenewals(
  observed: readonly WeeklyRenewal[],
  current: readonly WeeklyRenewal[],
) {
  const byKey = new Map(current.map((item) => [item.key, item]));
  return observed.filter((item) => {
    const latest = byKey.get(item.key);
    return (
      latest?.fence.revision === item.fence.revision &&
      latest.fence.sourceId === item.fence.sourceId &&
      latest.fence.providerMessageId === item.fence.providerMessageId
    );
  });
}

export function weeklyRenewalReceiptName(agentId: string, key: string) {
  return `weekly-renewal-delivery:${agentId}:${key}`;
}
