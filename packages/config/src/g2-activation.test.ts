import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  initializeG2Activation,
  readyG2Activation,
  readyG2FirestoreActivation,
  recoverG2Activation,
} from './g2-activation.js';
import { loadConfig } from './index.js';

it('requires explicit self-hosted admission and rotates authority outside the database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g2-config-test-'));
  const config = {
    ...loadConfig(),
    ASSISTANT_WORKSPACE_ID: 'synthetic-g2',
    DATABASE_URL: 'postgres://example@db:5432/synthetic',
    G2_ACTIVATION_DIRECTORY: join(root, 'authority'),
    G2_SELF_HOSTED_ENABLED: false,
    G2_SYNTHETIC_SANDBOX: undefined,
    PERSISTENCE_DRIVER: 'postgres' as const,
    ASSISTANT_RELEASE_WRITES_PAUSED: false,
    RESTORE_REHEARSAL: false,
  };
  const env = { NODE_ENV: 'production' };
  try {
    expect(() => initializeG2Activation(config, env)).toThrow();
    const optedIn = { ...config, G2_SELF_HOSTED_ENABLED: true };
    expect(readyG2Activation(optedIn, env)).toBeNull();
    initializeG2Activation(optedIn, env);
    const original = readyG2Activation(optedIn, env);
    expect(original).not.toBeNull();
    expect(readyG2FirestoreActivation(optedIn, env)).toBeNull();
    const synthetic = {
      ...optedIn,
      PERSISTENCE_DRIVER: 'firestore' as const,
      G2_SELF_HOSTED_ENABLED: false,
      GCP_PROJECT: 'demo-g2-preview',
      G2_SYNTHETIC_SANDBOX: '2e485ca7-b4cb-4d27-a3ff-988090aabaa1',
    };
    const emulator = { NODE_ENV: 'test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8789' };
    expect(readyG2FirestoreActivation(synthetic, emulator)).toBeNull();
    const firestore = { ...synthetic, G2_ACTIVATION_DIRECTORY: join(root, 'firestore') };
    initializeG2Activation(firestore, emulator);
    expect(readyG2FirestoreActivation(firestore, emulator)).not.toBeNull();
    expect(
      readyG2FirestoreActivation(firestore, { ...emulator, NODE_ENV: 'production' }),
    ).toBeNull();
    expect(readyG2FirestoreActivation(firestore, { NODE_ENV: 'test' })).toBeNull();
    expect(readyG2Activation({ ...optedIn }, { ...env })).toBe(original);
    expect(readyG2Activation(config, env)).toBeNull();
    expect(readyG2Activation(optedIn, { ...env, K_SERVICE: 'synthetic-hosted' })).toBeNull();
    expect(readyG2Activation({ ...optedIn, PERSISTENCE_DRIVER: 'firestore' }, env)).toBeNull();
    expect(
      readyG2Activation(
        {
          ...optedIn,
          DATABASE_URL: 'postgres://example@external.example.test:5432/synthetic',
        },
        env,
      ),
    ).toBeNull();
    await expect(
      recoverG2Activation(
        optedIn,
        async () => {
          expect(readyG2Activation(optedIn, env)).toBeNull();
          throw new Error('Synthetic restore interruption');
        },
        env,
      ),
    ).rejects.toThrow('Synthetic restore interruption');
    expect(readyG2Activation(optedIn, env)).toBeNull();
    await recoverG2Activation(
      optedIn,
      async () => {
        expect(readyG2Activation(optedIn, env)).toBeNull();
      },
      env,
    );
    expect(readyG2Activation(optedIn, env)).not.toBe(original);
    expect(readyG2Activation(optedIn, env)).not.toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
