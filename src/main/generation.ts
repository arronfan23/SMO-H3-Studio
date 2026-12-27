import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ComfyClient, ComfyExecutionUpdate, ComfyOutputFile } from './comfy';
import {
  createFfprobeDurationReader,
  type AudioDurationReader,
} from './audio-duration';
import type { JobCoordinator } from './jobs';
import { planAudio } from './long-audio-plan';
import {
  createAudioWorkflow,
  createLongAudioPlanHash,
  createLongAudioWorkMetadata,
  runLongAudioGeneration,
} from './long-audio-generation';
import type { MediaRegistry } from './media';
import type { ConcatLockedBackgroundChunksInput } from './locked-background';
import type { Store } from './store';
import { isSpeechGenerationRequest } from './speech-generation';
import { isImageGenerationRequest } from './image-generation';
import {
  applySparkAcceleration,
  selectSparkAcceleration,
  type SparkAccelerationEnvironment,
} from './spark-acceleration';
import { patchWorkflow } from '../shared/workflow';
import {
  createNoReferenceTextWorkflow,
  createReferenceTextWorkflow,
  WORKFLOW_NODES,
  WORKFLOW_PATHS,
} from '../shared/workflow-nodes';
import type {
  AssembleLongAudioVideoInput,
  AssembleLongAudioVideoOptions,
  VideoAssemblyExecutor,
} from './video-assembly';
import type {
  GenerationRequest,
  GenerationStartResult,
  LongAudioWorkMetadata,
  VideoGenerationRequest,
  VideoMode,
  Work,
  WorkExecutionState,
  WorkProgress,
  WorkStage,
  WorkMetadata,
} from '../shared/types';

export interface GenerationExecutionOptions {
  workflowPath?: string;
  /** Main-process-only metadata and terminal notification for image batches. */
  imageBatch?: {
    id: string;
    index: number;
    total: number;
    baseSeed: number;
    seedMode: 'increment' | 'random';
  };
  onSettled?: (error?: unknown) => void;
  onWorkCreated?: (workId: string) => void;
}

export type GenerationHandler = (
  request: GenerationRequest,
  options?: GenerationExecutionOptions,
) => GenerationStartResult | Promise<GenerationStartResult>;

const WORKFLOW_FILENAMES = {
  text: 'text-ref2va.json',
  audio: 'audio-digital-human.json',
} as const;

const PROGRESS_FLUSH_INTERVAL_MS = 200;

type WorkflowGraph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

export interface GenerationHandlerOptions {
  store: Pick<Store, 'listAvatars' | 'getWork' | 'addWork' | 'updateWork'>;
  comfy: Pick<
    ComfyClient,
    'uploadFile' | 'submit' | 'waitForCompletion' | 'history' | 'cancel'
  >;
  jobCoordinator: Pick<JobCoordinator, 'activeCount' | 'enqueue'>;
  workflowsDirectory: string;
  outputDirectory: string;
  mediaRegistry: Pick<MediaRegistry, 'isSelectedFile' | 'isSelectedImage'>;
  uploadsDirectory: string;
  workflowResolver?: (mode: VideoMode) => string;
  ensureReady?: () => Promise<unknown>;
  acceleration?: SparkAccelerationEnvironment;
  copyFile?: typeof copyFile;
  durationReader?: AudioDurationReader;
  removeFile?: typeof rm;
  cleanupErrorReporter?: (error: unknown) => void;
  progressErrorReporter?: (error: unknown) => void;
  longAudioAssembler?: (
    input: AssembleLongAudioVideoInput,
    options?: AssembleLongAudioVideoOptions,
  ) => Promise<void>;
  longAudioBackgroundConcat?: (
    input: ConcatLockedBackgroundChunksInput,
  ) => Promise<void>;
  videoValidationExecutor?: VideoAssemblyExecutor;
  ffmpegPath?: string | (() => string);
  modelDirectory?: string | (() => string);
}

function resolveWorkflowPath(
  workflowsDirectory: string,
  requestedWorkflowPath: string,
): string {
  if (isAbsolute(requestedWorkflowPath)) return requestedWorkflowPath;
  const root = resolve(workflowsDirectory);
  const workflowPath = resolve(root, requestedWorkflowPath);
  const relativePath = relative(root, workflowPath);
  if (
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(".." + sep) ||
    isAbsolute(relativePath)
  ) {
    throw new Error("Workflow path escapes workflowsDirectory");
  }
  return workflowPath;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function collectRetryChain(
  store: Pick<Store, 'getWork'>,
  retryOf: string | undefined,
): Work[] {
  const works: Work[] = [];
  const visited = new Set<string>();
  let id = retryOf;
  while (id !== undefined && id.length > 0 && !visited.has(id)) {
    visited.add(id);
    const work = store.getWork(id);
    if (work === null) break;
    works.push(work);
    id = work.metadata?.retryOf;
  }
  return works;
}

function sanitizeRequest(request: VideoGenerationRequest): VideoGenerationRequest {
  const sanitized: VideoGenerationRequest = {
    mode: request.mode,
    avatarId: request.avatarId,
    prompt: request.prompt,
    duration: request.duration,
    seed: request.seed,
    steps: request.steps,
    referenceImagePaths: [...(request.referenceImagePaths ?? [])],
  };
  if (request.audioPath !== undefined) {
    sanitized.audioPath = request.audioPath;
  }
  if (request.trimStart !== undefined) {
    sanitized.trimStart = request.trimStart;
  }
  if (request.backgroundMode !== undefined) {
    sanitized.backgroundMode = request.backgroundMode;
  }
  if (request.backgroundImagePath !== undefined) {
    sanitized.backgroundImagePath = request.backgroundImagePath;
  }
  return sanitized;
}

function validateRequest(request: VideoGenerationRequest): void {
  if (
    request.avatarId !== null &&
    (typeof request.avatarId !== 'string' || request.avatarId.trim().length === 0)
  ) {
    throw new Error('avatarId must not be empty');
  }
  const referenceImagePaths = request.referenceImagePaths === undefined
    ? []
    : request.referenceImagePaths;
  if (
    !Array.isArray(referenceImagePaths) ||
    referenceImagePaths.length > 9 ||
    referenceImagePaths.some(
      (path) => typeof path !== 'string' || path.trim().length === 0,
    )
  ) {
    throw new Error('referenceImagePaths must contain at most 9 non-empty strings');
  }
  if (request.mode === 'audio' && referenceImagePaths.length > 0) {
    throw new Error('Reference images must be empty for audio generation');
  }
  if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
    throw new Error('Generation prompt must not be empty');
  }
  if (!Number.isInteger(request.seed) || request.seed < 0) {
    throw new Error('Generation seed must be a non-negative integer');
  }
  if (!Number.isInteger(request.steps) || request.steps < 1 || request.steps > 100) {
    throw new Error('Generation steps must be an integer between 1 and 100');
  }
  if (request.backgroundMode === 'locked' && request.mode !== 'audio') {
    throw new Error('Locked background is only available for audio digital humans');
  }
  if (request.backgroundMode === undefined && request.backgroundImagePath !== undefined) {
    throw new Error('backgroundImagePath requires locked background mode');
  }
  if (request.mode === 'text') {
    if (!Number.isFinite(request.duration) || request.duration < 4 || request.duration > 15) {
      throw new Error('Text duration must be between 4 and 15 seconds');
    }
    return;
  }
  if (request.mode !== 'audio') {
    throw new Error(`Invalid video mode: ${String(request.mode)}`);
  }
  if (typeof request.avatarId !== 'string' || request.avatarId.trim().length === 0) {
    throw new Error('avatarId must not be empty');
  }
  if (typeof request.audioPath !== 'string' || request.audioPath.trim().length === 0) {
    throw new Error('audioPath is required for audio generation');
  }
  if (!Number.isFinite(request.duration) || request.duration <= 0) {
    throw new Error('Audio duration must be a finite positive number');
  }
  if (
    request.trimStart !== undefined &&
    (!Number.isFinite(request.trimStart) || request.trimStart < 0)
  ) {
    throw new Error('Audio trimStart must be a finite non-negative number');
  }
  if (request.backgroundMode === 'locked') {
    if (request.duration <= 12) {
      throw new Error('Locked background requires audio longer than 12 seconds');
    }
    if (
      typeof request.backgroundImagePath !== 'string' ||
      request.backgroundImagePath.trim().length === 0
    ) {
      throw new Error('A clean background image is required when background is locked');
    }
  }
}

function selectVideoOutput(
  files: ComfyOutputFile[],
  mode: VideoMode,
): ComfyOutputFile {
  const outputNodeId = WORKFLOW_NODES[mode].output;
  const output = files.find(
    (file) =>
      file.type === 'output' &&
      file.nodeId === outputNodeId &&
      file.filename.toLowerCase().endsWith('.mp4'),
  );
  if (!output) {
    throw new Error(
      'ComfyUI history did not contain a video output in MP4 format for the current mode',
    );
  }
  return output;
}

function hasParentTraversal(value: string): boolean {
  return value.replaceAll('\\', '/').split('/').includes('..');
}

function resolveOutputPath(
  outputDirectory: string,
  file: ComfyOutputFile,
): string {
  const invalidPathError = () =>
    new Error('ComfyUI output path escapes the output directory');
  if (
    file.filename.length === 0 ||
    file.filename === '.' ||
    file.filename === '..' ||
    file.filename.includes('/') ||
    file.filename.includes('\\') ||
    hasParentTraversal(file.subfolder) ||
    hasParentTraversal(file.filename)
  ) {
    throw invalidPathError();
  }

  const root = resolve(outputDirectory);
  const outputPath = resolve(root, file.subfolder, file.filename);
  const relativePath = relative(root, outputPath);
  if (
    relativePath.length === 0 ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw invalidPathError();
  }
  return outputPath;
}

async function stageAudioFile(
  sourcePath: string,
  workId: string,
  uploadsDirectory: string,
  copy: typeof copyFile,
): Promise<string> {
  await mkdir(uploadsDirectory, { recursive: true });
  const destination = join(uploadsDirectory, `${workId}${extname(sourcePath).toLowerCase()}`);
  try {
    await copy(sourcePath, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await rm(destination, { force: true }).catch(() => undefined);
    }
    throw error;
  }
  return destination;
}

async function uploadStagedAudio(
  comfy: Pick<ComfyClient, 'uploadFile'>,
  stagedPath: string,
  remove: typeof rm,
): Promise<string> {
  try {
    return await comfy.uploadFile({ filePath: stagedPath, kind: 'audio' });
  } finally {
    await remove(stagedPath, { force: true });
  }
}

const REFERENCE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

async function cleanupStagedReference(
  stagedPath: string,
  remove: typeof rm,
  reportError: (error: unknown) => void,
): Promise<void> {
  try {
    await remove(stagedPath, { force: true });
  } catch (error) {
    try {
      reportError(error);
    } catch {
      // Cleanup reporting must not replace the original job outcome.
    }
  }
}

async function stageReferenceImage(
  sourcePath: string,
  workId: string,
  index: number,
  uploadsDirectory: string,
  copy: typeof copyFile,
  remove: typeof rm,
  reportError: (error: unknown) => void,
): Promise<string> {
  const extension = extname(sourcePath).toLowerCase();
  if (!REFERENCE_IMAGE_EXTENSIONS.has(extension)) {
    throw new Error('Reference image must be a PNG, JPEG, or WebP image');
  }
  await mkdir(uploadsDirectory, { recursive: true });
  const stagedPath = join(uploadsDirectory, `${workId}-${index}${extension}`);
  try {
    await copy(sourcePath, stagedPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await cleanupStagedReference(stagedPath, remove, reportError);
    }
    throw error;
  }
  return stagedPath;
}

function reportCleanupError(error: unknown): void {
  console.error('[SMO.H3 Studio] Failed to clean staged generation media', error);
}

function reportProgressError(error: unknown): void {
  console.warn('[SMO.H3 Studio] Failed to persist generation progress', error);
}

async function cleanupStagedAudio(
  stagedPath: string | undefined,
  remove: typeof rm,
  reportError: (error: unknown) => void,
): Promise<void> {
  if (stagedPath === undefined) {
    return;
  }
  try {
    await remove(stagedPath, { force: true });
  } catch (error) {
    try {
      reportError(error);
    } catch {
      // Cleanup reporting must not replace the original job outcome.
    }
  }
}

async function validateStagedAudioDuration(
  request: VideoGenerationRequest,
  stagedPath: string,
  readDuration: AudioDurationReader,
): Promise<void> {
  try {
    const actualDuration = await readDuration(stagedPath);
    if (!Number.isFinite(actualDuration) || actualDuration <= 0) {
      throw new Error('Actual audio duration must be a finite positive number');
    }
    const trimStart = request.trimStart ?? 0;
    const epsilonSeconds = 0.001;
    if (trimStart > actualDuration + epsilonSeconds) {
      throw new Error('trimStart exceeds the actual audio duration');
    }
    if (trimStart + request.duration > actualDuration + epsilonSeconds) {
      throw new Error('Audio trim range exceeds the actual duration');
    }
  } catch (error) {
    await rm(stagedPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function createGenerationHandler(
  options: GenerationHandlerOptions,
): GenerationHandler {
  const {
    store,
    comfy,
    jobCoordinator,
    workflowsDirectory,
    outputDirectory,
    mediaRegistry,
    uploadsDirectory,
  } = options;
  const copy = options.copyFile ?? copyFile;
  const readDuration = options.durationReader ?? createFfprobeDurationReader();
  const remove = options.removeFile ?? rm;
  const cleanupErrorReporter = options.cleanupErrorReporter ?? reportCleanupError;
  const progressErrorReporter = options.progressErrorReporter ?? reportProgressError;

  return async (input, executionOptions = {}) => {
    if (input.mode === 'speech') {
      throw new Error('Speech generation requires the speech generation handler');
    }
    if (input.mode === 'image') {
      throw new Error('Image generation requires the image generation handler');
    }
    validateRequest(input);
    const request = sanitizeRequest(input);
    const referenceImagePaths = request.mode === 'text'
      ? request.referenceImagePaths ?? []
      : [];
    const backgroundImagePath = request.mode === 'audio' &&
      request.backgroundMode === 'locked'
      ? request.backgroundImagePath!
      : undefined;
    const hasReferences = referenceImagePaths.length > 0;
    const avatar = hasReferences || request.avatarId === null
      ? null
      : store.listAvatars().find((candidate) => candidate.id === request.avatarId);
    if (!hasReferences && request.avatarId !== null && !avatar) {
      throw new Error(`Avatar not found: ${request.avatarId}`);
    }
    if (jobCoordinator.activeCount > 0) {
      throw new Error('Another generation is already running');
    }
    const originalRetryOf = input.retryOf;
    const workId = randomUUID();
    const workflowFilename = WORKFLOW_FILENAMES[request.mode];
    const defaultWorkflowPath = join(workflowsDirectory, workflowFilename);
    const requestedWorkflowPath =
      executionOptions.workflowPath ??
      options.workflowResolver?.(request.mode) ??
      defaultWorkflowPath;
    const workflowPath = resolveWorkflowPath(
      workflowsDirectory,
      requestedWorkflowPath,
    );
    const workflowVersion =
      executionOptions.workflowPath !== undefined
        ? executionOptions.workflowPath
        : resolve(workflowPath) === resolve(defaultWorkflowPath)
          ? workflowFilename
          : requestedWorkflowPath;
    const acceleration = selectSparkAcceleration(options.acceleration);
    const longAudioPlan =
      request.mode === 'audio' && request.duration > 12
        ? planAudio({
            trimStartMs: (request.trimStart ?? 0) * 1000,
            durationMs: request.duration * 1000,
          })
        : undefined;
    const longAudioPlanHash = longAudioPlan === undefined
      ? undefined
      : createLongAudioPlanHash({
          request: request as VideoGenerationRequest & { mode: 'audio' },
          workflowVersion,
          photoPath: avatar!.photoPath,
          modelDirectory: typeof options.modelDirectory === 'function'
            ? options.modelDirectory()
            : options.modelDirectory ?? workflowPath,
        });
    let longAudio = longAudioPlan === undefined
      ? undefined
      : createLongAudioWorkMetadata(longAudioPlan, longAudioPlanHash!);
    let stagedAudioPath: string | undefined;
    for (const referencePath of referenceImagePaths) {
      if (!(await mediaRegistry.isSelectedImage(referencePath))) {
        throw new Error(
          'Reference image path must be explicitly selected through files.selectImage',
        );
      }
    }
    if (
      backgroundImagePath !== undefined &&
      !(await mediaRegistry.isSelectedImage(backgroundImagePath))
    ) {
      throw new Error(
        'Background image path must be explicitly selected through files.selectImage',
      );
    }
    if (request.mode === 'audio') {
      const sourcePath = request.audioPath!;
      if (!(await mediaRegistry.isSelectedFile(sourcePath))) {
        throw new Error('Audio path must be explicitly selected through files.selectAudio');
      }
      stagedAudioPath = await stageAudioFile(
        sourcePath,
        workId,
        uploadsDirectory,
        copy,
      );
      await validateStagedAudioDuration(request, stagedAudioPath, readDuration);
    }
    const baseMetadata: WorkMetadata = {
      request,
      workflowVersion,
      acceleration,
      ...(originalRetryOf ? { retryOf: originalRetryOf } : {}),
    };

    // Execution and progress state are merged into every metadata write so a
    // stage update can never clobber request, workflowVersion, or retryOf.
    const nowIso = (): string => new Date().toISOString();
    let currentExecution: WorkExecutionState = {
      stage: 'local-queued',
      updatedAt: nowIso(),
      lastProgressAt: nowIso(),
    };
    let latestProgress: WorkProgress | null = null;

    const writeState = (): void => {
      const progressChanged =
        latestProgress !== null && !sameProgress(lastWrittenProgress, latestProgress);
      try {
        store.updateWork(workId, {
          metadata: {
            ...baseMetadata,
            ...(longAudio !== undefined ? { longAudio } : {}),
            execution: currentExecution,
            // Store.updateWork replaces metadata wholesale, so a stage-only
            // update must still carry the last written frame progress.
            ...(latestProgress !== null ? { progress: latestProgress } : {}),
          },
        });
        if (progressChanged) {
          lastWrittenProgress = latestProgress;
        }
      } catch (error) {
        progressErrorReporter(error);
      }
    };

    const setExecution = (stage: WorkStage, queuePosition?: number): void => {
      const now = nowIso();
      const progressed =
        currentExecution.stage !== stage ||
        currentExecution.queuePosition !== queuePosition;
      currentExecution = {
        stage,
        updatedAt: now,
        lastProgressAt: progressed ? now : currentExecution.lastProgressAt,
        ...(queuePosition !== undefined ? { queuePosition } : {}),
      };
      writeState();
    };

    if (jobCoordinator.activeCount > 0) {
      await cleanupStagedAudio(stagedAudioPath, remove, cleanupErrorReporter);
      throw new Error('Another generation is already running');
    }
    store.addWork({
      id: workId,
      avatarId: hasReferences ? null : request.avatarId,
      mode: request.mode,
      outputPath: null,
      status: 'pending',
      promptId: null,
      metadata: {
        ...baseMetadata,
        ...(longAudio !== undefined ? { longAudio } : {}),
        execution: currentExecution,
      },
      error: null,
    });

    const execution = {
      cancelRequested: false,
      cleanupSent: false,
    };
    let longAudioAbortController: AbortController | undefined;
    let submittedPromptId: string | undefined;
    const throwIfCancelled = (): void => {
      if (execution.cancelRequested) {
        throw new Error('Generation cancelled');
      }
    };
    // Targeted cleanup: only the submitted prompt id is ever cancelled, so a
    // stale or unrelated backend task is never interrupted by mistake.
    const cleanupSubmittedPrompt = async (): Promise<void> => {
      if (
        submittedPromptId === undefined ||
        execution.cleanupSent
      ) {
        return;
      }
      execution.cleanupSent = true;
      await comfy.cancel(submittedPromptId);
    };
    const notePromptSubmitted = (promptId: string): void => {
      submittedPromptId = promptId;
      execution.cleanupSent = false;
      store.updateWork(workId, { promptId });
    };
    const notePromptFinished = (): void => {
      submittedPromptId = undefined;
    };
    const interruptIfRequested = async (): Promise<void> => {
      if (!execution.cancelRequested) {
        return;
      }
      await cleanupSubmittedPrompt();
    };

    // Progress persistence is best-effort: a transient store failure must not
    // fail the run, and frame events are coalesced into a 200ms write window.
    let lastWrittenProgress: WorkProgress | null = null;
    let pendingProgress: WorkProgress | null = null;
    let progressTimer: ReturnType<typeof setTimeout> | null = null;

    const sameProgress = (a: WorkProgress | null, b: WorkProgress): boolean =>
      a !== null && a.value === b.value && a.max === b.max;

    const writeProgress = (progress: WorkProgress): void => {
      const now = nowIso();
      const stage: WorkStage =
        currentExecution.stage === 'executing' || currentExecution.stage === 'sampling'
          ? 'sampling'
          : currentExecution.stage;
      currentExecution = {
        ...currentExecution,
        stage,
        updatedAt: now,
        lastProgressAt: now,
      };
      latestProgress = progress;
      try {
        store.updateWork(workId, {
          metadata: {
            ...baseMetadata,
            ...(longAudio !== undefined ? { longAudio } : {}),
            execution: currentExecution,
            progress,
          },
        });
        lastWrittenProgress = progress;
      } catch (error) {
        progressErrorReporter(error);
      }
    };

    const flushProgress = (progress: WorkProgress): void => {
      if (progressTimer !== null) {
        if (!sameProgress(lastWrittenProgress, progress)) {
          pendingProgress = progress;
        }
        return;
      }
      if (sameProgress(lastWrittenProgress, progress)) {
        return;
      }
      writeProgress(progress);
      progressTimer = setTimeout(() => {
        progressTimer = null;
        const latest = pendingProgress;
        pendingProgress = null;
        if (latest !== null && !sameProgress(lastWrittenProgress, latest)) {
          writeProgress(latest);
        }
      }, PROGRESS_FLUSH_INTERVAL_MS);
    };

    const flushPendingProgress = (): void => {
      if (progressTimer !== null) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      const latest = pendingProgress;
      pendingProgress = null;
      if (latest !== null && !sameProgress(lastWrittenProgress, latest)) {
        writeProgress(latest);
      }
    };

    const handleExecutionUpdate = (update: ComfyExecutionUpdate): void => {
      setExecution(update.stage, update.queuePosition);
    };

    const run = async (): Promise<void> => {
      try {
        throwIfCancelled();
        await options.ensureReady?.();
        throwIfCancelled();
        setExecution('uploading');
        const uploadedNames: string[] = [];
        for (const [index, sourcePath] of referenceImagePaths.entries()) {
          const stagedPath = await stageReferenceImage(
            sourcePath,
            workId,
            index,
            uploadsDirectory,
            copy,
            remove,
            cleanupErrorReporter,
          );
          try {
            throwIfCancelled();
            uploadedNames.push(
              await comfy.uploadFile({ filePath: stagedPath, kind: 'image' }),
            );
            throwIfCancelled();
          } finally {
            await cleanupStagedReference(
              stagedPath,
              remove,
              cleanupErrorReporter,
            );
          }
        }
        const image = hasReferences || avatar === null
          ? undefined
          : await comfy.uploadFile({
              filePath: avatar!.photoPath,
              kind: 'image',
            });
        throwIfCancelled();
        const audio =
          request.mode === 'audio'
            ? longAudioPlan !== undefined
              ? await comfy.uploadFile({ filePath: stagedAudioPath!, kind: 'audio' })
              : await uploadStagedAudio(comfy, stagedAudioPath!, remove)
            : undefined;
        const backgroundImage = backgroundImagePath === undefined
          ? undefined
          : await (async () => {
              const stagedPath = await stageReferenceImage(
                backgroundImagePath,
                workId,
                9,
                uploadsDirectory,
                copy,
                remove,
                cleanupErrorReporter,
              );
              try {
                return await comfy.uploadFile({ filePath: stagedPath, kind: 'image' });
              } finally {
                await cleanupStagedReference(
                  stagedPath,
                  remove,
                  cleanupErrorReporter,
                );
              }
            })();
        throwIfCancelled();
        const frozen = JSON.parse(
          await readFile(workflowPath, 'utf8'),
        ) as WorkflowGraph;
        throwIfCancelled();
        const configuredTransition =
          frozen[WORKFLOW_NODES[request.mode].seed].inputs.transition_step;
        if (!Number.isSafeInteger(configuredTransition) || (configuredTransition as number) < 1) {
          throw new Error('SelfLift transition_step must be a positive integer');
        }
        // SelfLift reuses the final low-resolution prediction at the lift and
        // therefore needs at least one subsequent high-resolution evaluation.
        const transitionStep = Math.min(
          configuredTransition as number,
          Math.max(1, request.steps - 1),
        );
        if (request.mode === 'audio' && longAudioPlan !== undefined) {
          longAudioAbortController = new AbortController();
          const outputPath = await runLongAudioGeneration({
            request: request as VideoGenerationRequest & { mode: 'audio' },
            workId,
            plan: longAudioPlan,
            planHash: longAudioPlanHash!,
            frozen,
            image: image!,
            audio: audio!,
            transitionStep,
            acceleration,
            sourceAudioPath: stagedAudioPath!,
            outputDirectory,
            ...(backgroundImage === undefined
              ? {}
              : { background: { image: backgroundImage } }),
            backgroundConcat: options.longAudioBackgroundConcat,
            previousWorks: collectRetryChain(store, originalRetryOf),
            comfy,
            copyFile: copy,
            assemble: options.longAudioAssembler,
            ffmpegPath: options.ffmpegPath,
            durationReader: readDuration,
            videoValidationExecutor: options.videoValidationExecutor,
            signal: longAudioAbortController.signal,
            throwIfCancelled,
            interruptIfRequested,
            onPromptSubmitted: notePromptSubmitted,
            onPromptFinished: notePromptFinished,
            onMetadata: (metadata, stage, queuePosition) => {
              longAudio = metadata;
              if (stage === undefined) {
                writeState();
              } else {
                setExecution(stage, queuePosition);
              }
            },
            onProgress: (progress, metadata) => {
              longAudio = metadata;
              flushProgress(progress);
            },
            selectOutput: (files) => selectVideoOutput(files, 'audio'),
            resolveOutputPath: (file) => resolveOutputPath(outputDirectory, file),
          });
          store.updateWork(workId, {
            status: 'done',
            outputPath,
            completedAt: nowIso(),
            error: null,
          });
          return;
        }

        let workflow: WorkflowGraph;
        if (request.mode === 'text') {
          const changes: Record<string, unknown> = {
            ...(hasReferences || request.avatarId === null
              ? {}
              : { [WORKFLOW_PATHS.text.image]: image }),
            [WORKFLOW_PATHS.text.prompt]: request.prompt,
            [WORKFLOW_PATHS.text.duration]: request.duration,
            [WORKFLOW_PATHS.text.seed]: request.seed,
            [WORKFLOW_PATHS.text.steps]: request.steps,
            [WORKFLOW_PATHS.text.output]: `SMO-H3/${workId}`,
            [WORKFLOW_PATHS.text.transitionStep]: transitionStep,
          };
          if (request.steps === 1) {
            changes[WORKFLOW_PATHS.text.sigmaRefinerStart] = 20;
          }
          const patched = patchWorkflow(frozen, changes);
          workflow = applySparkAcceleration(
            hasReferences
              ? createReferenceTextWorkflow(patched, uploadedNames)
              : request.avatarId === null
                ? createNoReferenceTextWorkflow(patched)
                : patched,
            acceleration,
          );
        } else {
          workflow = createAudioWorkflow({
            frozen,
            request: request as VideoGenerationRequest & { mode: 'audio' },
            workId,
            image: image!,
            audio: audio!,
            transitionStep,
            acceleration,
          });
        }
        throwIfCancelled();
        const submitted = await comfy.submit(workflow);
        notePromptSubmitted(submitted.prompt_id);
        setExecution('backend-queued');
        await interruptIfRequested();
        throwIfCancelled();
        await comfy.waitForCompletion(
          submitted.prompt_id,
          flushProgress,
          handleExecutionUpdate,
        );
        notePromptFinished();
        setExecution('finalizing');
        throwIfCancelled();
        const files = await comfy.history(submitted.prompt_id);
        throwIfCancelled();
        const output = selectVideoOutput(files, request.mode);
        const outputPath = resolveOutputPath(outputDirectory, output);
        throwIfCancelled();
        store.updateWork(workId, {
          status: 'done',
          outputPath,
          completedAt: nowIso(),
          error: null,
        });
      } catch (error) {
        let failure = error;
        try {
          await interruptIfRequested();
        } catch (cancellationError) {
          failure = cancellationError;
        }
        if (execution.cancelRequested) {
          // A user-requested cancel always settles with the same message,
          // whichever backend race (queue miss, interruption) surfaced first.
          failure = new Error('Generation cancelled');
        } else {
          // Timeout or unexpected failure: never leave the submitted prompt
          // running on the backend while the work is marked failed.
          try {
            await cleanupSubmittedPrompt();
          } catch {
            // Precise cleanup is best-effort; the original failure stands.
          }
        }
        if (longAudio !== undefined && longAudio.phase !== 'failed') {
          longAudio = { ...longAudio, phase: 'failed' };
          writeState();
        }
        store.updateWork(workId, {
          status: 'failed',
          error: errorMessage(failure),
        });
        throw failure;
      } finally {
        flushPendingProgress();
        await cleanupStagedAudio(stagedAudioPath, remove, cleanupErrorReporter);
      }
    };

    try {
      // Runtime failures settle in Store and coordinator events; callers
      // receive the started id immediately.
      void jobCoordinator
        .enqueue({
          id: workId,
          run,
          cancel: async () => {
            execution.cancelRequested = true;
            longAudioAbortController?.abort();
            await interruptIfRequested();
          },
        })
        .catch(() => undefined);
      return { id: workId };
    } catch (error) {
      await cleanupStagedAudio(stagedAudioPath, remove, cleanupErrorReporter);
      store.updateWork(workId, {
        status: 'failed',
        error: errorMessage(error),
      });
      throw error;
    }
  };
}

export interface RetryHandlerOptions {
  store: Pick<Store, 'getWork' | 'listAvatars'>;
  mediaRegistry: Pick<
    MediaRegistry,
    'authorizeSelectedFile' | 'authorizeSelectedImage'
  >;
  startGeneration: GenerationHandler;
}

type RetryableRequest = Omit<VideoGenerationRequest, 'steps'> & {
  steps?: VideoGenerationRequest['steps'];
};

function isRetryableRequest(value: unknown): value is RetryableRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const request = value as Record<string, unknown>;
  if (request.mode !== 'text' && request.mode !== 'audio') {
    return false;
  }
  const hasAvatar =
    typeof request.avatarId === 'string' && request.avatarId.trim().length > 0;
  if (!hasAvatar && !(request.mode === 'text' && request.avatarId === null)) {
    return false;
  }
  if (request.referenceImagePaths !== undefined) {
    if (
      !Array.isArray(request.referenceImagePaths) ||
      request.referenceImagePaths.length > 9 ||
      request.referenceImagePaths.some(
        (path) => typeof path !== 'string' || path.trim().length === 0,
      ) ||
      (request.mode === 'audio' && request.referenceImagePaths.length > 0)
    ) {
      return false;
    }
  }
  if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
    return false;
  }
  if (
    typeof request.duration !== 'number' ||
    !Number.isFinite(request.duration) ||
    request.duration <= 0
  ) {
    return false;
  }
  if (
    typeof request.seed !== 'number' ||
    !Number.isInteger(request.seed) ||
    request.seed < 0
  ) {
    return false;
  }
  if (
    request.steps !== undefined &&
    (typeof request.steps !== 'number' ||
      !Number.isInteger(request.steps) ||
      request.steps < 1 ||
      request.steps > 100)
  ) {
    return false;
  }
  if (request.audioPath !== undefined) {
    if (typeof request.audioPath !== 'string' || request.audioPath.trim().length === 0) {
      return false;
    }
  }
  if (request.trimStart !== undefined) {
    if (
      typeof request.trimStart !== 'number' ||
      !Number.isFinite(request.trimStart) ||
      request.trimStart < 0
    ) {
      return false;
    }
  }
  if (request.mode === 'audio' && request.audioPath === undefined) {
    return false;
  }
  if (request.backgroundMode !== undefined && request.backgroundMode !== 'locked') {
    return false;
  }
  if (request.backgroundMode === 'locked') {
    if (
      request.mode !== 'audio' ||
      request.duration <= 12 ||
      typeof request.backgroundImagePath !== 'string' ||
      request.backgroundImagePath.trim().length === 0
    ) {
      return false;
    }
  } else if (request.backgroundImagePath !== undefined) {
    return false;
  }
  if (request.subtitles !== undefined && typeof request.subtitles !== 'boolean') {
    return false;
  }
  return true;
}

function isRetryableMetadata(value: unknown): value is {
  request: RetryableRequest;
  workflowVersion: string;
} {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.workflowVersion === 'string' &&
    record.workflowVersion.length > 0 &&
    isRetryableRequest(record.request)
  );
}

export function createRetryHandler(
  options: RetryHandlerOptions,
): (id: string) => Promise<GenerationStartResult> {
  const { store, mediaRegistry, startGeneration } = options;

  return async (id) => {
    const work = store.getWork(id);
    if (work === null) {
      throw new Error(`Work not found: ${id}`);
    }
    if (work.status !== 'failed') {
      throw new Error('Only failed works can be retried');
    }
    if (work.mode === 'speech') {
      if (!isSpeechGenerationRequest(work.metadata?.request)) {
        throw new Error('Work metadata is missing a valid speech request');
      }
      const storedRequest = work.metadata.request;
      if (storedRequest.speechMode === 'clone') {
        const referenceAudioPath = storedRequest.referenceAudioPath!;
        try {
          const referenceStats = await stat(referenceAudioPath);
          if (!referenceStats.isFile()) {
            throw new Error('Original reference audio is not a file');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error('Original reference audio is missing');
          }
          throw error;
        }
        await mediaRegistry.authorizeSelectedFile(referenceAudioPath);
      }
      return startGeneration({ ...storedRequest, retryOf: id });
    }
    if (work.mode === 'image') {
      if (
        !isImageGenerationRequest(work.metadata?.request) ||
        typeof work.metadata?.workflowVersion !== 'string' ||
        work.metadata.workflowVersion.length === 0
      ) {
        throw new Error('Work metadata is missing a valid image request or workflowVersion');
      }
      const storedRequest = work.metadata.request;
      for (const referencePath of storedRequest.referenceImagePaths ?? []) {
        try {
          const referenceStats = await stat(referencePath);
          if (!referenceStats.isFile()) {
            throw new Error('Original reference image is not a file');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error('Original reference image missing');
          }
          throw error;
        }
        await mediaRegistry.authorizeSelectedImage(referencePath);
      }
      return startGeneration(
        { ...storedRequest, retryOf: id },
        { workflowPath: work.metadata.workflowVersion },
      );
    }
    if (!isRetryableMetadata(work.metadata)) {
      throw new Error('Work metadata is missing request or workflowVersion');
    }

    const storedRequest = work.metadata.request;
    const request: VideoGenerationRequest = {
      ...storedRequest,
      steps: storedRequest.steps ?? (storedRequest.mode === 'text' ? 8 : 6),
    };
    const referenceImagePaths = request.mode === 'text'
      ? request.referenceImagePaths ?? []
      : [];
    const hasReferences = referenceImagePaths.length > 0;
    for (const referencePath of referenceImagePaths) {
      try {
        const referenceStats = await stat(referencePath);
        if (!referenceStats.isFile()) {
          throw new Error('Original reference image is not a file');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('Original reference image missing');
        }
        throw error;
      }
      await mediaRegistry.authorizeSelectedImage(referencePath);
    }
    if (!hasReferences && request.avatarId !== null) {
      const avatar = store
        .listAvatars()
        .find((candidate) => candidate.id === request.avatarId);
      if (avatar === undefined) {
        throw new Error(`Avatar not found: ${request.avatarId}`);
      }

      try {
        const photoStats = await stat(avatar.photoPath);
        if (!photoStats.isFile()) {
          throw new Error('Avatar photo is not a file');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('Original avatar photo is missing');
        }
        throw error;
      }
    }

    if (request.mode === 'audio') {
      const audioPath = request.audioPath;
      if (typeof audioPath !== 'string' || audioPath.trim().length === 0) {
        throw new Error('audioPath is required for audio generation');
      }
      try {
        const audioStats = await stat(audioPath);
        if (!audioStats.isFile()) {
          throw new Error('Original audio is not a file');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('Original audio is missing');
        }
        throw error;
      }
      await mediaRegistry.authorizeSelectedFile(audioPath);
    }
    if (request.backgroundMode === 'locked') {
      const backgroundImagePath = request.backgroundImagePath!;
      try {
        const backgroundStats = await stat(backgroundImagePath);
        if (!backgroundStats.isFile()) {
          throw new Error('Original background image is not a file');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('Original background image is missing');
        }
        throw error;
      }
      await mediaRegistry.authorizeSelectedImage(backgroundImagePath);
    }

    return startGeneration(
      { ...request, retryOf: id },
      { workflowPath: work.metadata.workflowVersion },
    );
  };
}
