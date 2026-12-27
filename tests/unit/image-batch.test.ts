// @vitest-environment node

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  ComfyClient,
  ComfyOutputFile,
  ComfySubmitResult,
} from '../../src/main/comfy';
import {
  ImageBatchCoordinator,
  type ImageBatchCoordinatorOptions,
} from '../../src/main/image-batch';
import {
  createImageGenerationHandler,
  createImageGenerationStartFailureRecorder,
  type ImageGenerationHandlerOptions,
} from '../../src/main/image-generation';
import type { ImageWorkflowGraph } from '../../src/main/image-workflow';
import { JobCoordinator, type JobEvent } from '../../src/main/jobs';
import { MediaRegistry } from '../../src/main/media';
import { Store } from '../../src/main/store';
import { parseImageReuseParameters } from '../../src/shared/image-reuse';
import { loadImageModelRegistry } from '../../src/shared/image-models';
import type {
  ImageGenerationRequest,
  Work,
  WorkStatus,
} from '../../src/shared/types';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeComfyClient {
  readonly submissions: ImageWorkflowGraph[] = [];
  readonly waits: string[] = [];
  readonly cancellations: Array<string | undefined> = [];
  readonly gates: Array<Deferred<void>>;
  failOnItem?: number;

  constructor(gateCount = 0) {
    this.gates = Array.from({ length: gateCount }, () => deferred());
  }

  async uploadFile(): Promise<string> {
    throw new Error('Unexpected image upload');
  }

  async submit(graph: unknown): Promise<ComfySubmitResult> {
    this.submissions.push(structuredClone(graph) as ImageWorkflowGraph);
    return {
      prompt_id: `image-prompt-${this.submissions.length}`,
      number: this.submissions.length,
      node_errors: {},
    };
  }

  async waitForCompletion(promptId: string): Promise<void> {
    this.waits.push(promptId);
    const index = Number(promptId.slice('image-prompt-'.length));
    await this.gates[index - 1]?.promise;
    if (this.failOnItem === index) {
      throw new Error(`Injected image failure ${index}`);
    }
  }

  async history(promptId: string): Promise<ComfyOutputFile[]> {
    const index = Number(promptId.slice('image-prompt-'.length));
    const graph = this.submissions[index - 1];
    const outputNodeId = Object.keys(graph).find(
      (id) => graph[id].class_type === 'SaveImageAdvanced',
    )!;
    const prefix = String(graph[outputNodeId].inputs.filename_prefix);
    const workId = prefix.slice(prefix.lastIndexOf('/') + 1);
    return [{
      nodeId: outputNodeId,
      kind: 'images',
      filename: `${workId}_00001.png`,
      subfolder: 'SMO-Image',
      type: 'output',
    }];
  }

  async cancel(promptId?: string): Promise<void> {
    this.cancellations.push(promptId);
    if (promptId === undefined) return;
    const index = Number(promptId.slice('image-prompt-'.length));
    this.gates[index - 1]?.reject(new Error('ComfyUI execution interrupted'));
  }
}

interface HarnessOptions {
  gateCount?: number;
  randomSeed?: () => number;
  onEvent?: (event: JobEvent) => void;
  startImage?: ImageBatchCoordinatorOptions['startImage'];
  mediaRegistry?: ImageGenerationHandlerOptions['mediaRegistry'];
  notReadyOnCheck?: number;
  errorReporter?: (error: unknown) => void;
}

const cleanups: Array<() => void | Promise<void>> = [];
const workflowsDirectory = fileURLToPath(
  new URL('../../resources/workflows/', import.meta.url),
);

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smo-image-batch-'));
  const outputDirectory = join(directory, 'output');
  const store = new Store(':memory:');
  const comfy = new FakeComfyClient(options.gateCount ?? 0);
  const mediaRegistry = new MediaRegistry({
    avatarsDirectory: join(directory, 'avatars'),
    outputDirectory,
  });
  let workSequence = 0;
  let batchSequence = 0;
  let readyCheck = 0;
  const events: JobEvent[] = [];
  const jobCoordinator = new JobCoordinator({
    onEvent: (event) => {
      events.push(event);
      store.updateWork(event.id, {
        status: event.status,
        ...(event.status === 'failed'
          ? {
              error: event.error instanceof Error
                ? event.error.message
                : String(event.error),
            }
          : {}),
      });
      options.onEvent?.(event);
    },
  });
  const imageGenerationOptions = {
    store,
    comfy,
    mediaRegistry: options.mediaRegistry ?? mediaRegistry,
    imageModels: {
      list: () => loadImageModelRegistry(),
      getState: (modelId) => {
        readyCheck += 1;
        return {
          id: 'image',
          modelId,
          status: options.notReadyOnCheck === readyCheck ? 'missing' : 'ready',
          downloadedBytes: 100,
          totalBytes: 100,
          currentFile: null,
          error: null,
          active: false,
        };
      },
    },
    jobCoordinator,
    workflowsDirectory,
    outputDirectory,
    uploadsDirectory: join(directory, 'uploads'),
    ensureReady: async () => undefined,
    idGenerator: () => `work-${++workSequence}`,
  } satisfies ImageGenerationHandlerOptions;
  const realStartImage = createImageGenerationHandler(imageGenerationOptions);
  const coordinator = new ImageBatchCoordinator({
    startImage: options.startImage ?? realStartImage,
    jobCoordinator,
    recordStartFailure: createImageGenerationStartFailureRecorder(
      imageGenerationOptions,
    ),
    idGenerator: () => `batch-${++batchSequence}`,
    ...(options.randomSeed === undefined
      ? {}
      : { randomSeed: options.randomSeed }),
    errorReporter: options.errorReporter ?? (() => undefined),
  });

  cleanups.push(async () => {
    for (const gate of comfy.gates) gate.resolve();
    await coordinator.close().catch(() => undefined);
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  return {
    comfy,
    coordinator,
    directory,
    events,
    jobCoordinator,
    mediaRegistry,
    outputDirectory,
    store,
  };
}

function request(
  overrides: Partial<ImageGenerationRequest> = {},
): ImageGenerationRequest {
  return {
    mode: 'image',
    prompt: '顺序批量生成测试',
    width: 1024,
    height: 1024,
    seed: 42,
    steps: 8,
    batchCount: 3,
    seedMode: 'increment',
    ...overrides,
  };
}

function batchWorks(store: Store, batchId: string): Work[] {
  return store.listWorks()
    .filter((work) => work.metadata?.batchId === batchId)
    .sort((left, right) =>
      Number(left.metadata?.batchIndex) - Number(right.metadata?.batchIndex),
    );
}

async function waitForStatus(
  store: Store,
  id: string,
  status: WorkStatus,
): Promise<Work> {
  await vi.waitFor(() => expect(store.getWork(id)?.status).toBe(status), {
    timeout: 1_000,
    interval: 5,
  });
  return store.getWork(id)!;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe('ImageBatchCoordinator', () => {
  test.each([
    {
      seedMode: 'increment' as const,
      baseSeed: 42,
      itemSeeds: [42, 43, 44],
    },
    {
      seedMode: 'random' as const,
      baseSeed: 987654,
      itemSeeds: [7, 2 ** 48, 99],
    },
  ])('reuses the original $seedMode batch seed from real first and later work snapshots', async ({
    seedMode,
    baseSeed,
    itemSeeds,
  }) => {
    let seedIndex = 0;
    const randomSeed = vi.fn(() => itemSeeds[seedIndex++]);
    const harness = await createHarness({ randomSeed });

    const started = await harness.coordinator.start(request({
      seed: baseSeed,
      seedMode,
      batchCount: 3,
    }));
    await expect(started.completion).resolves.toMatchObject({
      seeds: itemSeeds,
      completed: 3,
      current: 3,
    });
    const works = batchWorks(harness.store, started.batchId);
    expect(works.map((work) => work.metadata?.batchIndex)).toEqual([1, 2, 3]);
    expect(works.map((work) => work.metadata?.request)).toMatchObject(
      itemSeeds.map((seed) => ({ seed, batchCount: 1, seedMode: 'increment' })),
    );

    const reused = works.map((work) => parseImageReuseParameters(work));

    expect(reused.map((parameters) => ({
      seed: parameters.seed,
      seedMode: parameters.seedMode,
      batchCount: parameters.batchCount,
    }))).toEqual(works.map(() => ({
      seed: baseSeed,
      seedMode,
      batchCount: 3,
    })));
    for (const work of works) {
      expect(work.metadata).toMatchObject({
        batchBaseSeed: baseSeed,
        batchSeedMode: seedMode,
        batchTotal: 3,
      });
    }
  });

  test('returns the first work id immediately, then runs increment seeds in strict terminal order', async () => {
    const harness = await createHarness({ gateCount: 3 });
    let completionSettled = false;

    const started = await harness.coordinator.start(request());
    void started.completion.then(() => {
      completionSettled = true;
    });

    expect(started).toMatchObject({ id: 'work-1', batchId: 'batch-1' });
    expect(completionSettled).toBe(false);
    expect(harness.coordinator.state).toMatchObject({
      batchId: 'batch-1',
      current: 1,
      total: 3,
      completed: 0,
      status: 'running',
    });
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));
    expect(harness.comfy.submissions[0]['458'].inputs.seed).toBe(42);

    harness.comfy.gates[0].resolve();
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(2));
    expect((await waitForStatus(harness.store, 'work-1', 'done')).outputPath)
      .toBe(join(harness.outputDirectory, 'SMO-Image', 'work-1_00001.png'));
    expect(harness.comfy.submissions[1]['458'].inputs.seed).toBe(43);
    expect(harness.comfy.submissions).toHaveLength(2);

    harness.comfy.gates[1].resolve();
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(3));
    await waitForStatus(harness.store, 'work-2', 'done');
    expect(harness.comfy.submissions[2]['458'].inputs.seed).toBe(44);

    harness.comfy.gates[2].resolve();
    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43, 44],
      completed: 3,
      current: 3,
    });

    expect(batchWorks(harness.store, started.batchId).map((work) => work.status))
      .toEqual(['done', 'done', 'done']);
    for (const work of batchWorks(harness.store, started.batchId)) {
      expect(work.metadata).toMatchObject({
        batchId: started.batchId,
        batchIndex: Number(work.id.slice('work-'.length)),
        batchTotal: 3,
        modelId: 'qwen-image-2.1',
        workflowVersion: 'qwen-image-2-1.json',
        request: {
          batchCount: 1,
          seedMode: 'increment',
          seed: 41 + Number(work.id.slice('work-'.length)),
        },
      });
      expect(work.outputPath).toBe(
        join(harness.outputDirectory, 'SMO-Image', `${work.id}_00001.png`),
      );
    }
  });

  test('uses a fresh injected non-negative safe random seed for every item', async () => {
    const seeds = [0, 2 ** 48, Number.MAX_SAFE_INTEGER];
    const randomSeed = vi.fn(() => seeds.shift()!);
    const harness = await createHarness({ randomSeed });

    const started = await harness.coordinator.start(request({
      seed: Number.MAX_SAFE_INTEGER,
      seedMode: 'random',
    }));

    await expect(started.completion).resolves.toEqual({
      seeds: [0, 2 ** 48, Number.MAX_SAFE_INTEGER],
      completed: 3,
      current: 3,
    });
    expect(randomSeed).toHaveBeenCalledTimes(3);
    expect(harness.comfy.submissions.map((graph) => graph['458'].inputs.seed))
      .toEqual([0, 2 ** 48, Number.MAX_SAFE_INTEGER]);
    for (const work of batchWorks(harness.store, started.batchId)) {
      expect(work.metadata?.request).toMatchObject({
        batchCount: 1,
        seedMode: 'increment',
      });
    }
  });

  test.each([1, 20])('supports a batch of %i image(s)', async (batchCount) => {
    const harness = await createHarness();

    const started = await harness.coordinator.start(request({
      seed: 0,
      batchCount,
    }));

    await expect(started.completion).resolves.toEqual({
      seeds: Array.from({ length: batchCount }, (_, index) => index),
      completed: batchCount,
      current: batchCount,
    });
    expect(harness.comfy.submissions).toHaveLength(batchCount);
    expect(batchWorks(harness.store, started.batchId)).toHaveLength(batchCount);
  });

  test.each([0, 21, 1.5])('rejects batchCount %s before creating work', async (batchCount) => {
    const harness = await createHarness();

    await expect(harness.coordinator.start(request({ batchCount })))
      .rejects.toThrow(/batchCount|batch count/i);

    expect(harness.store.listWorks()).toEqual([]);
    expect(harness.comfy.submissions).toEqual([]);
    expect(harness.coordinator.state).toBeNull();
  });

  test('rejects increment seed overflow before starting the first item', async () => {
    const harness = await createHarness();

    await expect(harness.coordinator.start(request({
      seed: Number.MAX_SAFE_INTEGER - 1,
      batchCount: 3,
    }))).rejects.toThrow(/seed|overflow|safe integer/i);

    expect(harness.store.listWorks()).toEqual([]);
    expect(harness.comfy.submissions).toEqual([]);
  });

  test('stops after the second item fails and retains completed and failed works', async () => {
    const harness = await createHarness({ gateCount: 2 });
    harness.comfy.failOnItem = 2;
    const started = await harness.coordinator.start(request());
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));

    harness.comfy.gates[0].resolve();
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(2));
    harness.comfy.gates[1].resolve();

    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43],
      completed: 1,
      current: 2,
      failedWorkId: 'work-2',
      error: 'Injected image failure 2',
    });
    const works = batchWorks(harness.store, started.batchId);
    expect(works.map((work) => work.status)).toEqual(['done', 'failed']);
    expect(works[0].outputPath).toBe(
      join(harness.outputDirectory, 'SMO-Image', 'work-1_00001.png'),
    );
    expect(works[1].error).toBe('Injected image failure 2');
    expect(harness.comfy.submissions).toHaveLength(2);
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      failedWorkId: 'work-2',
      completed: 1,
      current: 2,
      error: 'Injected image failure 2',
    });
  });

  test('does not duplicate a failed work when enqueue loses the activeCount race', async () => {
    const harness = await createHarness();
    vi.spyOn(harness.jobCoordinator, 'enqueue').mockImplementation(() => {
      throw new Error('Another generation is already running');
    });

    await expect(harness.coordinator.start(request())).rejects.toThrow(
      'Another generation is already running',
    );

    expect(harness.store.listWorks()).toHaveLength(1);
    expect(harness.store.getWork('work-1')).toMatchObject({
      status: 'failed',
      error: 'Another generation is already running',
      metadata: { batchId: 'batch-1', batchIndex: 1 },
    });
    await expect(harness.coordinator.completion).resolves.toEqual({
      seeds: [42],
      completed: 0,
      current: 1,
      failedWorkId: 'work-1',
      error: 'Another generation is already running',
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      failedWorkId: 'work-1',
      error: 'Another generation is already running',
    });
  });

  test('records exactly one failed second work when activeCount changes during reference authorization', async () => {
    const authorizationStarted = deferred();
    const authorizationGate = deferred();
    let authorizationCount = 0;
    let harness!: Awaited<ReturnType<typeof createHarness>>;
    const isSelectedImage = vi.fn(async (path: string) => {
      authorizationCount += 1;
      if (authorizationCount === 2) {
        authorizationStarted.resolve();
        await authorizationGate.promise;
      }
      return harness.mediaRegistry.isSelectedImage(path);
    });
    harness = await createHarness({
      gateCount: 1,
      mediaRegistry: { isSelectedImage },
    });
    const referencePath = join(harness.directory, 'reference.png');
    await writeFile(referencePath, 'reference-image-bytes');
    await harness.mediaRegistry.authorizeSelectedImage(referencePath);
    vi.spyOn(harness.comfy, 'uploadFile').mockResolvedValue('reference.png');

    const started = await harness.coordinator.start(request({
      batchCount: 2,
      referenceImagePaths: [referencePath],
    }));
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));
    harness.comfy.gates[0].resolve();
    await authorizationStarted.promise;
    const activeCount = vi.spyOn(
      harness.jobCoordinator,
      'activeCount',
      'get',
    ).mockReturnValue(1);
    authorizationGate.resolve();

    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43],
      completed: 1,
      current: 2,
      failedWorkId: 'work-3',
      error: 'Another generation is already running',
    });
    activeCount.mockRestore();

    const works = batchWorks(harness.store, started.batchId);
    expect(works).toHaveLength(2);
    expect(works.map((work) => work.status)).toEqual(['done', 'failed']);
    expect(works[1]).toMatchObject({
      id: 'work-3',
      error: 'Another generation is already running',
      outputPath: null,
      metadata: {
        batchId: started.batchId,
        batchIndex: 2,
        batchTotal: 2,
        request: {
          seed: 43,
          batchCount: 1,
          seedMode: 'increment',
          referenceImagePaths: [referencePath],
        },
      },
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      failedWorkId: 'work-3',
      error: 'Another generation is already running',
    });
    expect(harness.comfy.submissions).toHaveLength(1);
  });

  test('links the existing failed second work when enqueue loses the activeCount race', async () => {
    const harness = await createHarness({ gateCount: 1 });
    const enqueue = harness.jobCoordinator.enqueue.bind(harness.jobCoordinator);
    vi.spyOn(harness.jobCoordinator, 'enqueue').mockImplementation((job) => {
      if (job.id === 'work-2') {
        throw new Error('Another generation is already running');
      }
      return enqueue(job);
    });

    const started = await harness.coordinator.start(request({ batchCount: 2 }));
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));
    harness.comfy.gates[0].resolve();

    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43],
      completed: 1,
      current: 2,
      failedWorkId: 'work-2',
      error: 'Another generation is already running',
    });
    const works = batchWorks(harness.store, started.batchId);
    expect(works).toHaveLength(2);
    expect(works.map((work) => work.id)).toEqual(['work-1', 'work-2']);
    expect(works.map((work) => work.status)).toEqual(['done', 'failed']);
    expect(works[1]).toMatchObject({
      error: 'Another generation is already running',
      metadata: {
        batchId: started.batchId,
        batchIndex: 2,
        batchTotal: 2,
        request: { seed: 43, batchCount: 1, seedMode: 'increment' },
      },
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      failedWorkId: 'work-2',
      error: 'Another generation is already running',
    });
    expect(harness.comfy.submissions).toHaveLength(1);
  });

  test('does not create a work for a first-item activeCount conflict before addWork', async () => {
    const harness = await createHarness({
      startImage: vi.fn(async () => {
        throw new Error('Another generation is already running');
      }),
    });

    await expect(harness.coordinator.start(request())).rejects.toThrow(
      'Another generation is already running',
    );

    expect(harness.store.listWorks()).toEqual([]);
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      error: 'Another generation is already running',
    });
    expect(harness.coordinator.state?.failedWorkId).toBeUndefined();
  });

  test('records a failed work when the second item rejects before addWork and enqueue', async () => {
    const harness = await createHarness({ notReadyOnCheck: 3 });

    const started = await harness.coordinator.start(request({
      modelId: 'krea2-turbo',
    }));

    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43],
      completed: 1,
      current: 2,
      failedWorkId: 'work-2',
      error: 'Image model krea2-turbo must be installed and ready',
    });
    const works = batchWorks(harness.store, started.batchId);
    expect(works).toHaveLength(2);
    expect(works.map((work) => work.status)).toEqual(['done', 'failed']);
    expect(works[1]).toMatchObject({
      id: 'work-2',
      error: 'Image model krea2-turbo must be installed and ready',
      outputPath: null,
      metadata: {
        modelId: 'krea2-turbo',
        workflowVersion: 'krea2-turbo.json',
        batchId: started.batchId,
        batchIndex: 2,
        batchTotal: 3,
        batchBaseSeed: 42,
        batchSeedMode: 'increment',
        request: {
          modelId: 'krea2-turbo',
          seed: 43,
          batchCount: 1,
          seedMode: 'increment',
        },
      },
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      current: 2,
      completed: 1,
      failedWorkId: 'work-2',
      error: 'Image model krea2-turbo must be installed and ready',
    });
    expect(harness.comfy.submissions).toHaveLength(1);
  });

  test('rejects a first-item start failure after retaining its failed work and result', async () => {
    const harness = await createHarness({ notReadyOnCheck: 1 });

    await expect(harness.coordinator.start(request())).rejects.toThrow(
      'Image model qwen-image-2.1 must be installed and ready',
    );

    await expect(harness.coordinator.completion).resolves.toEqual({
      seeds: [42],
      completed: 0,
      current: 1,
      failedWorkId: 'work-1',
      error: 'Image model qwen-image-2.1 must be installed and ready',
    });
    expect(harness.store.getWork('work-1')).toMatchObject({
      status: 'failed',
      error: 'Image model qwen-image-2.1 must be installed and ready',
      metadata: {
        batchId: 'batch-1',
        batchIndex: 1,
        batchTotal: 3,
        request: { seed: 42, batchCount: 1, seedMode: 'increment' },
      },
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      failedWorkId: 'work-1',
      error: 'Image model qwen-image-2.1 must be installed and ready',
    });
    expect(harness.comfy.submissions).toEqual([]);
  });

  test('settles with the original start error when the error reporter also throws', async () => {
    const harness = await createHarness({
      notReadyOnCheck: 3,
      errorReporter: () => {
        throw new Error('injected reporter failure');
      },
    });

    const started = await harness.coordinator.start(request());

    await expect(started.completion).resolves.toMatchObject({
      completed: 1,
      current: 2,
      failedWorkId: 'work-2',
      error: 'Image model qwen-image-2.1 must be installed and ready',
    });
    expect(harness.coordinator.state).toMatchObject({
      status: 'failed',
      error: 'Image model qwen-image-2.1 must be installed and ready',
    });
  });

  test('cancelling by any work id stops the current item and never starts the next one', async () => {
    const harness = await createHarness({ gateCount: 2 });
    const started = await harness.coordinator.start(request());
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));
    harness.comfy.gates[0].resolve();
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(2));

    await harness.coordinator.cancel(started.id);

    await expect(started.completion).resolves.toEqual({
      seeds: [42, 43],
      completed: 1,
      current: 2,
    });
    const works = batchWorks(harness.store, started.batchId);
    expect(works.map((work) => work.status)).toEqual(['done', 'failed']);
    expect(works[0].outputPath).not.toBeNull();
    expect(works[1].error).toMatch(/cancel/i);
    expect(harness.comfy.submissions).toHaveLength(2);
    expect(harness.coordinator.state?.status).toBe('cancelled');
  });

  test('cancelling in the activeCount=0 gap prevents the second item from starting', async () => {
    let coordinator!: ImageBatchCoordinator;
    let gapSnapshot: { activeCount: number; batchActive: boolean } | undefined;
    const harness = await createHarness({
      gateCount: 1,
      onEvent: (event) => {
        if (event.id !== 'work-1' || event.status !== 'done') return;
        gapSnapshot = {
          activeCount: harness.jobCoordinator.activeCount,
          batchActive: coordinator.isActive,
        };
        void coordinator.cancel('batch-1');
      },
    });
    coordinator = harness.coordinator;
    const started = await coordinator.start(request());
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));

    harness.comfy.gates[0].resolve();

    await expect(started.completion).resolves.toEqual({
      seeds: [42],
      completed: 1,
      current: 1,
    });
    expect(gapSnapshot).toEqual({ activeCount: 0, batchActive: true });
    expect(harness.comfy.submissions).toHaveLength(1);
    expect(harness.store.getWork('work-1')).toMatchObject({
      status: 'done',
      outputPath: join(harness.outputDirectory, 'SMO-Image', 'work-1_00001.png'),
    });
    expect(coordinator.state?.status).toBe('cancelled');
  });

  test('close cancels the active batch, waits for cleanup, and preserves earlier output', async () => {
    const harness = await createHarness({ gateCount: 2 });
    const started = await harness.coordinator.start(request());
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(1));
    harness.comfy.gates[0].resolve();
    await vi.waitFor(() => expect(harness.comfy.submissions).toHaveLength(2));

    await harness.coordinator.close();

    await expect(started.completion).resolves.toMatchObject({
      completed: 1,
      current: 2,
    });
    expect(harness.store.getWork('work-1')).toMatchObject({
      status: 'done',
      outputPath: join(harness.outputDirectory, 'SMO-Image', 'work-1_00001.png'),
    });
    expect(harness.store.getWork('work-2')?.status).toBe('failed');
    expect(harness.comfy.submissions).toHaveLength(2);
    expect(harness.coordinator.state?.status).toBe('cancelled');
  });
});
