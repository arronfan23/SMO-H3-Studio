import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';

export interface ClosableElectronApp {
  process(): ChildProcess;
  close(): Promise<void>;
}

export interface CloseOutcome {
  forced: boolean;
  error: unknown | null;
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (!isRunning(child)) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Forced Electron cleanup timed out')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function closeElectron(
  app: ClosableElectronApp,
  closeTimeoutMs = 60_000,
): Promise<CloseOutcome> {
  let error: unknown | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      app.close(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Electron close timed out')),
          closeTimeoutMs,
        );
      }),
    ]);
  } catch (caught) {
    error = caught;
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  if (error === null) return { forced: false, error: null };

  const child = app.process();
  if (isRunning(child)) {
    child.kill('SIGKILL');
    await waitForExit(child, 15_000);
    return { forced: true, error };
  }
  return { forced: false, error };
}
