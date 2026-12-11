import { spawn } from 'node:child_process';
import { loadConfig } from '@assistant/config';
import { initializeG2Activation, recoverG2Activation } from '@assistant/config/g2-activation';

const [operation, separator, command, ...args] = process.argv.slice(2);
try {
  const config = loadConfig();
  if (operation === 'init' && separator === undefined) {
    initializeG2Activation(config);
    console.log('Local G2 authority initialized. Sign in and pair again before sharing.');
  } else if (operation === 'recover' && separator === '--' && command) {
    await recoverG2Activation(
      config,
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(command, args, { stdio: 'inherit' });
          child.once('error', () => reject(new Error('Restore command could not start')));
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error('Restore did not complete')),
          );
        }),
    );
    console.log('Local G2 recovery completed. Sign in and pair again before sharing.');
  } else {
    throw new Error('Use init or recover -- <local restore command>');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'G2 activation failed');
  process.exitCode = 1;
}
