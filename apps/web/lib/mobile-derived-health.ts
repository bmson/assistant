import { loadConfig } from '@assistant/config';
import { hasG2DeviceEnrollment, readyG2FirestoreActivation } from '@assistant/config/g2-activation';
import { OwnerAuthRejectedError } from '@assistant/firestore';
import {
  changeDerivedHealthConsent,
  civilMidnight,
  healthConsentCommand,
  healthSummaryCommand,
  nextCivilDay,
  ownerDerivedHealthScope,
  ownerLocalDay,
  readDerivedHealth,
  writeDerivedHealthSummary,
} from '@assistant/persistence';
import { authMode, isAuthed } from '@/auth';
import {
  authenticateMobileBearer,
  mobileJson,
  mobileUnauthorized,
  resolveAuthenticatedInstallationOwner,
} from '@/mobile-auth';
import { readBoundedJson } from './bounded-json';
import { getDerivedHealthPorts } from './server';

function response(status: number, value: unknown) {
  return mobileJson(value, { status });
}

class G2ActivationChanged extends Error {}

export async function handleDerivedHealth(request: Request) {
  try {
    const config = loadConfig();
    const activation = readyG2FirestoreActivation(config);
    if (!activation) return response(404, { error: 'Unavailable' });

    let publisher: string;
    let authenticatedDeviceId: string | undefined;
    if (request.headers.has('authorization')) {
      const principal = await authenticateMobileBearer(request);
      if (
        principal?.kind !== 'owner_device_bearer' ||
        !hasG2DeviceEnrollment(config, activation, principal.deviceId)
      )
        return mobileUnauthorized();
      publisher = `device:${principal.deviceId}`;
      authenticatedDeviceId = principal.deviceId;
    } else {
      // Browser owner sessions use the same canonical read and write as the app.
      // A shared mobile bearer has installation authority only.
      const session = authMode === 'dev-bypass' ? null : await isAuthed();
      if (session?.g2Activation !== activation) return mobileUnauthorized();
      if (
        request.method !== 'GET' &&
        request.headers.get('origin') !== new URL(config.AUTH_URL || config.PUBLIC_URL).origin
      )
        return mobileUnauthorized();
      publisher = 'signed-in-owner';
    }
    const owner = await resolveAuthenticatedInstallationOwner();
    if (!owner.ok) return response(503, { error: 'Owner unavailable' });
    const { timeZone, repository } = await getDerivedHealthPorts(
      owner.ownerId,
      authenticatedDeviceId,
    );
    const context = (generation: string | null) => {
      if (readyG2FirestoreActivation(config) !== activation) throw new G2ActivationChanged();
      return {
        ownerId: owner.ownerId,
        scope: ownerDerivedHealthScope(
          config.ASSISTANT_WORKSPACE_ID,
          timeZone,
          activation,
          generation,
        ),
        publisher,
        timeZone,
        now: new Date(),
      };
    };
    if (request.method === 'GET') {
      const controlsOnly = new URL(request.url).searchParams.get('view') === 'controls';
      const value = await repository.transact(
        owner.ownerId,
        (state, generation, shortNightEnabled) => {
          const readContext = context(generation);
          const read = readDerivedHealth(state, readContext, shortNightEnabled);
          if (!controlsOnly) {
            return {
              result: {
                ...read,
                ...(read.suggestLighterDay
                  ? {
                      suggestionExpiresAt: new Date(
                        civilMidnight(
                          nextCivilDay(ownerLocalDay(readContext.timeZone, readContext.now)),
                          readContext.timeZone,
                        ),
                      ).toISOString(),
                    }
                  : {}),
              },
            };
          }
          const { suggestLighterDay: _suggestion, kinds, ...identity } = read;
          return {
            result: {
              ...identity,
              kinds: kinds.map(({ latest: _latest, ...kind }) => kind),
            },
          };
        },
        controlsOnly ? undefined : { readShortNightPreference: true },
      );
      return response(200, value);
    }
    const body = await readBoundedJson(request, 2048);
    if (!body.ok) return response(body.status, { error: 'Invalid request' });
    if (request.method === 'POST') {
      const command = healthConsentCommand.safeParse(body.value);
      if (!command.success) return response(400, { error: 'Invalid consent change' });
      const receipt = await repository.transact(owner.ownerId, (state, generation) =>
        changeDerivedHealthConsent(state, context(generation), command.data),
      );
      return receipt ? response(200, receipt) : response(409, { error: 'Sharing changed' });
    }
    const command = healthSummaryCommand.safeParse(body.value);
    if (!command.success) return response(400, { error: 'Invalid summary' });
    const saved = await repository.transact(owner.ownerId, (state, generation) =>
      writeDerivedHealthSummary(state, context(generation), command.data),
    );
    return saved ? response(200, { saved: true }) : response(409, { error: 'Summary unavailable' });
  } catch (error) {
    if (error instanceof G2ActivationChanged) return response(404, { error: 'Unavailable' });
    if (error instanceof OwnerAuthRejectedError && error.code === 'device_unknown')
      return mobileUnauthorized();
    // Error objects from validation or persistence can contain the request data.
    return response(503, { error: 'Unavailable' });
  }
}
