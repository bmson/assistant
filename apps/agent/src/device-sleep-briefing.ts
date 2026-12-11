import { hasG2DeviceEnrollment, readyG2Activation } from '@assistant/config/g2-activation';
import { type ExecutorDeps, getAgent } from '@assistant/core';
import { maybeFireDeviceWakeBrief } from '@assistant/core/workflow/schedules';
import { assertPostgresInstallationOwner, postgresDerivedHealth } from '@assistant/db';
import {
  assertFirestoreInstallationOwner,
  FirestoreOwnerAuthRepository,
  firestoreDerivedHealth,
} from '@assistant/firestore';
import {
  type DerivedHealthRecord,
  earlyBriefingGrant,
  ownerDerivedHealthScope,
  type PrivateEarlyBriefing,
  type ScheduleRepository,
  timelySleepSummary,
  WAKE_WINDOW_MS,
} from '@assistant/persistence';
import type { AgentDeps } from './deps.js';

type SleepDeps = Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>;

type WakeObservation = Omit<PrivateEarlyBriefing, 'expiresAt' | 'timeZone'> & {
  estimatedWakeAt: Date;
  timezone: string;
};
export function deviceSleepBriefing(
  deps: SleepDeps,
  clock: () => Date,
): {
  isWakeBriefAuthorized: NonNullable<ExecutorDeps['isWakeBriefAuthorized']>;
  wakeObservation(ownerId: string): Promise<WakeObservation | null>;
} {
  const { config, db, firestoreStore: store } = deps;

  async function read<T>(
    ownerId: string,
    observe: (record: DerivedHealthRecord, timezone: string, now: Date) => T | null,
  ): Promise<T | null> {
    try {
      if (
        config.RESTORE_REHEARSAL ||
        config.ASSISTANT_RELEASE_WRITES_PAUSED ||
        (config.PERSISTENCE_DRIVER === 'firestore') !== Boolean(store)
      )
        return null;
      const activation = readyG2Activation(config);
      if (!activation) return null;
      const now = clock();
      let timezone: string;
      if (config.PERSISTENCE_DRIVER === 'firestore') {
        if (!store || ownerId !== config.FIRESTORE_AGENT_ID) return null;
        await assertFirestoreInstallationOwner(store, ownerId);
        timezone = (await store.doc('agents', ownerId).get()).get('timezone');
      } else {
        await assertPostgresInstallationOwner(db, ownerId);
        const owner = await getAgent(db);
        if (owner.id !== ownerId) return null;
        timezone = owner.timezone;
      }
      if (typeof timezone !== 'string' || !timezone) return null;
      const repository = store ? firestoreDerivedHealth(store) : postgresDerivedHealth(db);
      const accepted = await repository.transact(ownerId, (record, generation) => ({
        result:
          record?.scope ===
          ownerDerivedHealthScope(config.ASSISTANT_WORKSPACE_ID, timezone, activation, generation)
            ? { publisher: record.publisher, result: observe(record, timezone, now) }
            : null,
      }));
      if (!accepted) return null;
      if (accepted.publisher !== 'signed-in-owner') {
        const deviceId = /^device:([a-f0-9]{24})$/.exec(accepted.publisher)?.[1];
        if (!store || !deviceId || !hasG2DeviceEnrollment(config, activation, deviceId))
          return null;
        const device = await new FirestoreOwnerAuthRepository(store).getDevice(deviceId);
        if (!device || device.revokedAt !== null) return null;
      }
      return readyG2Activation(config) === activation ? accepted.result : null;
    } catch {
      // Unavailable or invalid optional data must not interfere with the ordinary briefing.
      return null;
    }
  }

  const isWakeBriefAuthorized: NonNullable<ExecutorDeps['isWakeBriefAuthorized']> = (ownerId, id) =>
    read(ownerId, (record, _timezone, now) => {
      const grant = earlyBriefingGrant(record, id, now);
      return grant ? { revision: grant.revision, scope: grant.scope } : null;
    });
  return {
    isWakeBriefAuthorized,
    wakeObservation: (ownerId: string) =>
      read(ownerId, (record, timezone, now) => {
        const grant = record.consent.sleepWake;
        if (!grant?.enabled || !grant.briefingEnabled) return null;
        const summary = timelySleepSummary(record, timezone, now);
        return summary
          ? {
              estimatedWakeAt: summary.estimatedWakeAt,
              observationKey: summary.observationKey,
              timezone,
              scope: record.scope,
              publisher: record.publisher,
              consentRevision: grant.revision,
            }
          : null;
      }),
  };
}

export async function advanceDeviceWakeBrief(
  deps: SleepDeps,
  schedules: AgentDeps['db'] | ScheduleRepository,
  owner: { id: string; timezone: string },
  now: Date,
) {
  const source = deviceSleepBriefing(deps, () => now);
  const observation = await source.wakeObservation(owner.id);
  if (!observation || now.getTime() - observation.estimatedWakeAt.getTime() > WAKE_WINDOW_MS)
    return false;
  return maybeFireDeviceWakeBrief(schedules, owner, observation, now);
}
