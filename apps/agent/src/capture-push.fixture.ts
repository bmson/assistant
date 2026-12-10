import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientHttp2Session } from 'node:http2';
import type { NudgePolicyRepository } from '@assistant/persistence';
import { ApnsClient } from '@assistant/tools/modules/push';

export function capturePush(payloads: string[]): ApnsClient {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  const session = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    unref() {},
    request() {
      const stream = new EventEmitter();
      return Object.assign(stream, {
        end(payload: string) {
          payloads.push(payload);
          queueMicrotask(() => {
            stream.emit('response', { ':status': 200, 'apns-id': 'fictional-push' });
            stream.emit('end');
          });
        },
      });
    },
  }) as unknown as ClientHttp2Session;
  return new ApnsClient('fixture', 'fixture', key, 'com.baldvinsmarason.assistant', {
    connect: () => session,
  });
}

/** Pair the fake transport with the real send-time policy on the fixture clock. */
export function replayAmbientSleepAdmission(
  policy: NudgePolicyRepository | undefined,
  owner: { id: string; timezone: string },
  clock: () => Date,
) {
  if (!policy) throw new Error('Missing replay notification policy');
  return async (agentId: string) => {
    if (agentId !== owner.id) throw new Error('Push outbox owner changed');
    return policy.evaluate(owner, { urgency: 'ambient', sleepWindowOnly: true, now: clock() });
  };
}
