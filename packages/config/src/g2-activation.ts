import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { Config } from './index.js';

const activationSchema = z.strictObject({
  binding: z.string(),
  epoch: z.uuid(),
  state: z.enum(['ready', 'recovering']),
});
type Activation = z.infer<typeof activationSchema>;
type Scope = { directory: string; binding: string };
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const deviceIdPattern = /^[a-f0-9]{24}$/;

function g2Scope(config: Config, env: NodeJS.ProcessEnv): Scope | null {
  const directory = config.G2_ACTIVATION_DIRECTORY;
  if (env.K_SERVICE || !directory || !isAbsolute(directory)) return null;
  const selfHosted = config.G2_SELF_HOSTED_ENABLED;
  if (selfHosted) {
    if (config.G2_SYNTHETIC_SANDBOX || config.PERSISTENCE_DRIVER !== 'postgres') return null;
  } else if (env.NODE_ENV === 'production' || !config.G2_SYNTHETIC_SANDBOX) {
    return null;
  }

  let target: string[];
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const emulator = env.FIRESTORE_EMULATOR_HOST;
    if (!emulator || !config.GCP_PROJECT.startsWith('demo-')) return null;
    const url = new URL(`http://${emulator}`);
    if (!loopback.has(url.hostname)) return null;
    target = [url.host, config.GCP_PROJECT, config.FIRESTORE_DATABASE_ID];
  } else {
    const url = new URL(config.DATABASE_URL);
    if (
      (!loopback.has(url.hostname) && !(selfHosted && url.hostname === 'db')) ||
      url.searchParams.has('host') ||
      url.searchParams.has('socket')
    )
      return null;
    target = [url.host, url.pathname];
  }
  const binding = createHash('sha256')
    .update(
      JSON.stringify([
        config.PERSISTENCE_DRIVER,
        config.ASSISTANT_WORKSPACE_ID,
        selfHosted ? 'self-hosted' : config.G2_SYNTHETIC_SANDBOX,
        ...target,
      ]),
    )
    .digest('hex');
  return { directory, binding };
}

function assertPrivateDirectory(directory: string) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('G2 authority directory must be service-owned and private');
}

function readPrivateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 512
    )
      throw new Error('Invalid G2 authority file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writePrivateFile(directory: string, name: string, value: string) {
  const temporary = join(directory, `.pending-${randomUUID()}`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, value);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(directory, name));
    const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } finally {
    if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
  }
}

function readActivation(scope: Scope): Activation {
  assertPrivateDirectory(scope.directory);
  const activation = activationSchema.parse(
    JSON.parse(readPrivateFile(join(scope.directory, 'activation.json'))),
  );
  if (activation.binding !== scope.binding)
    throw new Error('G2 authority does not match this store');
  return activation;
}

export function readyG2Activation(config: Config, env = process.env): string | null {
  try {
    if (config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED) return null;
    const scope = g2Scope(config, env);
    if (!scope) return null;
    const activation = readActivation(scope);
    return activation.state === 'ready' ? activation.epoch : null;
  } catch {
    return null;
  }
}

/** The web preview only has a Firestore repository. Keep legacy authority separate. */
export function readyG2FirestoreActivation(config: Config, env = process.env): string | null {
  return config.PERSISTENCE_DRIVER === 'firestore' ? readyG2Activation(config, env) : null;
}

export function enrollG2Device(config: Config, sessionEpoch: string | undefined, deviceId: string) {
  try {
    const scope = g2Scope(config, process.env);
    if (!scope || !sessionEpoch || !deviceIdPattern.test(deviceId)) return;
    const activation = readActivation(scope);
    if (activation.state === 'ready' && activation.epoch === sessionEpoch)
      writePrivateFile(scope.directory, `device-${deviceId}`, activation.epoch);
  } catch {
    // Pairing still succeeds for the ordinary app. G2 requires a readable enrollment.
  }
}

export function hasG2DeviceEnrollment(config: Config, epoch: string, deviceId: string): boolean {
  try {
    const scope = g2Scope(config, process.env);
    if (!scope || !deviceIdPattern.test(deviceId)) return false;
    assertPrivateDirectory(scope.directory);
    return readPrivateFile(join(scope.directory, `device-${deviceId}`)) === epoch;
  } catch {
    return false;
  }
}

/** Explicit first provisioning. An existing or damaged authority is never overwritten here. */
export function initializeG2Activation(config: Config, env = process.env) {
  const scope = g2Scope(config, env);
  if (!scope)
    throw new Error('G2 requires an opted-in local store and private authority directory');
  mkdirSync(scope.directory, { mode: 0o700 });
  writePrivateFile(
    scope.directory,
    'activation.json',
    JSON.stringify({
      binding: scope.binding,
      epoch: randomUUID(),
      state: 'ready',
    }),
  );
}

/** The caller drains the preview before invoking this wrapper. A failed copy leaves sharing closed. */
export async function recoverG2Activation<T>(
  config: Config,
  restore: () => Promise<T>,
  env = process.env,
): Promise<T> {
  const scope = g2Scope(config, env);
  if (!scope) throw new Error('G2 recovery requires an opted-in local store');
  assertPrivateDirectory(scope.directory);
  const lock = join(scope.directory, 'recovery-lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    const current = readActivation(scope);
    writePrivateFile(
      scope.directory,
      'activation.json',
      JSON.stringify({
        ...current,
        state: 'recovering',
      }),
    );
    const result = await restore();
    writePrivateFile(
      scope.directory,
      'activation.json',
      JSON.stringify({
        binding: scope.binding,
        epoch: randomUUID(),
        state: 'ready',
      }),
    );
    return result;
  } finally {
    rmdirSync(lock);
  }
}
