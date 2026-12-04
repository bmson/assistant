import {
  type SchoolRhythmRepository,
  schoolRhythmKey,
  schoolRhythmRecord,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { schoolRhythms } from './schema.js';

export function createPostgresSchoolRhythmRepository(db: Db): SchoolRhythmRepository {
  return {
    async read(ownerId, childId) {
      const [row] = await db
        .select({ record: schoolRhythms.record, revision: schoolRhythms.revision })
        .from(schoolRhythms)
        .where(
          and(
            eq(schoolRhythms.id, schoolRhythmKey(ownerId, childId)),
            eq(schoolRhythms.agentId, ownerId),
          ),
        );
      if (!row) return null;
      const record = schoolRhythmRecord.parse(row.record);
      if (
        record.ownerId !== ownerId ||
        record.childId !== childId ||
        row.revision !== record.revision
      )
        throw new Error('School rhythm identity mismatch');
      return record;
    },
    async change(expectedRevision, input) {
      const record = schoolRhythmRecord.parse(input);
      const { ownerId, childId, revision } = record;
      const id = schoolRhythmKey(ownerId, childId);
      if (expectedRevision === null) {
        const rows = await db
          .insert(schoolRhythms)
          .values({ id, agentId: ownerId, record, revision })
          .onConflictDoNothing()
          .returning({ id: schoolRhythms.id });
        return rows.length === 1;
      }
      const rows = await db
        .update(schoolRhythms)
        .set({ record, revision })
        .where(
          and(
            eq(schoolRhythms.id, id),
            eq(schoolRhythms.agentId, ownerId),
            eq(schoolRhythms.revision, expectedRevision),
          ),
        )
        .returning({ id: schoolRhythms.id });
      return rows.length === 1;
    },
  };
}
