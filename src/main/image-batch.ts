import { randomBytes, randomUUID } from 'node:crypto';
import type { GenerationExecutionOptions } from './generation';
import {
  validateImageGenerationRequest,
  type ImageGenerationHandler,
} from './image-generation';
import type { JobCoordinator } from './jobs';
import type {
  GenerationStartResult,
  ImageBatchState,
  ImageGenerationRequest,
} from '../shared/types';

export interface ImageBatchResult {
  seeds: number[];
  completed: number;
  current: number;
  failedWorkId?: string;
}

export interface ImageBatchStartResult extends GenerationStartResult {
  batchId: string;
  /** Main-process only; never return this promise through IPC. */
  completion: Promise<ImageBatchResult>;
}

export interface ImageBatchCoordinatorOptions {
  startImage: ImageGenerationHandler;
  jobCoordinator: Pick<
    JobCoordinator,
    'activeCount' | 'cancel' | 'cancelActive' | 'close'
  >;
  idGenerator?: () => string;
  randomSeed?: () => number;
  errorReporter?: (error: unknown) => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface BatchRecord {
  id: string;
  active: boolean;
  cancelRequested: boolean;
  firstWorkStarted: boolean;
  currentWorkId: string | null;
  workIds: string[];
  seeds: number[];
  state: ImageBatchState;
  completion: Promise<ImageBatchResult>;
  resolveCompletion: (result: ImageBatchResult) => void;
}

function defaultRandomSeed(): number {
  return randomBytes(6).readUIntBE(0, 6);
}

function defaultErrorReporter(error: unknown): void {
  console.error('[SMO.H3 Studio] Image batch could not start its next item', error);
}

export class ImageBatchCoordinator {
  private readonly startImage: ImageGenerationHandler;
  private readonly jobCoordinator: ImageBatchCoordinatorOptions['jobCoordinator'];
  private readonly createId: () => string;
  private readonly randomSeed: () => number;
  private readonly reportError: (error: unknown) => void;
  private record: BatchRecord | null = null;
  private closed = false;

  constructor(options: ImageBatchCoordinatorOptions) {
    this.startImage = options.startImage;
    this.jobCoordinator = options.jobCoordinator;
    this.createId = options.idGenerator ?? randomUUID;
    this.randomSeed = options.randomSeed ?? defaultRandomSeed;
    this.reportError = options.errorReporter ?? defaultErrorReporter;
  }

  get isActive(): boolean {
    return this.record?.active ?? false;
  }

  get state(): ImageBatchState | null {
    const record = this.record;
    return record === null ? null : { ...record.state };
  }

  get completion(): Promise<ImageBatchResult> | null {
    return this.record?.completion ?? null;
  }

  async start(
    input: ImageGenerationRequest,
    executionOptions: GenerationExecutionOptions = {},
  ): Promise<ImageBatchStartResult> {
    validateImageGenerationRequest(input);
    if (this.closed) throw new Error('ImageBatchCoordinator is closed');
    if (this.isActive || this.jobCoordinator.activeCount > 0) {
      throw new Error('Another generation is already running');
    }

    const total = input.batchCount ?? 1;
    const seedMode = input.seedMode ?? 'increment';
    const plannedSeeds = Array.from({ length: total }, (_, index) => {
      const seed = seedMode === 'random' ? this.randomSeed() : input.seed + index;
      if (!Number.isSafeInteger(seed) || seed < 0) {
        throw new Error('Random image seed must be a non-negative safe integer');
      }
      return seed;
    });
    const firstWork = deferred<string>();
    const completion = deferred<ImageBatchResult>();
    const id = this.createId();
    const record: BatchRecord = {
      id,
      active: true,
      cancelRequested: false,
      firstWorkStarted: false,
      currentWorkId: null,
      workIds: [],
      seeds: [],
      state: {
        batchId: id,
        current: 1,
        total,
        completed: 0,
        status: 'running',
      },
      completion: completion.promise,
      resolveCompletion: completion.resolve,
    };
    this.record = record;
    void this.run(record, input, plannedSeeds, executionOptions, firstWork);

    const firstWorkId = await firstWork.promise;
    return { id: firstWorkId, batchId: id, completion: record.completion };
  }

  async cancel(id?: string): Promise<void> {
    const record = this.record;
    const matches = record?.active === true && (
      id === undefined || id === record.id || record.workIds.includes(id)
    );
    if (matches && record) {
      record.cancelRequested = true;
      record.state.status = 'cancelled';
      if (id === undefined) {
        await this.jobCoordinator.cancelActive();
      } else if (record.currentWorkId !== null) {
        await this.jobCoordinator.cancel(record.currentWorkId);
      }
      return;
    }
    if (id === undefined) await this.jobCoordinator.cancelActive();
    else await this.jobCoordinator.cancel(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    const record = this.record;
    if (record?.active) {
      record.cancelRequested = true;
      record.state.status = 'cancelled';
    }
    await this.jobCoordinator.close();
    if (record?.active) await record.completion;
  }

  private async run(
    record: BatchRecord,
    input: ImageGenerationRequest,
    plannedSeeds: number[],
    executionOptions: GenerationExecutionOptions,
    firstWork: Deferred<string>,
  ): Promise<void> {
    try {
      for (let index = 1; index <= record.state.total; index += 1) {
        if (record.cancelRequested) {
          record.state.status = 'cancelled';
          break;
        }
        if (this.jobCoordinator.activeCount > 0) {
          throw new Error('Another generation is already running');
        }
        record.state.current = index;
        let settle!: (error?: unknown) => void;
        const settled = new Promise<unknown>((resolve) => {
          settle = resolve;
        });
        let started: GenerationStartResult;
        try {
          started = await this.startImage(
            {
              ...input,
              seed: plannedSeeds[index - 1],
              batchCount: 1,
              seedMode: 'increment',
            },
            {
              ...executionOptions,
              imageBatch: {
                id: record.id,
                index,
                total: record.state.total,
                baseSeed: input.seed,
                seedMode: input.seedMode ?? 'increment',
              },
              onSettled: (error?: unknown) => {
                try {
                  executionOptions.onSettled?.(error);
                } finally {
                  settle(error);
                }
              },
            },
          );
        } catch (error) {
          if (record.firstWorkStarted) this.reportError(error);
          record.state.status = record.cancelRequested ? 'cancelled' : 'failed';
          throw error;
        }

        record.firstWorkStarted = true;
        record.currentWorkId = started.id;
        record.workIds.push(started.id);
        record.seeds.push(plannedSeeds[index - 1]);
        if (index === 1) firstWork.resolve(started.id);
        if (record.cancelRequested) {
          await this.jobCoordinator.cancel(started.id);
        }
        const error = await settled;
        if (error !== undefined) {
          if (record.cancelRequested) {
            record.state.status = 'cancelled';
          } else {
            record.state.status = 'failed';
            record.state.failedWorkId = started.id;
          }
          break;
        }
        record.state.completed += 1;
        if (record.cancelRequested) {
          record.state.status = 'cancelled';
          break;
        }
      }
      if (record.state.status === 'running') {
        record.state.status = record.state.completed === record.state.total
          ? 'done'
          : 'failed';
      }
    } catch (error) {
      if (!record.firstWorkStarted) firstWork.reject(error);
    } finally {
      record.active = false;
      const result: ImageBatchResult = {
        seeds: [...record.seeds],
        completed: record.state.completed,
        current: record.state.current,
        ...(record.state.failedWorkId === undefined
          ? {}
          : { failedWorkId: record.state.failedWorkId }),
      };
      record.resolveCompletion(result);
    }
  }
}
