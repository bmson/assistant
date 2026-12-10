import { randomUUID } from 'node:crypto';
import { careWeekDays } from '@assistant/core/proactive/care-coverage';
import {
  careWeekStart,
  type SchoolCareDay,
  WeeklyCarePlanChanged,
  type WeeklyCarePlanInput,
  type WeeklyCarePlanRepository,
  weeklyCarePlanRecord,
} from '@assistant/persistence';

export function createWeeklyCarePlanService(ports: {
  repository: WeeklyCarePlanRepository;
  readSchool(ownerId: string, childId: string, date: string): Promise<SchoolCareDay>;
  now?: () => Date;
  primaryDutyPolicyEnabled?: boolean;
}) {
  const now = ports.now ?? (() => new Date());
  async function setup(ownerId: string, childId: string, weekStart: string) {
    careWeekStart.parse(weekStart);
    const [record, school] = await Promise.all([
      ports.repository.read(ownerId, childId, weekStart),
      ports.readSchool(ownerId, childId, weekStart),
    ]);
    const verified = school.state === 'configured' || school.state === 'no-care' ? school : null;
    const expires = verified && careWeekDays(weekStart, verified.timeZone)?.at(-1)?.interval.end;
    const active = typeof expires === 'number' && +now() < expires;
    return {
      revision: record?.revision ?? null,
      schoolRevision: verified?.revision ?? null,
      timeZone: verified?.timeZone ?? null,
      editable: active,
      ...(ports.primaryDutyPolicyEnabled ? { primaryDutyPolicyEnabled: true } : {}),
      expiresAt: active ? new Date(expires).toISOString() : null,
      days:
        active &&
        record?.schoolRevision === verified?.revision &&
        record?.expiresAt === new Date(expires).toISOString()
          ? record.days
          : null,
    };
  }
  return {
    setup,
    async save(
      ownerId: string,
      childId: string,
      weekStart: string,
      expected: string | null,
      schoolRevision: string | null,
      days: WeeklyCarePlanInput | null,
    ) {
      careWeekStart.parse(weekStart);
      const prior = await ports.repository.read(ownerId, childId, weekStart);
      if ((prior?.revision ?? null) !== expected) throw new WeeklyCarePlanChanged();
      const current = days !== null ? await setup(ownerId, childId, weekStart) : null;
      if (
        days !== null &&
        (!current?.editable ||
          current.schoolRevision !== schoolRevision ||
          current.revision !== expected)
      )
        throw new WeeklyCarePlanChanged();
      if (days === null && !prior?.days) return setup(ownerId, childId, weekStart);
      const record = weeklyCarePlanRecord.safeParse({
        ownerId,
        childId,
        weekStart,
        revision: randomUUID(),
        days,
        schoolRevision: current?.schoolRevision ?? prior?.schoolRevision,
        expiresAt: current?.expiresAt ?? prior?.expiresAt,
      });
      if (!record.success) throw new WeeklyCarePlanChanged();
      if (!(await ports.repository.change(expected, record.data)))
        throw new WeeklyCarePlanChanged();
      return setup(ownerId, childId, weekStart);
    },
  };
}
