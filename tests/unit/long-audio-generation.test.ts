// @vitest-environment node

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createFfprobeDurationReader } from '../../src/main/audio-duration';
import type {
  ComfyClient,
  ComfyExecutionUpdate,
  ComfyOutputFile,
  ComfyProgress,
  ComfySubmitResult,
} from '../../src/main/comfy';
import {
  createGenerationHandler,
  createRetryHandler,
} from '../../src/main/generation';
import { JobCoordinator, type JobEvent } from '../../src/main/jobs';
import { MediaRegistry } from '../../src/main/media';
import { Store } from '../../src/main/store';
import {
  assembleLongAudioVideo,
  type AssembleLongAudioVideoInput,
  type VideoAssemblyExecutor,
} from '../../src/main/video-assembly';
import { audioFrameExpression } from '../../src/main/long-audio-plan';
import type {
  LongAudioWorkMetadata,
  VideoGenerationRequest,
  Work,
  WorkStatus,
} from '../../src/shared/types';

const { finalStatControl } = vi.hoisted(() => ({
  finalStatControl: {
    path: '',
    started: undefined as (() => void) | undefined,
    wait: undefined as Promise<void> | undefined,
  },
}));

const execFileAsync = promisify(execFile);
const DEFAULT_FFMPEG_PATH =
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';
const FFMPEG_PATH = process.env.SMO_FFMPEG_PATH ?? DEFAULT_FFMPEG_PATH;
const FFPROBE_PATH = process.env.SMO_FFPROBE_PATH ??
  FFMPEG_PATH.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const realFfmpegTest = existsSync(FFMPEG_PATH) && existsSync(FFPROBE_PATH)
  ? test
  : test.skip;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (async (
      path: Parameters<typeof actual.stat>[0],
      options?: Parameters<typeof actual.stat>[1],
    ) => {
      if (finalStatControl.path === String(path)) {
        finalStatControl.started?.();
        await finalStatControl.wait;
      }
      return actual.stat(path, options);
    }) as typeof actual.stat,
  };
});

interface Deferred<T = void> {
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

type WorkflowGraph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

class SerialFakeComfy {
  readonly uploads: Parameters<ComfyClient['uploadFile']>[0][] = [];
  readonly submissions: WorkflowGraph[] = [];
  readonly waits: string[] = [];
  readonly histories: string[] = [];
  readonly cancelRequests: string[] = [];
  readonly operations: string[] = [];
  readonly gates = new Map<string, Deferred<void>>();
  readonly progressBySubmission = new Map<number, ComfyProgress[]>();
  readonly updatesBySubmission = new Map<number, ComfyExecutionUpdate[]>();
  readonly segmentOutputSources = new Map<number, string>();
  readonly emptyHistorySubmissions = new Set<number>();
  readonly videoDurations = new Map<string, number>();
  private readonly expectedDurationByPrompt = new Map<string, number>();
  failAtSubmission?: number;
  emptyAtSubmission?: number;
  activePrompts = 0;
  maxActivePrompts = 0;

  constructor(private readonly outputDirectory: string) {}

  async uploadFile(
    input: Parameters<ComfyClient['uploadFile']>[0],
  ): Promise<string> {
    this.uploads.push(input);
    if (input.kind === 'audio') return 'uploaded/voice.mp3';
    return this.uploads.filter((upload) => upload.kind === 'image').length === 1
      ? 'uploaded/avatar.png'
      : 'uploaded/background.png';
  }

  async submit(workflow: unknown): Promise<ComfySubmitResult> {
    const promptId = `prompt-${this.submissions.length + 1}`;
    const graph = structuredClone(workflow) as WorkflowGraph;
    this.submissions.push(graph);
    const sourceStart = graph['85']?.inputs.start_index ??
      this.submissions[this.submissions.length - 2]?.['85']?.inputs.start_index;
    this.expectedDurationByPrompt.set(
      promptId,
      sourceStart === 24 ? 342 / 24 : 294 / 24,
    );
    this.operations.push(`submit:${promptId}`);
    return { prompt_id: promptId, number: this.submissions.length, node_errors: {} };
  }

  async waitForCompletion(
    promptId: string,
    onProgress?: (progress: ComfyProgress) => void,
    onUpdate?: (update: ComfyExecutionUpdate) => void,
  ): Promise<void> {
    const submissionIndex = Number(promptId.slice('prompt-'.length)) - 1;
    this.waits.push(promptId);
    this.operations.push(`wait:${promptId}`);
    this.activePrompts += 1;
    this.maxActivePrompts = Math.max(this.maxActivePrompts, this.activePrompts);
    try {
      for (const update of this.updatesBySubmission.get(submissionIndex) ?? []) {
        onUpdate?.(update);
      }
      for (const progress of this.progressBySubmission.get(submissionIndex) ?? []) {
        onProgress?.(progress);
      }
      if (this.failAtSubmission === submissionIndex) {
        throw new Error(`Execution failed at segment ${submissionIndex}`);
      }
      await this.gates.get(promptId)?.promise;
    } finally {
      this.activePrompts -= 1;
    }
  }

  async history(promptId: string): Promise<ComfyOutputFile[]> {
    const submissionIndex = Number(promptId.slice('prompt-'.length)) - 1;
    if (this.emptyHistorySubmissions.delete(submissionIndex)) return [];
    const locked = this.submissions[submissionIndex]['background-output'] !== undefined;
    this.histories.push(promptId);
    this.operations.push(`history:${promptId}`);
    const directory = join(this.outputDirectory, 'SMO-H3');
    await mkdir(directory, { recursive: true });
    const filename = locked ? `locked-${promptId}.mp4` : `${promptId}.mp4`;
    const outputPath = join(directory, filename);
    const outputSource = this.segmentOutputSources.get(submissionIndex);
    if (outputSource !== undefined) {
      await copyFile(outputSource, outputPath);
    } else {
      await writeFile(
        outputPath,
        this.emptyAtSubmission === submissionIndex ? '' : `video-${promptId}`,
      );
    }
    this.videoDurations.set(
      outputPath,
      this.expectedDurationByPrompt.get(promptId) ?? 12,
    );
    return [
      {
        nodeId: locked ? 'background-output' : '65',
        kind: 'gifs',
        filename,
        subfolder: 'SMO-H3',
        type: 'output',
      },
    ];
  }

  async cancel(promptId: string): Promise<void> {
    this.cancelRequests.push(promptId);
    this.gates.get(promptId)?.reject(new Error('ComfyUI execution interrupted'));
  }
}

const cleanups: Array<() => void | Promise<void>> = [];
const workflowsDirectory = fileURLToPath(
  new URL('../../resources/workflows/', import.meta.url),
);

async function createHarness(
  options: {
    durationReader?: (filePath: string) => Promise<number>;
    ensureReady?: () => Promise<unknown>;
    assemblyExecute?: VideoAssemblyExecutor;
    beforeAssembly?: (input: AssembleLongAudioVideoInput) => Promise<void>;
    ffmpegPath?: string | (() => string);
    modelDirectory?: string | (() => string);
    videoValidationExecute?: VideoAssemblyExecutor;
    realVideoValidation?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'smo-h3-long-audio-'));
  const store = new Store(join(directory, 'studio.sqlite'));
  const photoPath = join(directory, 'avatar.png');
  const backgroundPath = join(directory, 'background.png');
  const audioPath = join(directory, 'voice.mp3');
  await Promise.all([
    writeFile(photoPath, 'avatar-test-bytes'),
    writeFile(backgroundPath, 'background-test-bytes'),
    writeFile(audioPath, 'audio-test-bytes'),
  ]);
  const avatar = store.createAvatar({ name: 'Lin', photoPath });
  const outputDirectory = join(directory, 'output');
  const uploadsDirectory = join(directory, 'uploads');
  const mediaRegistry = new MediaRegistry({
    avatarsDirectory: join(directory, 'avatars'),
    outputDirectory,
  });
  await mediaRegistry.authorizeSelectedFile(audioPath);
  await mediaRegistry.authorizeSelectedImage(backgroundPath);
  const comfy = new SerialFakeComfy(outputDirectory);
  const videoValidationCalls: Array<{
    filePath: string;
    args: string[];
    signal?: AbortSignal;
  }> = [];
  const defaultDurationReader = async (filePath: string): Promise<number> => {
    if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
    const filename = basename(filePath);
    if (filename === 'final.mp4') return 38;
    if (filename === 'segment-2-locked.mp4') return 342 / 24;
    if (filename.startsWith('segment-') && filename.endsWith('-locked.mp4')) {
      return 294 / 24;
    }
    if (filename === '002.mp4') return 342 / 24;
    if (filename === '000.mp4' || filename === '001.mp4') return 294 / 24;
    return comfy.videoDurations.get(filePath) ?? 294 / 24;
  };
  const defaultVideoValidationExecute: VideoAssemblyExecutor = async (
    filePath,
    args,
    executeOptions,
  ) => {
    videoValidationCalls.push({
      filePath,
      args,
      signal: executeOptions.signal,
    });
    return { stdout: '', stderr: '' };
  };
  const events: JobEvent[] = [];
  const jobCoordinator = new JobCoordinator({
    onEvent: (event) => {
      events.push(event);
      store.updateWork(event.id, {
        status: event.status,
        ...(event.status === 'failed'
          ? {
              error:
                event.error instanceof Error
                  ? event.error.message
                  : String(event.error),
            }
          : {}),
      });
    },
  });
  const assemblyCalls: AssembleLongAudioVideoInput[] = [];
  const assemblyExecute: VideoAssemblyExecutor =
    options.assemblyExecute ??
    (async (_filePath, args) => {
      await writeFile(args.at(-1)!, 'assembled-video');
      return { stdout: '', stderr: '' };
    });
  const startGeneration = createGenerationHandler({
    store,
    comfy,
    jobCoordinator,
    workflowsDirectory,
    outputDirectory,
    mediaRegistry,
    uploadsDirectory,
    ensureReady: options.ensureReady,
    durationReader: options.durationReader ?? defaultDurationReader,
    ffmpegPath: options.ffmpegPath,
    modelDirectory: options.modelDirectory,
    videoValidationExecutor: options.realVideoValidation === true
      ? undefined
      : options.videoValidationExecute ?? defaultVideoValidationExecute,
    longAudioAssembler: async (
      input: AssembleLongAudioVideoInput,
      assemblyOptions?: { signal?: AbortSignal },
    ) => {
      assemblyCalls.push(input);
      await options.beforeAssembly?.(input);
      await assembleLongAudioVideo(input, {
        ...assemblyOptions,
        execute: assemblyExecute,
      });
    },
    longAudioBackgroundConcat: async (input) => {
      await writeFile(input.outputPath, 'locked-background-video');
    },
  });
  const retryWork = createRetryHandler({ store, mediaRegistry, startGeneration });
  const request: VideoGenerationRequest = {
    mode: 'audio',
    avatarId: avatar.id,
    prompt: 'Natural lip movement and a steady camera.',
    duration: 36,
    seed: 99,
    steps: 9,
    audioPath,
  };

  cleanups.push(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  return {
    assemblyCalls,
    audioPath,
    avatar,
    backgroundPath,
    comfy,
    directory,
    events,
    jobCoordinator,
    outputDirectory,
    request,
    retryWork,
    startGeneration,
    store,
    videoValidationCalls,
  };
}

async function waitForWork(
  store: Store,
  id: string,
  status: WorkStatus,
): Promise<Work> {
  await vi.waitFor(
    () => expect(store.getWork(id)?.status).toBe(status),
    { timeout: 2_000, interval: 5 },
  );
  return store.getWork(id)!;
}

function longAudio(work: Work): LongAudioWorkMetadata {
  const metadata = work.metadata?.longAudio;
  if (metadata === undefined) {
    throw new Error(`Work ${work.id} has no long audio metadata`);
  }
  return metadata as LongAudioWorkMetadata;
}

async function waitForSettledWork(store: Store, id: string): Promise<Work> {
  await vi.waitFor(() => {
    const status = store.getWork(id)?.status;
    expect(status === 'done' || status === 'failed').toBe(true);
  }, { timeout: 10_000, interval: 10 });
  return store.getWork(id)!;
}

afterEach(async () => {
  finalStatControl.path = '';
  finalStatControl.started = undefined;
  finalStatControl.wait = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('long audio serial generation', () => {
  test('submits 36 seconds as 0-12, 12-24, and 24-36 with one final tail and one done work', async () => {
    const harness = await createHarness();

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForWork(harness.store, id, 'done');
    const metadata = longAudio(work);

    expect(harness.comfy.uploads).toHaveLength(2);
    expect(harness.comfy.submissions).toHaveLength(3);
    expect(harness.comfy.maxActivePrompts).toBe(1);
    expect(harness.comfy.operations).toEqual([
      'submit:prompt-1',
      'wait:prompt-1',
      'history:prompt-1',
      'submit:prompt-2',
      'wait:prompt-2',
      'history:prompt-2',
      'submit:prompt-3',
      'wait:prompt-3',
      'history:prompt-3',
    ]);
    expect(
      harness.comfy.submissions.map((graph) => ({
        start: graph['85'].inputs.start_index,
        duration: graph['85'].inputs.duration,
        expression: graph['71'].inputs.expression,
      })),
    ).toEqual([
      { start: 0, duration: 12, expression: audioFrameExpression(false) },
      { start: 12, duration: 12, expression: audioFrameExpression(false) },
      { start: 24, duration: 12, expression: audioFrameExpression(true) },
    ]);
    for (const graph of harness.comfy.submissions) {
      expect(graph['36'].inputs.image).toBe('uploaded/avatar.png');
      expect(graph['34'].inputs.audio).toBe('uploaded/voice.mp3');
      expect(graph['42'].inputs.prompt).toBe(harness.request.prompt);
      expect(graph['86'].inputs.seed).toBe(harness.request.seed);
      expect(graph['51'].inputs.steps).toBe(harness.request.steps);
      expect(graph['65'].inputs.filename_prefix).toContain(id);
    }
    expect(metadata).toMatchObject({
      version: 1,
      currentSegment: null,
      phase: 'done',
      plan: { segmentCount: 3, sourceDurationMs: 36_000 },
      assembly: { status: 'done', outputPath: work.outputPath, error: null },
    });
    expect(
      metadata.segments.map(({ index, start, duration, tail, status }) => ({
        index,
        start,
        duration,
        tail,
        status,
      })),
    ).toEqual([
      { index: 0, start: 0, duration: 12_000, tail: 0, status: 'done' },
      { index: 1, start: 12_000, duration: 12_000, tail: 0, status: 'done' },
      { index: 2, start: 24_000, duration: 12_000, tail: 2_000, status: 'done' },
    ]);
    expect(metadata.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(harness.assemblyCalls).toHaveLength(1);
    expect(harness.assemblyCalls[0].segmentPaths).toEqual(
      metadata.segments.map((segment) => segment.outputPath),
    );
    expect(work.outputPath).toBe(
      join(harness.outputDirectory, 'SMO-H3', id, 'final.mp4'),
    );
    expect(await readFile(work.outputPath!, 'utf8')).toBe('assembled-video');
    expect(harness.store.listWorks()).toHaveLength(1);
  });

  test('locks each long-audio segment onto the selected clean background', async () => {
    const harness = await createHarness();

    const { id } = await harness.startGeneration({
      ...harness.request,
      backgroundMode: 'locked' as const,
      backgroundImagePath: harness.backgroundPath,
    });
    const work = await waitForSettledWork(harness.store, id);
    expect(work.error).toBeNull();
    expect(work.status).toBe('done');

    expect(harness.comfy.uploads).toHaveLength(3);
    expect(harness.comfy.submissions).toHaveLength(12);
    const lockedWorkflows = harness.comfy.submissions.filter(
      (graph) => graph['background-output'] !== undefined,
    );
    expect(lockedWorkflows).toHaveLength(9);
    for (const [index, graph] of lockedWorkflows.entries()) {
      const segmentIndex = Math.floor(index / 3);
      expect(graph['background-image'].inputs.image).toBe('uploaded/background.png');
      expect(graph['load-video'].inputs.video).toBe(
        join(harness.outputDirectory, 'SMO-H3', `prompt-${segmentIndex * 4 + 1}.mp4`),
      );
      expect(graph['background-output'].inputs.filename_prefix).toContain(
        `${id}/locked/segment-${segmentIndex}`,
      );
    }
    expect(longAudio(work).phase).toBe('done');
    expect(longAudio(work).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
  });

  test('waits for batched background history instead of failing on unfinished batches', async () => {
    const harness = await createHarness();
    harness.comfy.emptyHistorySubmissions.add(1);
    harness.comfy.emptyHistorySubmissions.add(3);
    harness.comfy.emptyHistorySubmissions.add(5);

    const { id } = await harness.startGeneration({
      ...harness.request,
      backgroundMode: 'locked' as const,
      backgroundImagePath: harness.backgroundPath,
    });
    const work = await waitForSettledWork(harness.store, id);

    expect(work.error).toBeNull();
    expect(work.status).toBe('done');
    expect(harness.comfy.submissions).toHaveLength(12);
  });

  test('keeps exactly 12 seconds on the existing single-prompt path', async () => {
    const harness = await createHarness();

    const { id } = await harness.startGeneration({
      ...harness.request,
      duration: 12,
    });
    const work = await waitForWork(harness.store, id, 'done');

    expect(harness.comfy.submissions).toHaveLength(1);
    expect(harness.assemblyCalls).toHaveLength(0);
    expect(work.metadata?.longAudio).toBeUndefined();
  });

  test('resolves a dynamic ffmpeg path for segment validation and final assembly', async () => {
    const ffmpegPath = join(tmpdir(), 'active-runtime', 'ffmpeg.exe');
    const resolveFfmpegPath = vi.fn(() => ffmpegPath);
    const harness = await createHarness({ ffmpegPath: resolveFfmpegPath });
    const gate = deferred();
    harness.comfy.gates.set('prompt-1', gate);

    const { id } = await harness.startGeneration(harness.request);
    await vi.waitFor(() => expect(harness.comfy.waits).toEqual(['prompt-1']));
    expect(resolveFfmpegPath).not.toHaveBeenCalled();
    gate.resolve();
    await waitForWork(harness.store, id, 'done');

    expect(harness.assemblyCalls).toHaveLength(1);
    expect(harness.assemblyCalls[0].ffmpegPath).toBe(ffmpegPath);
    expect(harness.videoValidationCalls.length).toBeGreaterThan(0);
    for (const call of harness.videoValidationCalls) {
      expect(call.filePath).toBe(ffmpegPath);
      expect(call.args).toEqual([
        '-v',
        'error',
        '-xerror',
        '-i',
        expect.any(String),
        '-map',
        '0:v:0',
        '-f',
        'null',
        '-',
      ]);
    }
    expect(resolveFfmpegPath).toHaveBeenCalledTimes(
      harness.videoValidationCalls.length + 1,
    );
  });

  test('persists aggregate progress from the current segment real frame ratio', async () => {
    const harness = await createHarness();
    const gate = deferred();
    harness.comfy.gates.set('prompt-2', gate);
    harness.comfy.updatesBySubmission.set(1, [
      { stage: 'executing', queuePosition: 0 },
    ]);
    harness.comfy.progressBySubmission.set(1, [{ value: 12, max: 24 }]);

    const { id } = await harness.startGeneration(harness.request);
    await vi.waitFor(() => {
      expect(harness.store.getWork(id)?.metadata?.progress).toEqual({
        value: 1.5,
        max: 3,
      });
    });
    const running = harness.store.getWork(id)!;
    expect(longAudio(running)).toMatchObject({
      currentSegment: 1,
      phase: 'sampling',
    });
    expect(running.metadata?.execution).toMatchObject({ stage: 'sampling' });

    gate.resolve();
    const work = await waitForWork(harness.store, id, 'done');
    expect(work.metadata?.progress).toEqual({ value: 3, max: 3 });
  });

  test('plans 400 seconds as 34 segments without simulating 34 inferences', async () => {
    const ready = deferred();
    const harness = await createHarness({ ensureReady: () => ready.promise });

    const { id } = await harness.startGeneration({
      ...harness.request,
      duration: 400,
    });
    const pending = harness.store.getWork(id)!;
    const metadata = longAudio(pending);
    expect(metadata.plan.segmentCount).toBe(34);
    expect(metadata.plan.segments).toHaveLength(34);
    expect(metadata.plan.segments.at(-1)).toMatchObject({
      index: 33,
      startMs: 396_000,
      durationMs: 4_000,
      tailMs: 2_000,
    });
    expect(harness.comfy.submissions).toHaveLength(0);

    await harness.jobCoordinator.cancelActive();
    ready.resolve();
    await waitForWork(harness.store, id, 'failed');
    expect(harness.comfy.submissions).toHaveLength(0);
  });
});

describe('long audio resume and failures', () => {
  test('retries only the third segment, copies the first two, and keeps old and new assets independent', async () => {
    const harness = await createHarness();
    harness.comfy.failAtSubmission = 2;

    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    const oldMetadata = longAudio(failed);
    expect(oldMetadata.segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'failed',
    ]);
    harness.comfy.failAtSubmission = undefined;

    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
    const retry = await harness.retryWork(original.id);
    const retried = await waitForWork(harness.store, retry.id, 'done');
    const newMetadata = longAudio(retried);

    expect(harness.comfy.submissions).toHaveLength(4);
    expect(harness.comfy.submissions[3]['85'].inputs).toMatchObject({
      start_index: 24,
      duration: 12,
    });
    expect(newMetadata.segments[0].outputPath).not.toBe(
      oldMetadata.segments[0].outputPath,
    );
    expect(newMetadata.segments[1].outputPath).not.toBe(
      oldMetadata.segments[1].outputPath,
    );
    expect(newMetadata.segments[0].outputPath).toContain(retry.id);
    expect(newMetadata.segments[1].outputPath).toContain(retry.id);
    expect(await readFile(newMetadata.segments[0].outputPath!, 'utf8')).toBe(
      'video-prompt-1',
    );
    expect(await readFile(newMetadata.segments[1].outputPath!, 'utf8')).toBe(
      'video-prompt-2',
    );

    await rm(join(harness.outputDirectory, 'SMO-H3', original.id), {
      recursive: true,
      force: true,
    });
    expect(await readFile(newMetadata.segments[0].outputPath!, 'utf8')).toBe(
      'video-prompt-1',
    );
    expect(await readFile(retried.outputPath!, 'utf8')).toBe('assembled-video');
  });

  test('a second consecutive retry reuses the original valid prefix after an orchestration failure', async () => {
    let failBeforeOrchestration = false;
    const harness = await createHarness({
      ensureReady: async () => {
        if (failBeforeOrchestration) {
          throw new Error('orchestration unavailable');
        }
      },
    });
    harness.comfy.failAtSubmission = 2;
    const original = await harness.startGeneration(harness.request);
    const originalFailed = await waitForWork(harness.store, original.id, 'failed');
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
    expect(longAudio(originalFailed).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'failed',
    ]);
    harness.comfy.failAtSubmission = undefined;

    failBeforeOrchestration = true;
    const firstRetry = await harness.retryWork(original.id);
    const firstRetryFailed = await waitForWork(harness.store, firstRetry.id, 'failed');
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
    expect(longAudio(firstRetryFailed).segments.map((segment) => segment.status)).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
    const cyclicMetadata = originalFailed.metadata!;
    cyclicMetadata.retryOf = firstRetryFailed.id;
    harness.store.updateWork(originalFailed.id, { metadata: cyclicMetadata });

    failBeforeOrchestration = false;
    const secondRetry = await harness.retryWork(firstRetry.id);
    const secondRetryDone = await waitForWork(harness.store, secondRetry.id, 'done');
    const metadata = longAudio(secondRetryDone);

    expect(harness.comfy.submissions).toHaveLength(4);
    expect(await readFile(metadata.segments[0].outputPath!, 'utf8')).toBe(
      'video-prompt-1',
    );
    expect(await readFile(metadata.segments[1].outputPath!, 'utf8')).toBe(
      'video-prompt-2',
    );
    expect(await readFile(metadata.segments[2].outputPath!, 'utf8')).toBe(
      'video-prompt-4',
    );
  });

  test('stops retry chain traversal at a missing record', async () => {
    let failBeforeOrchestration = true;
    const harness = await createHarness({
      ensureReady: async () => {
        if (failBeforeOrchestration) {
          throw new Error('orchestration unavailable');
        }
      },
    });
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
    const metadata = failed.metadata!;
    metadata.retryOf = 'missing-work';
    harness.store.updateWork(failed.id, { metadata });

    failBeforeOrchestration = false;
    const retry = await harness.retryWork(original.id);
    await waitForWork(harness.store, retry.id, 'done');

    expect(harness.comfy.submissions).toHaveLength(3);
  });

  test('does not reuse completed segments when request parameters change', async () => {
    const harness = await createHarness();
    harness.comfy.failAtSubmission = 2;
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    const metadata = failed.metadata!;
    if (metadata.request?.mode !== 'audio') {
      throw new Error('Expected audio request metadata');
    }
    metadata.request = {
      ...metadata.request,
      seed: metadata.request.seed + 1,
    };
    harness.store.updateWork(original.id, { metadata });
    harness.comfy.failAtSubmission = undefined;

    const retry = await harness.retryWork(original.id);
    await waitForWork(harness.store, retry.id, 'done');

    expect(harness.comfy.submissions).toHaveLength(6);
    expect(
      harness.comfy.submissions.slice(3).map((graph) => graph['86'].inputs.seed),
    ).toEqual([100, 100, 100]);
  });

  test('does not reuse completed segments after the active model directory changes', async () => {
    let modelDirectory = join(tmpdir(), 'models-a');
    const harness = await createHarness({
      modelDirectory: () => modelDirectory,
    });
    harness.comfy.failAtSubmission = 2;
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    const oldPlanHash = longAudio(failed).planHash;
    harness.comfy.failAtSubmission = undefined;
    modelDirectory = join(tmpdir(), 'models-b');

    const retry = await harness.retryWork(original.id);
    const retried = await waitForWork(harness.store, retry.id, 'done');

    expect(longAudio(retried).planHash).not.toBe(oldPlanHash);
    expect(harness.comfy.submissions).toHaveLength(6);
  });

  test('rejects a previous segment path outside its managed work and index', async () => {
    const harness = await createHarness();
    harness.comfy.failAtSubmission = 2;
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    const foreignPath = join(harness.directory, 'other-work.mp4');
    await writeFile(foreignPath, 'foreign-video');
    const metadata = failed.metadata!;
    metadata.longAudio = longAudio(failed);
    metadata.longAudio.segments[1].outputPath = foreignPath;
    harness.store.updateWork(original.id, { metadata });
    harness.comfy.failAtSubmission = undefined;

    const retry = await harness.retryWork(original.id);
    const retried = await waitForWork(harness.store, retry.id, 'done');
    const retriedMetadata = longAudio(retried);

    expect(harness.comfy.submissions).toHaveLength(5);
    expect(await readFile(retriedMetadata.segments[0].outputPath!, 'utf8')).toBe(
      'video-prompt-1',
    );
    expect(await readFile(retriedMetadata.segments[1].outputPath!, 'utf8')).toBe(
      'video-prompt-4',
    );
    expect(await readFile(retriedMetadata.segments[1].outputPath!, 'utf8')).not.toBe(
      'foreign-video',
    );
  });

  test('cancels only the active segment, starts no later segment, and releases the parent lock', async () => {
    const harness = await createHarness();
    const gate = deferred();
    harness.comfy.gates.set('prompt-2', gate);

    const { id } = await harness.startGeneration(harness.request);
    await vi.waitFor(() => expect(harness.comfy.waits).toEqual([
      'prompt-1',
      'prompt-2',
    ]));
    await expect(
      harness.startGeneration({ ...harness.request, duration: 6 }),
    ).rejects.toThrow(/already running/i);

    await harness.jobCoordinator.cancelActive();
    const work = await waitForWork(harness.store, id, 'failed');

    expect(harness.comfy.cancelRequests).toEqual(['prompt-2']);
    expect(harness.comfy.submissions).toHaveLength(2);
    expect(work.error).toBe('Generation cancelled');
    expect(longAudio(work).segments.map((segment) => segment.status)).toEqual([
      'done',
      'failed',
      'pending',
    ]);
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
  });

  test('does not finish when cancellation lands during final output validation', async () => {
    const harness = await createHarness();
    const finalStatStarted = deferred();
    const finalStatGate = deferred();
    finalStatControl.started = () => finalStatStarted.resolve();
    finalStatControl.wait = finalStatGate.promise;
    cleanups.push(() => finalStatGate.resolve());

    const { id } = await harness.startGeneration(harness.request);
    finalStatControl.path = join(harness.outputDirectory, 'SMO-H3', id, 'final.mp4');
    await finalStatStarted.promise;
    await harness.jobCoordinator.cancelActive();
    finalStatGate.resolve();
    const work = await waitForWork(harness.store, id, 'failed');

    expect(harness.videoValidationCalls.at(-1)?.signal?.aborted).toBe(true);
    expect(work.error).toBe('Generation cancelled');
    expect(work.outputPath).toBeNull();
    expect(longAudio(work).assembly.status).toBe('failed');
  });

  test('aborts FFmpeg, removes temporary output, and releases the parent lock', async () => {
    const assemblyStarted = deferred();
    let executorActive = 0;
    let abortReceived = false;
    const harness = await createHarness({
      assemblyExecute: async (_filePath, args, executeOptions) => {
        executorActive += 1;
        await writeFile(args.at(-1)!, 'partial-output');
        assemblyStarted.resolve();
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => {
            executorActive -= 1;
            reject(new Error('FFmpeg executor did not receive abort'));
          }, 100);
          executeOptions.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            abortReceived = true;
            executorActive -= 1;
            reject(new Error('FFmpeg aborted'));
          }, { once: true });
        });
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    await assemblyStarted.promise;
    await harness.jobCoordinator.cancelActive();
    const work = await waitForWork(harness.store, id, 'failed');

    expect(abortReceived).toBe(true);
    expect(executorActive).toBe(0);
    expect(work.error).toBe('Generation cancelled');
    expect(work.outputPath).toBeNull();
    expect(longAudio(work).assembly.status).toBe('failed');
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
    const workDirectory = join(harness.outputDirectory, 'SMO-H3', id);
    expect((await readdir(workDirectory)).filter((name) => name.includes('.tmp.'))).toEqual([]);
    await expect(readFile(join(workDirectory, 'final.mp4'), 'utf8')).rejects.toThrow();
  });

  test('rejects a damaged segment output without submitting the next segment', async () => {
    const harness = await createHarness();
    harness.comfy.emptyAtSubmission = 1;

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForWork(harness.store, id, 'failed');

    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/empty|damaged|output/i);
    expect(harness.comfy.submissions).toHaveLength(2);
    expect(harness.assemblyCalls).toHaveLength(0);
    expect(longAudio(work).segments[1].status).toBe('failed');
  });

  realFfmpegTest('rejects a non-empty truncated MP4 before marking its segment done', async () => {
    const readVideoDuration = createFfprobeDurationReader({
      ffprobePath: FFPROBE_PATH,
    });
    const harness = await createHarness({
      durationReader: async (filePath) =>
        filePath.toLowerCase().endsWith('.mp4')
          ? readVideoDuration(filePath)
          : 500,
      ffmpegPath: FFMPEG_PATH,
      realVideoValidation: true,
    });
    const completePath = join(harness.directory, 'complete.mp4');
    const truncatedPath = join(harness.directory, 'truncated.mp4');
    await execFileAsync(FFMPEG_PATH, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=64x64:r=24:d=12',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      completePath,
    ], { timeout: 30_000, windowsHide: true });
    const bytes = await readFile(completePath);
    await writeFile(
      truncatedPath,
      bytes.subarray(0, Math.floor(bytes.length * 0.65)),
    );
    expect((await readFile(truncatedPath)).byteLength).toBeGreaterThan(0);
    harness.comfy.segmentOutputSources.set(0, truncatedPath);

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('failed');
    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/decode|decodable|damaged/i);
    expect(longAudio(work).segments[0].status).toBe('failed');
    expect(harness.comfy.submissions).toHaveLength(1);
    expect(harness.assemblyCalls).toHaveLength(0);
  }, 30_000);

  test('accepts legal 294-frame body segments and a 342-frame final segment', async () => {
    const harness = await createHarness({
      durationReader: async (filePath) => {
        if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
        const filename = basename(filePath);
        if (filename === 'final.mp4') return 38;
        return filename === '002.mp4' || filename === 'prompt-3.mp4'
          ? 342 / 24
          : 294 / 24;
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('done');
    expect(longAudio(work).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
    expect(harness.comfy.submissions).toHaveLength(3);
    expect(harness.assemblyCalls).toHaveLength(1);
  });

  test('accepts a 345-frame final segment with three decoder-tail padding frames', async () => {
    const harness = await createHarness({
      durationReader: async (filePath) => {
        if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
        const filename = basename(filePath);
        if (filename === 'final.mp4') return 38;
        return filename === '002.mp4' || filename === 'prompt-3.mp4'
          ? 345 / 24
          : 294 / 24;
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('done');
    expect(longAudio(work).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
    expect(harness.comfy.submissions).toHaveLength(3);
    expect(harness.assemblyCalls).toHaveLength(1);
  });

  test('rejects a 349-frame final segment beyond three decoder-tail padding frames', async () => {
    const harness = await createHarness({
      durationReader: async (filePath) => {
        if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
        const filename = basename(filePath);
        if (filename === 'final.mp4') return 38;
        return filename === '002.mp4' || filename === 'prompt-3.mp4'
          ? 349 / 24
          : 294 / 24;
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('failed');
    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/duration/i);
    expect(longAudio(work).segments[2].status).toBe('failed');
    expect(harness.comfy.submissions).toHaveLength(3);
    expect(harness.assemblyCalls).toHaveLength(0);
  });

  test('accepts H3 grid segment durations within one frame', async () => {
    const harness = await createHarness({
      durationReader: async (filePath) => {
        if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
        const filename = basename(filePath);
        const expected = filename === 'final.mp4'
          ? 38
          : filename === '002.mp4' || filename === 'prompt-3.mp4'
            ? 342 / 24
            : 294 / 24;
        return expected + 1 / 24;
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForWork(harness.store, id, 'done');

    expect(longAudio(work).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
  });

  test('rejects a 293-frame body segment below the 294-frame target grid', async () => {
    const harness = await createHarness({
      durationReader: async (filePath) => {
        if (!filePath.toLowerCase().endsWith('.mp4')) return 500;
        const filename = basename(filePath);
        if (filename === 'final.mp4') return 38;
        if (filename === '000.mp4' || filename === 'prompt-1.mp4') {
          return 293 / 24;
        }
        return filename === '002.mp4' || filename === 'prompt-3.mp4'
          ? 342 / 24
          : 294 / 24;
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('failed');
    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/duration/i);
    expect(longAudio(work).segments[0].status).toBe('failed');
    expect(harness.comfy.submissions).toHaveLength(1);
    expect(harness.assemblyCalls).toHaveLength(0);
  });

  test('rejects a synthetic decode error without marking the segment done', async () => {
    const harness = await createHarness({
      videoValidationExecute: async () => {
        throw new Error('synthetic decode failure');
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForSettledWork(harness.store, id);

    expect(work.status).toBe('failed');
    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/synthetic decode failure/i);
    expect(longAudio(work).segments[0].status).toBe('failed');
    expect(harness.comfy.submissions).toHaveLength(1);
    expect(harness.assemblyCalls).toHaveLength(0);
  });

  test('does not finish when a segment is missing at assembly', async () => {
    const harness = await createHarness({
      beforeAssembly: async (input) => {
        await rm(input.segmentPaths[0], { force: true });
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForWork(harness.store, id, 'failed');

    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/segment 0.*missing/i);
    expect(longAudio(work).assembly).toMatchObject({
      status: 'failed',
      outputPath: null,
    });
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
  });

  test('does not finish and releases the lock when FFmpeg assembly fails', async () => {
    const harness = await createHarness({
      assemblyExecute: async () => {
        throw new Error('ffmpeg exploded');
      },
    });

    const { id } = await harness.startGeneration(harness.request);
    const work = await waitForWork(harness.store, id, 'failed');

    expect(work.outputPath).toBeNull();
    expect(work.error).toMatch(/FFmpeg video assembly failed.*ffmpeg exploded/i);
    expect(longAudio(work).assembly).toMatchObject({
      status: 'failed',
      outputPath: null,
      error: expect.stringMatching(/ffmpeg exploded/i),
    });
    await vi.waitFor(() => expect(harness.jobCoordinator.activeCount).toBe(0));
  });

  test('reuses every valid segment with zero new prompts after an assembly-only failure', async () => {
    let failAssembly = true;
    const harness = await createHarness({
      assemblyExecute: async (_filePath, args) => {
        if (failAssembly) throw new Error('assembly-only failure');
        await writeFile(args.at(-1)!, 'assembled-after-retry');
        return { stdout: '', stderr: '' };
      },
    });
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    expect(longAudio(failed).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
    expect(harness.comfy.submissions).toHaveLength(3);
    failAssembly = false;

    const retry = await harness.retryWork(original.id);
    const retried = await waitForWork(harness.store, retry.id, 'done');

    expect(harness.comfy.submissions).toHaveLength(3);
    expect(harness.assemblyCalls).toHaveLength(2);
    expect(longAudio(retried).segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);
    expect(await readFile(retried.outputPath!, 'utf8')).toBe('assembled-after-retry');
  });

  test('reuses a valid raw H3 output from an old failed segment without a new prompt', async () => {
    let failAssembly = true;
    const harness = await createHarness({
      assemblyExecute: async (_filePath, args) => {
        if (failAssembly) throw new Error('assembly-only failure');
        await writeFile(args.at(-1)!, 'assembled-after-failed-segment-reuse');
        return { stdout: '', stderr: '' };
      },
    });
    const original = await harness.startGeneration(harness.request);
    const failed = await waitForWork(harness.store, original.id, 'failed');
    const oldMetadata = longAudio(failed);
    expect(oldMetadata.segments.map((segment) => segment.status)).toEqual([
      'done',
      'done',
      'done',
    ]);

    const oldManagedPath = oldMetadata.segments[2].outputPath!;
    const rawPath = join(
      harness.outputDirectory,
      'SMO-H3',
      original.id,
      'segments',
      'segment-2_00001.mp4',
    );
    await copyFile(oldManagedPath, rawPath);
    await rm(oldManagedPath);
    harness.comfy.videoDurations.set(rawPath, 345 / 24);
    const metadata = failed.metadata!;
    metadata.longAudio = oldMetadata;
    metadata.longAudio.segments[2].status = 'failed';
    metadata.longAudio.segments[2].outputPath = null;
    metadata.longAudio.segments[2].error =
      'Segment 2 output duration 14.375s does not match expected 14.25s within one frame';
    harness.store.updateWork(original.id, { metadata });
    failAssembly = false;

    const retry = await harness.retryWork(original.id);
    const retried = await waitForWork(harness.store, retry.id, 'done');
    const retriedMetadata = longAudio(retried);

    expect(harness.comfy.submissions).toHaveLength(3);
    expect(retriedMetadata.segments[2].promptId).toBe(
      oldMetadata.segments[2].promptId,
    );
    expect(retriedMetadata.segments[2].outputPath).toContain(retry.id);
    expect(await readFile(retriedMetadata.segments[2].outputPath!, 'utf8')).toBe(
      'video-prompt-3',
    );
    expect(await readFile(retried.outputPath!, 'utf8')).toBe(
      'assembled-after-failed-segment-reuse',
    );
  });
});
