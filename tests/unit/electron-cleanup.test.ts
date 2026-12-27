// @vitest-environment node

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, test } from 'vitest';
import {
  closeElectron,
  type ClosableElectronApp,
} from '../fixtures/electron-cleanup';

const children: ChildProcess[] = [];

function launchChild(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  children.push(child);
  return child;
}

function appFor(child: ChildProcess): ClosableElectronApp {
  return {
    process: () => child,
    close: async () => {
      throw new Error('close rejected');
    },
  };
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }));
});

describe('closeElectron', () => {
  test('kills a surviving test process when close rejects immediately', async () => {
    const child = launchChild();
    const outcome = await closeElectron(appFor(child), 1_000);

    expect(outcome.forced).toBe(true);
    expect(outcome.error).toMatchObject({ message: 'close rejected' });
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  test('kills and records a forced cleanup after the close timeout', async () => {
    const child = launchChild();
    const app: ClosableElectronApp = {
      process: () => child,
      close: () => new Promise<void>(() => undefined),
    };
    const outcome = await closeElectron(app, 25);

    expect(outcome.forced).toBe(true);
    expect(outcome.error).toMatchObject({ message: 'Electron close timed out' });
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  test('returns no error or forced flag for a normal close', async () => {
    const child = launchChild();
    const app: ClosableElectronApp = {
      process: () => child,
      close: async () => {
        child.kill();
        await once(child, 'exit');
      },
    };
    const outcome = await closeElectron(app, 1_000);

    expect(outcome).toEqual({ forced: false, error: null });
  });
});
