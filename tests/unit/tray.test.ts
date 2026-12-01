// @vitest-environment node

import type { Menu } from 'electron';
import { describe, expect, test, vi } from 'vitest';
import {
  createTrayController,
  type TrayLike,
} from '../../src/main/tray';

function createWindowStub() {
  const state = { destroyed: false };
  const closeListeners: Array<(event: { preventDefault(): void }) => void> = [];

  return {
    isDestroyed: vi.fn(() => state.destroyed),
    hide: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    on: vi.fn(
      (
        event: 'close',
        listener: (event: { preventDefault(): void }) => void,
      ) => {
        if (event === 'close') {
          closeListeners.push(listener);
        }
      },
    ),
    destroy() {
      state.destroyed = true;
    },
    emitClose() {
      const event = { preventDefault: vi.fn() };
      for (const listener of closeListeners) {
        listener(event);
      }
      return event;
    },
  };
}

type WindowStub = ReturnType<typeof createWindowStub>;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createHarness({ onQuit = vi.fn() }: { onQuit?: () => void } = {}) {
  const window = createWindowStub();
  const replacementWindow = createWindowStub();
  let clickListener: () => void = () => undefined;
  const tray: TrayLike = {
    on: vi.fn((event: 'click', listener: () => void) => {
      if (event === 'click') {
        clickListener = listener;
      }
    }),
    setContextMenu: vi.fn(),
  };
  const createWindow = vi.fn(async () => replacementWindow);
  const onError = vi.fn();
  const controller = createTrayController({
    window,
    tray,
    menu: {} as Menu,
    createWindow,
    onQuit,
    onError,
  });

  return {
    window,
    replacementWindow,
    controller,
    createWindow,
    onQuit,
    onError,
    clickTray: async () => clickListener(),
  };
}

type AppEvent = { preventDefault(): void };
type AppListener = (event: AppEvent) => void;

function createMainProcessHarness({
  hasSingleInstanceLock = true,
  acquireSingleInstanceLock,
  onQuit,
  bootstrapFailure,
  beforeRegisterIpc,
  afterCreateWindow,
}: {
  hasSingleInstanceLock?: boolean;
  acquireSingleInstanceLock?: () => boolean;
  onQuit?: () => void;
  bootstrapFailure?: Error;
  beforeRegisterIpc?: Promise<void>;
  afterCreateWindow?: Promise<void>;
} = {}) {
  vi.resetModules();
  const listeners = new Map<string, AppListener[]>();
  const sequence: string[] = [];
  const startupOrder: string[] = [];
  const beforeQuitEvents: Array<{
    preventDefault: ReturnType<typeof vi.fn>;
  }> = [];
  const emitBeforeQuit = () => {
    let prevented = false;
    const event = {
      preventDefault: vi.fn(() => {
        prevented = true;
      }),
    };
    beforeQuitEvents.push(event);
    for (const listener of listeners.get('before-quit') ?? []) {
      listener(event);
    }
    if (!prevented) sequence.push('default-exit');
    return event;
  };
  const emitSecondInstance = () => {
    const event = { preventDefault: vi.fn() };
    for (const listener of listeners.get('second-instance') ?? []) {
      listener(event);
    }
    return event;
  };
  const closing = createDeferred<void>();
  const failedClose = createDeferred<void>();
  const close = vi
    .fn()
    .mockImplementationOnce(() => {
      sequence.push('close:start');
      return failedClose.promise;
    })
    .mockImplementationOnce(() => {
      sequence.push('close:retry:start');
      return closing.promise;
    });
  const app = {
    isPackaged: false,
    requestSingleInstanceLock: vi.fn(() => {
      startupOrder.push('requestSingleInstanceLock');
      return acquireSingleInstanceLock?.() ?? hasSingleInstanceLock;
    }),
    whenReady: vi.fn(() => {
      startupOrder.push('whenReady');
      return Promise.resolve();
    }),
    on: vi.fn((event: string, listener: AppListener) => {
      startupOrder.push(`on:${event}`);
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    quit: vi.fn(() => {
      sequence.push('quit');
      onQuit?.();
      emitBeforeQuit();
    }),
  };
  const allWindows: WindowStub[] = [];
  class BrowserWindowMock {
    static getAllWindows = vi.fn(() => allWindows);

    constructor() {
      Object.assign(this, createWindowStub());
      allWindows.push(this as unknown as WindowStub);
    }
  }
  const trays: unknown[] = [];
  class TrayMock {
    on = vi.fn();
    setContextMenu = vi.fn();
    setToolTip = vi.fn();

    constructor() {
      trays.push(this);
    }
  }
  const bootstrapApplication = vi.fn(
    async ({ createMainWindow }: { createMainWindow: () => Promise<void> }) => {
      startupOrder.push('bootstrap');
      if (bootstrapFailure) {
        throw bootstrapFailure;
      }
      await beforeRegisterIpc;
      startupOrder.push('registerIpc');
      await createMainWindow();
      await afterCreateWindow;
      return { close };
    },
  );
  const registerPrivilegedMediaScheme = vi.fn();
  const showErrorBox = vi.fn();
  const loadRenderer = vi.fn(async () => {
    startupOrder.push('loadRenderer');
  });

  vi.doMock('electron', () => ({
    app,
    BrowserWindow: BrowserWindowMock,
    dialog: { showErrorBox },
    Menu: { buildFromTemplate: vi.fn(() => ({})) },
    protocol: {},
    Tray: TrayMock,
  }));
  vi.doMock('../../src/main/bootstrap', () => ({ bootstrapApplication }));
  vi.doMock('../../src/main/media', () => ({
    registerPrivilegedMediaScheme,
  }));
  vi.doMock('../../src/main/renderer', () => ({
    createRendererLoadFailureMessage: vi.fn(() => 'renderer failed'),
    loadRenderer,
    selectRendererTarget: vi.fn(() => ({})),
  }));
  vi.doMock('../../src/main/window-options', () => ({
    createWindowOptions: vi.fn(() => ({ icon: 'smo.ico' })),
  }));
  vi.doMock('../../src/main/window-controls', () => ({
    registerWindowControls: vi.fn(),
  }));

  return {
    app,
    listeners,
    sequence,
    startupOrder,
    beforeQuitEvents,
    emitBeforeQuit,
    emitSecondInstance,
    closing,
    failedClose,
    close,
    allWindows,
    trays,
    bootstrapApplication,
    registerPrivilegedMediaScheme,
    showErrorBox,
    loadRenderer,
    loadIndex: () => import('../../src/main/index'),
    cleanup: () => {
      vi.doUnmock('electron');
      vi.doUnmock('../../src/main/bootstrap');
      vi.doUnmock('../../src/main/media');
      vi.doUnmock('../../src/main/renderer');
      vi.doUnmock('../../src/main/window-options');
      vi.doUnmock('../../src/main/window-controls');
      vi.resetModules();
    },
  };
}

describe('tray lifecycle', () => {
  test('closing the window hides it without quitting or stopping services', () => {
    const { window, onQuit, createWindow } = createHarness();

    const event = window.emitClose();

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(window.hide).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();
    expect(createWindow).not.toHaveBeenCalled();
  });

  test.each(['tray click', 'open command'] as const)(
    'restores the existing window from %s',
    async (action) => {
      const { window, controller, createWindow, clickTray } = createHarness();

      if (action === 'tray click') {
        await clickTray();
      } else {
        await controller.open();
      }

      expect(window.show).toHaveBeenCalledTimes(1);
      expect(window.focus).toHaveBeenCalledTimes(1);
      expect(createWindow).not.toHaveBeenCalled();
    },
  );

  test('creates and attaches to a new window when the old one is destroyed', async () => {
    const {
      window,
      replacementWindow,
      createWindow,
      clickTray,
    } = createHarness();
    window.destroy();

    await clickTray();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(replacementWindow.show).toHaveBeenCalledTimes(1);
    expect(replacementWindow.focus).toHaveBeenCalledTimes(1);
    const event = replacementWindow.emitClose();
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(replacementWindow.hide).toHaveBeenCalledTimes(1);
  });

  test('shares one window creation across concurrent open commands', async () => {
    const {
      window,
      replacementWindow,
      controller,
      createWindow,
    } = createHarness();
    const creation = createDeferred<WindowStub>();
    createWindow.mockReturnValue(creation.promise);
    window.destroy();

    const first = controller.open();
    const second = controller.open();

    expect(second).toBe(first);
    expect(createWindow).toHaveBeenCalledTimes(1);
    creation.resolve(replacementWindow);
    await Promise.all([first, second]);
    expect(replacementWindow.show).toHaveBeenCalledTimes(1);
  });

  test('shares one window creation across tray and menu open commands', async () => {
    const {
      window,
      replacementWindow,
      controller,
      createWindow,
      clickTray,
    } = createHarness();
    const creation = createDeferred<WindowStub>();
    createWindow.mockReturnValue(creation.promise);
    window.destroy();

    const fromTray = clickTray();
    const fromMenu = controller.open();

    expect(createWindow).toHaveBeenCalledTimes(1);
    creation.resolve(replacementWindow);
    await Promise.all([fromTray, fromMenu]);
    expect(replacementWindow.show).toHaveBeenCalledTimes(1);
  });

  test('retries window creation after a failed open', async () => {
    const {
      window,
      replacementWindow,
      controller,
      createWindow,
    } = createHarness();
    const failure = new Error('window creation failed');
    createWindow
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(replacementWindow);
    window.destroy();

    await expect(controller.open()).rejects.toBe(failure);
    await controller.open();

    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(replacementWindow.show).toHaveBeenCalledTimes(1);
    expect(replacementWindow.focus).toHaveBeenCalledTimes(1);
  });

  test('does not show or reopen a window when quit happens during creation', async () => {
    const {
      window,
      replacementWindow,
      controller,
      createWindow,
      onQuit,
    } = createHarness();
    const creation = createDeferred<WindowStub>();
    createWindow.mockReturnValue(creation.promise);
    window.destroy();

    const opening = controller.open();
    controller.quit();
    creation.resolve(replacementWindow);
    await opening;
    await controller.open();

    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(replacementWindow.show).not.toHaveBeenCalled();
    expect(replacementWindow.focus).not.toHaveBeenCalled();
  });

  test('does not show or attach to a recreated window that is already destroyed', async () => {
    const {
      window,
      replacementWindow,
      controller,
      createWindow,
    } = createHarness();
    const creation = createDeferred<WindowStub>();
    createWindow.mockReturnValue(creation.promise);
    window.destroy();
    replacementWindow.destroy();

    const opening = controller.open();
    creation.resolve(replacementWindow);
    await opening;

    expect(replacementWindow.on).not.toHaveBeenCalled();
    expect(replacementWindow.show).not.toHaveBeenCalled();
    expect(replacementWindow.focus).not.toHaveBeenCalled();
  });

  test('requests quit only once across repeated exit commands', () => {
    const { controller, onQuit } = createHarness();

    controller.quit();
    controller.quit();

    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  test('allows a new quit request after service cleanup fails', () => {
    const { controller, onQuit } = createHarness();

    controller.quit();
    controller.handleQuitFailure();
    controller.quit();

    expect(onQuit).toHaveBeenCalledTimes(2);
  });

  test('does not quit directly when all windows are closed', () => {
    const { controller, onQuit } = createHarness();

    controller.handleWindowAllClosed();

    expect(onQuit).not.toHaveBeenCalled();
  });

  test('before-quit permits window closure without requesting another quit', () => {
    const { window, controller, onQuit } = createHarness();

    controller.handleBeforeQuit();
    controller.handleBeforeQuit();
    const event = window.emitClose();

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(window.hide).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
  });

});

describe('main process single instance and quit wiring', () => {
  test('releases the startup lock after bootstrap failure and can restart successfully', async () => {
    let lockHeld = false;
    const acquireSingleInstanceLock = () => {
      if (lockHeld) {
        return false;
      }
      lockHeld = true;
      return true;
    };
    const first = createMainProcessHarness({
      acquireSingleInstanceLock,
      onQuit: () => {
        lockHeld = false;
      },
      bootstrapFailure: new Error('injected bootstrap failure'),
    });

    try {
      await first.loadIndex();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(first.showErrorBox).toHaveBeenCalledTimes(1);
      expect(first.app.quit).toHaveBeenCalledTimes(1);
      expect(first.close).not.toHaveBeenCalled();
      expect(first.trays).toHaveLength(0);
      expect(lockHeld).toBe(false);

      const restarted = createMainProcessHarness({ acquireSingleInstanceLock });
      try {
        await restarted.loadIndex();
        await vi.waitFor(() => expect(restarted.trays).toHaveLength(1));

        expect(restarted.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
        expect(restarted.bootstrapApplication).toHaveBeenCalledTimes(1);
        expect(restarted.app.quit).not.toHaveBeenCalled();
        expect(restarted.showErrorBox).not.toHaveBeenCalled();
      } finally {
        restarted.cleanup();
      }
    } finally {
      first.cleanup();
    }
  });

  test('quits a secondary process without bootstrapping windows or tray', async () => {
    const harness = createMainProcessHarness({ hasSingleInstanceLock: false });

    try {
      await harness.loadIndex();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(harness.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      expect(harness.app.quit).toHaveBeenCalledTimes(1);
      expect(harness.app.whenReady).not.toHaveBeenCalled();
      expect(harness.app.on).not.toHaveBeenCalled();
      expect(harness.bootstrapApplication).not.toHaveBeenCalled();
      expect(harness.registerPrivilegedMediaScheme).not.toHaveBeenCalled();
      expect(harness.trays).toHaveLength(0);
      expect(harness.allWindows).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  test('registers second-instance before ready and restores the existing window once', async () => {
    const harness = createMainProcessHarness();

    try {
      await harness.loadIndex();
      await vi.waitFor(() => expect(harness.trays).toHaveLength(1));

      const lockOrder = harness.startupOrder.indexOf(
        'requestSingleInstanceLock',
      );
      const secondInstanceOrder = harness.startupOrder.indexOf(
        'on:second-instance',
      );
      const readyOrder = harness.startupOrder.indexOf('whenReady');
      expect(lockOrder).toBe(0);
      expect(secondInstanceOrder).toBeGreaterThan(lockOrder);
      expect(secondInstanceOrder).toBeLessThan(readyOrder);

      harness.emitSecondInstance();

      const window = harness.allWindows[0];
      expect(window.show).toHaveBeenCalledTimes(1);
      expect(window.focus).toHaveBeenCalledTimes(1);
      expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1);
      expect(harness.allWindows).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  test('defers an existing-window wake until tray initialization', async () => {
    const bootstrapFinish = createDeferred<void>();
    const harness = createMainProcessHarness({
      afterCreateWindow: bootstrapFinish.promise,
    });

    try {
      await harness.loadIndex();
      await vi.waitFor(() => expect(harness.allWindows).toHaveLength(1));
      expect(harness.trays).toHaveLength(0);

      harness.emitSecondInstance();

      const window = harness.allWindows[0];
      expect(window.show).not.toHaveBeenCalled();
      expect(window.focus).not.toHaveBeenCalled();
      bootstrapFinish.resolve(undefined);
      await vi.waitFor(() => {
        expect(window.show).toHaveBeenCalledTimes(1);
        expect(window.focus).toHaveBeenCalledTimes(1);
      });
      expect(harness.trays).toHaveLength(1);
      expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1);
    } finally {
      bootstrapFinish.resolve(undefined);
      harness.cleanup();
    }
  });

  test('coalesces early wakeups without creating windows before IPC registration', async () => {
    const ipcRegistration = createDeferred<void>();
    const harness = createMainProcessHarness({
      beforeRegisterIpc: ipcRegistration.promise,
    });

    try {
      await harness.loadIndex();
      await vi.waitFor(() =>
        expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1),
      );
      expect(harness.allWindows).toHaveLength(0);

      harness.emitSecondInstance();
      harness.emitSecondInstance();

      expect(harness.allWindows).toHaveLength(0);
      expect(harness.loadRenderer).not.toHaveBeenCalled();

      ipcRegistration.resolve(undefined);
      await vi.waitFor(() => expect(harness.trays).toHaveLength(1));

      expect(harness.allWindows).toHaveLength(1);
      expect(harness.allWindows[0].show).toHaveBeenCalledTimes(1);
      expect(harness.allWindows[0].focus).toHaveBeenCalledTimes(1);
      expect(harness.loadRenderer).toHaveBeenCalledTimes(1);
      expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1);
    } finally {
      ipcRegistration.resolve(undefined);
      harness.cleanup();
    }
  });

  test('loads the renderer after IPC registration and reuses the ready window', async () => {
    const ipcRegistration = createDeferred<void>();
    const harness = createMainProcessHarness({
      beforeRegisterIpc: ipcRegistration.promise,
    });

    try {
      await harness.loadIndex();
      await vi.waitFor(() =>
        expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1),
      );

      harness.emitSecondInstance();

      expect(harness.allWindows).toHaveLength(0);
      expect(harness.loadRenderer).not.toHaveBeenCalled();

      ipcRegistration.resolve(undefined);
      await vi.waitFor(() => expect(harness.trays).toHaveLength(1));

      const window = harness.allWindows[0];
      const ipcOrder = harness.startupOrder.indexOf('registerIpc');
      const rendererOrder = harness.startupOrder.indexOf('loadRenderer');
      expect(ipcOrder).toBeGreaterThanOrEqual(0);
      expect(rendererOrder).toBeGreaterThan(ipcOrder);
      expect(window.show).toHaveBeenCalledTimes(1);
      expect(window.focus).toHaveBeenCalledTimes(1);

      harness.emitSecondInstance();

      expect(window.show).toHaveBeenCalledTimes(2);
      expect(window.focus).toHaveBeenCalledTimes(2);
      expect(harness.allWindows).toHaveLength(1);
      expect(harness.loadRenderer).toHaveBeenCalledTimes(1);
      expect(harness.bootstrapApplication).toHaveBeenCalledTimes(1);
    } finally {
      ipcRegistration.resolve(undefined);
      harness.cleanup();
    }
  });

  test('index before-quit prevents repeated exits and permits only the post-cleanup internal quit', async () => {
    const harness = createMainProcessHarness();
    const {
      listeners,
      sequence,
      beforeQuitEvents,
      emitBeforeQuit,
      closing,
      failedClose,
      close,
      app,
    } = harness;

    try {
      await harness.loadIndex();
      await vi.waitFor(() => {
        expect(listeners.get('before-quit')).toHaveLength(1);
      });

      const firstEvent = emitBeforeQuit();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      failedClose.reject(new Error('injected service cleanup failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(app.quit).not.toHaveBeenCalled();

      const retryEvent = emitBeforeQuit();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
      const repeatedEvent = emitBeforeQuit();

      expect(retryEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(repeatedEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(2);
      expect(app.quit).not.toHaveBeenCalled();
      expect(sequence).toEqual(['close:start', 'close:retry:start']);

      sequence.push('close:finish');
      closing.resolve(undefined);
      await vi.waitFor(() => {
        expect(app.quit).toHaveBeenCalledTimes(1);
      });
      const internalQuitEvent = beforeQuitEvents.at(-1);

      expect(internalQuitEvent?.preventDefault).not.toHaveBeenCalled();
      expect(beforeQuitEvents).toHaveLength(4);
      expect(close).toHaveBeenCalledTimes(2);
      expect(sequence).toEqual([
        'close:start',
        'close:retry:start',
        'close:finish',
        'quit',
        'default-exit',
      ]);
    } finally {
      harness.cleanup();
    }
  });
});
