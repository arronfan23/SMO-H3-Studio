// @vitest-environment node

import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  downloadFile as realDownloadFile,
  type DownloadFileOptions,
} from '../../src/main/download';
import type { ImageRuntimeInspection } from '../../src/main/environment-setup';
import { ImageModelService } from '../../src/main/image-model-service';
import { MediaComponentService } from '../../src/main/media-components';
import {
  loadImageModelRegistry,
  type ImageModelDefinition,
  type ImageModelId,
} from '../../src/shared/image-models';

type DownloadFile = typeof realDownloadFile;
type InspectRuntime = (
  definition: ImageModelDefinition,
) => ImageRuntimeInspection | Promise<ImageRuntimeInspection>;

const modelData = {
  qwen: Buffer.from('small qwen fixture'),
  krea: Buffer.from('small krea fixture'),
  anima: Buffer.from('small anima fixture'),
  sharedVae: Buffer.from('small shared VAE fixture'),
} as const;

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

describe('ImageModelService', () => {
  let directory: string;
  let dataDirectory: string;
  let modelDirectory: string;
  let currentModelDirectory: string;
  let payloads: Map<string, Buffer>;
  let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'smo-image-models-'));
    dataDirectory = join(directory, 'data');
    modelDirectory = join(directory, 'environment-a', 'models', 'diffusion_models');
    currentModelDirectory = modelDirectory;
    payloads = new Map();
    fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      const data = payloads.get(url.pathname);
      if (!data) return new Response(null, { status: 404 });
      const range = new Headers(init?.headers).get('range');
      const match = range ? /^bytes=(\d+)-$/.exec(range) : null;
      if (match) {
        const start = Number(match[1]);
        return new Response(new Uint8Array(data.subarray(start)), {
          status: 206,
          headers: {
            'Content-Length': String(data.length - start),
            'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
          },
        });
      }
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: { 'Content-Length': String(data.length) },
      });
    });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function makeDefinitions(): ImageModelDefinition[] {
    const makeModel = (
      id: ImageModelId,
      family: ImageModelDefinition['family'],
      files: Array<[string, Buffer]>,
      requiredNodes: string[],
    ): ImageModelDefinition => {
      const source = `fixtures/${id}`;
      const revision = sha256(`revision:${id}`).slice(0, 40);
      const modelFiles = files.map(([path, data]) => {
        const url = `https://models.test/${id}/${path}`;
        payloads.set(new URL(url).pathname, data);
        return {
          url,
          path,
          size: data.length,
          sha256: sha256(data),
          source,
        };
      });
      return {
        id,
        displayName: id,
        version: 'test',
        purpose: `${id} test model`,
        tags: ['test'],
        family,
        source,
        sourceUrl: `https://models.test/${id}`,
        license: 'test-license',
        licenseUrl: `https://models.test/${id}/license`,
        revision,
        files: modelFiles,
        totalBytes: modelFiles.reduce((total, file) => total + file.size, 0),
        recommendedVramGiB: 8,
        requiredNodes,
        workflowFile: `${id}.json`,
        defaultSteps: 8,
        minSteps: 1,
        maxSteps: 100,
        runtimeSupported: true,
      };
    };

    return [
      makeModel(
        'qwen-image-2.1',
        'qwen',
        [['diffusion_models/qwen.safetensors', modelData.qwen]],
        ['QwenImage21Cache'],
      ),
      makeModel(
        'krea2-turbo',
        'krea',
        [
          ['diffusion_models/krea.safetensors', modelData.krea],
          ['vae/shared.safetensors', modelData.sharedVae],
        ],
        ['KreaLoader', 'SaveImageAdvanced'],
      ),
      makeModel(
        'anima-turbo',
        'anima',
        [
          ['diffusion_models/anima.safetensors', modelData.anima],
          ['vae/shared.safetensors', modelData.sharedVae],
        ],
        ['AnimaLoader', 'SaveImageAdvanced'],
      ),
    ];
  }

  function destination(path: string, root = currentModelDirectory): string {
    return join(dirname(root), ...path.split('/'));
  }

  function createHarness(
    options: {
      definitions?: ImageModelDefinition[];
      download?: DownloadFile;
      inspect?: InspectRuntime;
    } = {},
  ) {
    const definitions = options.definitions ?? makeDefinitions();
    const download = vi.fn<DownloadFile>(async (downloadOptions) =>
      (options.download ?? realDownloadFile)({
        ...downloadOptions,
        fetch: fetchMock,
      }),
    );
    const inspect = vi.fn<InspectRuntime>(
      options.inspect ?? (() => ({ missingNodes: [], error: null })),
    );
    const qwenDefinition = definitions[0];
    const mediaComponents = new MediaComponentService({
      dataDirectory,
      modelDirectory: () => currentModelDirectory,
      manifest: {
        version: 1,
        components: {
          image: {
            id: 'image',
            target: 'comfy-models',
            revisions: { [qwenDefinition.source]: qwenDefinition.revision },
            files: qwenDefinition.files,
            totalBytes: qwenDefinition.totalBytes,
          },
        },
      },
      downloadFile: download,
      downloadRetryDelay: async () => undefined,
      inspectImageRuntime: () => inspect(qwenDefinition),
    });
    const service = new ImageModelService({
      dataDirectory,
      definitions,
      mediaComponents,
      modelDirectory: () => currentModelDirectory,
      inspectImageRuntime: inspect,
      downloadFile: download,
      downloadRetryDelay: async () => undefined,
    });
    return { definitions, download, fetchMock, inspect, mediaComponents, service };
  }

  async function writeInstalledFiles(definition: ImageModelDefinition): Promise<void> {
    for (const file of definition.files) {
      const path = destination(file.path);
      const data = payloads.get(new URL(file.url).pathname);
      if (!data) throw new Error(`Missing fixture payload for ${file.url}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    }
  }

  test.each(['krea2-turbo', 'anima-turbo'] as const)(
    '%s installs only from its official registry file URLs',
    async (modelId) => {
      const definitions = loadImageModelRegistry();
      const download: DownloadFile = async (options) => ({
        resumed: false,
        bytes: options.expectedSize,
        sha256: options.expectedSha256,
      });
      const harness = createHarness({ definitions, download });
      const definition = definitions.find((model) => model.id === modelId)!;

      await harness.service.install(modelId);

      const requestedUrls = harness.download.mock.calls.map(([options]) => options.url);
      expect(requestedUrls).toEqual(definition.files.map((file) => file.url));
      expect(requestedUrls.every((url) => {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname === 'huggingface.co';
      })).toBe(true);
      expect(requestedUrls.some((url) => url.includes('hf-mirror'))).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(['krea2-turbo', 'anima-turbo'] as const)(
    '%s does not reuse an interrupted hf-mirror source',
    async (modelId) => {
      const definitions = loadImageModelRegistry();
      const download: DownloadFile = async (options) => ({
        resumed: false,
        bytes: options.expectedSize,
        sha256: options.expectedSha256,
      });
      const harness = createHarness({ definitions, download });
      const definition = definitions.find((model) => model.id === modelId)!;
      const firstFile = definition.files[0];
      const officialUrl = new URL(firstFile.url);
      const fileDestination = destination(firstFile.path);
      await mkdir(dirname(fileDestination), { recursive: true });
      await writeFile(
        `${fileDestination}.part.source`,
        `https://hf-mirror.com${officialUrl.pathname}${officialUrl.search}`,
      );

      await harness.service.install(modelId);

      const requestedUrls = harness.download.mock.calls.map(([options]) => options.url);
      expect(requestedUrls).toEqual(definition.files.map((file) => file.url));
      expect(requestedUrls.some((url) => url.includes('hf-mirror'))).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test('restores offline, cancels with a resumable partial, and keeps model states independent', async () => {
    const started = deferred();
    const prefix = modelData.krea.subarray(0, 5);
    let interrupt = true;
    const download: DownloadFile = async (options) => {
      if (interrupt) {
        interrupt = false;
        await mkdir(dirname(options.destination), { recursive: true });
        await writeFile(`${options.destination}.part`, prefix);
        options.onProgress?.({
          downloadedBytes: prefix.length,
          totalBytes: options.expectedSize,
          path: options.destination,
        });
        started.resolve();
        return new Promise((_, reject) => {
          const abort = () => reject(options.signal?.reason ?? new Error('cancelled'));
          if (options.signal?.aborted) abort();
          options.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return realDownloadFile(options);
    };
    const harness = createHarness({ download });
    const unrelatedAsset = join(directory, 'assets', 'reference.png');
    const otherPartial = `${destination('diffusion_models/anima.safetensors')}.part`;
    await mkdir(dirname(unrelatedAsset), { recursive: true });
    await writeFile(unrelatedAsset, 'keep asset');
    await mkdir(dirname(otherPartial), { recursive: true });
    await writeFile(otherPartial, 'keep other model partial');

    await harness.service.restore('krea2-turbo');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.service.getState('krea2-turbo').status).toBe('missing');

    const installing = harness.service.install('krea2-turbo');
    await started.promise;
    await harness.service.cancel('krea2-turbo');
    await expect(installing).rejects.toThrow(/cancelled/i);
    expect(harness.service.getState('krea2-turbo').status).toBe('missing');
    const partial = `${destination('diffusion_models/krea.safetensors')}.part`;
    expect(await readFile(partial)).toEqual(prefix);
    expect(await readFile(unrelatedAsset, 'utf8')).toBe('keep asset');
    expect(await readFile(otherPartial, 'utf8')).toBe('keep other model partial');

    await harness.service.install('krea2-turbo');
    expect(harness.service.getState('krea2-turbo').status).toBe('ready');
    expect(harness.service.getState('anima-turbo').status).toBe('missing');
    expect(
      fetchMock.mock.calls.some(([, init]) =>
        new Headers(init?.headers).get('range') === `bytes=${prefix.length}-`,
      ),
    ).toBe(true);
    expect(await exists(partial)).toBe(false);
  });

  test('rejects a SHA256 mismatch and leaves a retryable failed state', async () => {
    const harness = createHarness();
    const file = harness.definitions[1].files[0];
    payloads.set(new URL(file.url).pathname, Buffer.alloc(file.size, 'x'));

    await expect(harness.service.install('krea2-turbo')).rejects.toThrow(/sha256/i);
    expect(harness.service.getState('krea2-turbo')).toMatchObject({
      status: 'failed',
      active: false,
      error: expect.stringMatching(/sha256/i),
    });
    expect(await exists(destination(file.path))).toBe(false);
  });

  test('allows an explicit install retry after a download failure', async () => {
    let fail = true;
    const download: DownloadFile = async (options) => {
      if (fail) throw new Error('injected image download failure');
      return realDownloadFile(options);
    };
    const harness = createHarness({ download });

    await expect(harness.service.install('anima-turbo')).rejects.toThrow(
      'injected image download failure',
    );
    expect(harness.service.getState('anima-turbo').status).toBe('failed');

    fail = false;
    await expect(harness.service.install('anima-turbo')).resolves.toMatchObject({
      status: 'ready',
      error: null,
    });
  });

  test.each(['qwen-image-2.1', 'krea2-turbo'] as const)(
    'revalidates %s after cancelling its active install',
    async (modelId) => {
      const started = deferred();
      const download: DownloadFile = async (options) => {
        started.resolve();
        return new Promise((_, reject) => {
          const abort = () => reject(options.signal?.reason ?? new Error('cancelled'));
          if (options.signal?.aborted) abort();
          options.signal?.addEventListener('abort', abort, { once: true });
        });
      };
      const harness = createHarness({ download });

      const installing = harness.service.install(modelId);
      await started.promise;
      await harness.service.cancel(modelId);
      const restoring = harness.service.restore(modelId);

      await expect(installing).rejects.toThrow(/cancelled/i);
      await expect(restoring).resolves.toMatchObject({
        modelId,
        status: 'missing',
        active: false,
      });
      expect(harness.service.getState(modelId).status).toBe('missing');
    },
  );

  test('rejects duplicate installation without cancelling the active flight', async () => {
    const started = deferred();
    const release = deferred();
    const download: DownloadFile = async (options) => {
      started.resolve();
      await release.promise;
      return realDownloadFile(options);
    };
    const harness = createHarness({ download });

    const installing = harness.service.install('krea2-turbo');
    await started.promise;
    await expect(harness.service.install('krea2-turbo')).rejects.toThrow(
      /already installing/i,
    );
    expect(harness.service.getState('krea2-turbo')).toMatchObject({
      status: 'installing',
      active: true,
    });

    release.resolve();
    await expect(installing).resolves.toMatchObject({ status: 'ready' });
  });

  test('rejects registry paths that traverse outside the model root', () => {
    const definitions = makeDefinitions();
    definitions[1].files[0].path = '../escape.safetensors';

    expect(() => createHarness({ definitions })).toThrow(/path|traversal/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('invalidates ready state when the environment model directory changes', async () => {
    const harness = createHarness();
    await harness.service.install('krea2-turbo');
    expect(harness.service.getState('krea2-turbo').status).toBe('ready');

    currentModelDirectory = join(
      directory,
      'environment-b',
      'models',
      'diffusion_models',
    );
    expect(harness.service.getState('krea2-turbo')).toMatchObject({
      status: 'missing',
      downloadedBytes: 0,
      active: false,
    });
    expect(harness.service.getState('anima-turbo').status).toBe('missing');
    expect(await exists(destination('diffusion_models/krea.safetensors', modelDirectory))).toBe(
      true,
    );
  });

  test('checks each model requiredNodes without network or cross-model failures', async () => {
    const definitions = makeDefinitions();
    await Promise.all(definitions.slice(1).map(writeInstalledFiles));
    const inspect = vi.fn<InspectRuntime>((definition) => {
      const missingNodes = definition.id === 'krea2-turbo'
        ? definition.requiredNodes.filter((node) => node === 'KreaLoader')
        : [];
      return {
        missingNodes,
        error: missingNodes.length > 0 ? `Missing ${definition.displayName} runtime` : null,
      };
    });
    const harness = createHarness({ definitions, inspect });

    await expect(harness.service.restore('krea2-turbo')).resolves.toMatchObject({
      status: 'failed',
      error: 'Missing krea2-turbo runtime',
    });
    await expect(harness.service.restore('anima-turbo')).resolves.toMatchObject({
      status: 'ready',
    });
    expect(inspect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'krea2-turbo', requiredNodes: definitions[1].requiredNodes }),
      { operation: 'restore' },
    );
    expect(inspect).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'anima-turbo', requiredNodes: definitions[2].requiredNodes }),
      { operation: 'restore' },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('lists registry definitions in Qwen, Krea, Anima order', () => {
    const harness = createHarness();

    expect(harness.service.list()).toEqual(harness.definitions);
    expect(harness.service.list().map((definition) => definition.id)).toEqual([
      'qwen-image-2.1',
      'krea2-turbo',
      'anima-turbo',
    ]);
  });

  test('maps Qwen directly to the existing image component state', async () => {
    const harness = createHarness();

    await harness.service.install('qwen-image-2.1');
    expect(harness.service.getState('qwen-image-2.1')).toEqual({
      ...harness.mediaComponents.getState('image'),
      modelId: 'qwen-image-2.1',
    });
    expect(harness.service.getState('krea2-turbo').status).toBe('missing');
    expect(harness.service.getState('anima-turbo').status).toBe('missing');

    const calls = fetchMock.mock.calls.length;
    await expect(harness.service.restore('qwen-image-2.1')).resolves.toMatchObject({
      status: 'ready',
      modelId: 'qwen-image-2.1',
    });
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  test('does not treat a shared VAE as proof that another model is ready', async () => {
    const harness = createHarness();
    await harness.service.install('krea2-turbo');

    await expect(harness.service.restore('krea2-turbo')).resolves.toMatchObject({
      status: 'ready',
    });
    await expect(harness.service.restore('anima-turbo')).resolves.toMatchObject({
      status: 'missing',
    });
    expect(harness.service.getState('krea2-turbo').status).toBe('ready');
    expect(harness.service.getState('anima-turbo').status).toBe('missing');
  });

  test('serializes installations that share VAE files and partial metadata', async () => {
    const sharedStarted = deferred();
    const releaseShared = deferred();
    let sharedWriters = 0;
    let maximumSharedWriters = 0;
    const download: DownloadFile = async (options) => {
      const shared = options.destination === destination('vae/shared.safetensors');
      if (!shared) return realDownloadFile(options);
      sharedWriters += 1;
      maximumSharedWriters = Math.max(maximumSharedWriters, sharedWriters);
      try {
        if (options.url.includes('/krea2-turbo/')) {
          sharedStarted.resolve();
          await releaseShared.promise;
        }
        return await realDownloadFile(options);
      } finally {
        sharedWriters -= 1;
      }
    };
    const harness = createHarness({ download });

    const kreaInstall = harness.service.install('krea2-turbo');
    await sharedStarted.promise;
    const animaInstall = harness.service.install('anima-turbo');
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        harness.download.mock.calls.some(([options]) =>
          options.url.includes('/anima-turbo/'),
        ),
      ).toBe(false);
      expect(maximumSharedWriters).toBe(1);
    } finally {
      releaseShared.resolve();
    }
    await Promise.all([kreaInstall, animaInstall]);

    expect(maximumSharedWriters).toBe(1);
    expect(harness.service.getState('krea2-turbo').status).toBe('ready');
    expect(harness.service.getState('anima-turbo').status).toBe('ready');
    expect(await readFile(destination('vae/shared.safetensors'))).toEqual(
      modelData.sharedVae,
    );
  });

  test('keeps shared writes locked when a queued install is cancelled and retried', async () => {
    const sharedStarted = deferred();
    const releaseShared = deferred();
    let sharedWriters = 0;
    let maximumSharedWriters = 0;
    const download: DownloadFile = async (options) => {
      const shared = options.destination === destination('vae/shared.safetensors');
      if (!shared) return realDownloadFile(options);
      sharedWriters += 1;
      maximumSharedWriters = Math.max(maximumSharedWriters, sharedWriters);
      try {
        if (options.url.includes('/krea2-turbo/')) {
          sharedStarted.resolve();
          await releaseShared.promise;
        }
        return await realDownloadFile(options);
      } finally {
        sharedWriters -= 1;
      }
    };
    const harness = createHarness({ download });

    const kreaInstall = harness.service.install('krea2-turbo');
    await sharedStarted.promise;
    const queuedInstall = harness.service.install('anima-turbo');
    let retry: Promise<unknown> | undefined;
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await harness.service.cancel('anima-turbo');
      await expect(queuedInstall).rejects.toThrow(/cancelled/i);
      expect(harness.service.getState('anima-turbo').status).toBe('missing');

      retry = harness.service.install('anima-turbo');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(maximumSharedWriters).toBe(1);
    } finally {
      releaseShared.resolve();
      await kreaInstall;
      await retry;
    }

    await expect(retry).resolves.toMatchObject({ status: 'ready' });
    expect(maximumSharedWriters).toBe(1);
  });

  test.each([
    { cancelAll: false, expectedStatus: 'ready' as const },
    { cancelAll: true, expectedStatus: 'missing' as const },
  ])(
    'uses current adapter state after queued cancellation when cancelAll=$cancelAll',
    async ({ cancelAll, expectedStatus }) => {
      const inspections: Array<ReturnType<typeof deferred<ImageRuntimeInspection>>> = [];
      const inspect: InspectRuntime = (definition) => {
        if (definition.id !== 'krea2-turbo') {
          return { missingNodes: [], error: null };
        }
        const inspection = deferred<ImageRuntimeInspection>();
        inspections.push(inspection);
        return inspection.promise;
      };
      const downloadStarted = deferred();
      const download: DownloadFile = async (options) => {
        downloadStarted.resolve();
        return new Promise((_, reject) => {
          const abort = () => reject(options.signal?.reason ?? new Error('cancelled'));
          if (options.signal?.aborted) abort();
          options.signal?.addEventListener('abort', abort, { once: true });
        });
      };
      const harness = createHarness({ download, inspect });
      await writeInstalledFiles(harness.definitions[1]);

      const animaInstall = harness.service.install('anima-turbo');
      await downloadStarted.promise;
      const restoring = harness.service.restore('krea2-turbo');
      await vi.waitFor(() => expect(inspections).toHaveLength(1));
      const queued = harness.service.install('krea2-turbo');
      await harness.service.cancel('krea2-turbo');
      if (cancelAll) harness.service.cancelAll();
      await expect(queued).rejects.toThrow(/cancelled/i);

      inspections[0].resolve({ missingNodes: [], error: null });
      let restoreError: unknown;
      const restored = await restoring.catch((error: unknown) => {
        restoreError = error;
        return null;
      });
      if (!cancelAll) harness.service.cancel('anima-turbo');
      await expect(animaInstall).rejects.toThrow(/cancelled/i);

      if (cancelAll) {
        expect(restored).toBeNull();
        expect(restoreError).toBeInstanceOf(Error);
        expect((restoreError as Error).message).toMatch(/cancel/i);
      } else {
        expect(restoreError).toBeUndefined();
        expect(restored).toMatchObject({ status: 'ready' });
      }
      expect(harness.service.getState('krea2-turbo').status).toBe(expectedStatus);
    },
  );
});
