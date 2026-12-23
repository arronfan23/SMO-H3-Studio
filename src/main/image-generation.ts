import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { patchAnimaWorkflow } from './anima-workflow';
import type {
  ComfyClient,
  ComfyExecutionUpdate,
  ComfyOutputFile,
} from './comfy';
import type { GenerationExecutionOptions } from './generation';
import {
  patchQwenImageWorkflow,
  patchQwenReferenceImageWorkflow,
  type ImageWorkflowGraph,
} from './image-workflow';
import type { JobCoordinator } from './jobs';
import type { MediaRegistry } from './media';
import type { MediaComponentService } from './media-components';
import type { ImageModelService } from './image-model-service';
import { patchKrea2Workflow } from './krea2-workflow';
import type { Store } from './store';
import {
  IMAGE_MODEL_IDS,
  type ImageModelId,
} from '../shared/image-models';
import type {
  GenerationStartResult,
  ImageGenerationRequest,
  WorkExecutionState,
  WorkMetadata,
  WorkProgress,
  WorkStage,
} from '../shared/types';

const DEFAULT_IMAGE_MODEL_ID = 'qwen-image-2.1' satisfies ImageModelId;
const IMAGE_WORKFLOW_FILENAMES: Record<ImageModelId, string> = {
  'qwen-image-2.1': 'qwen-image-2-1.json',
  'krea2-turbo': 'krea2-turbo.json',
  'anima-turbo': 'anima-turbo.json',
};
const PROGRESS_FLUSH_INTERVAL_MS = 200;

export interface ImageGenerationHandlerOptions {
  store: Pick<Store, 'addWork' | 'getWork' | 'updateWork'>;
  comfy: Pick<
    ComfyClient,
    'uploadFile' | 'submit' | 'waitForCompletion' | 'history' | 'cancel'
  >;
  mediaComponents?: Pick<MediaComponentService, 'getState'>;
  imageModels?: Pick<ImageModelService, 'list' | 'getState'>;
  mediaRegistry: Pick<MediaRegistry, 'isSelectedImage'>;
  jobCoordinator: Pick<JobCoordinator, 'activeCount' | 'enqueue'>;
  workflowsDirectory: string;
  outputDirectory: string;
  uploadsDirectory: string;
  ensureReady?: () => Promise<unknown>;
  idGenerator?: () => string;
  copyFile?: typeof copyFile;
  removeFile?: typeof rm;
  cleanupErrorReporter?: (error: unknown) => void;
  progressErrorReporter?: (error: unknown) => void;
}

export type ImageGenerationHandler = (
  request: ImageGenerationRequest,
  options?: GenerationExecutionOptions,
) => GenerationStartResult | Promise<GenerationStartResult>;

export type ImageGenerationStartFailureRecorder = (
  request: ImageGenerationRequest,
  options: GenerationExecutionOptions,
  error: unknown,
) => GenerationStartResult | Promise<GenerationStartResult>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validDimension(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 256 &&
    value <= 4096 &&
    value % 32 === 0
  );
}

export function validateImageGenerationRequest(
  request: ImageGenerationRequest,
): void {
  if (request?.mode !== 'image') {
    throw new Error('Invalid image generation mode');
  }
  if (
    request.modelId !== undefined &&
    !IMAGE_MODEL_IDS.some((modelId) => modelId === request.modelId)
  ) {
    throw new Error(`Unknown image model: ${String(request.modelId)}`);
  }
  if (!nonEmptyString(request.prompt)) {
    throw new Error('Image prompt must not be empty');
  }
  if (!validDimension(request.width)) {
    throw new Error('width must be an integer from 256 to 4096 and a multiple of 32');
  }
  if (!validDimension(request.height)) {
    throw new Error('height must be an integer from 256 to 4096 and a multiple of 32');
  }
  if (!Number.isSafeInteger(request.seed) || request.seed < 0) {
    throw new Error('Image seed must be a non-negative safe integer');
  }
  const batchCount = request.batchCount ?? 1;
  if (!Number.isInteger(batchCount) || batchCount < 1 || batchCount > 20) {
    throw new Error('batchCount must be an integer from 1 to 20');
  }
  const seedMode = request.seedMode ?? 'increment';
  if (seedMode !== 'increment' && seedMode !== 'random') {
    throw new Error('seedMode must be increment or random');
  }
  if (
    seedMode === 'increment' &&
    request.seed > Number.MAX_SAFE_INTEGER - (batchCount - 1)
  ) {
    throw new Error('Image seed increment exceeds the maximum safe integer');
  }
  if (!Number.isInteger(request.steps) || request.steps < 1 || request.steps > 100) {
    throw new Error('Image steps must be an integer from 1 to 100');
  }
  if (
    request.referenceImagePaths !== undefined &&
    (!Array.isArray(request.referenceImagePaths) ||
      request.referenceImagePaths.length > 4 ||
      request.referenceImagePaths.some((path) => !nonEmptyString(path)))
  ) {
    throw new Error(
      'referenceImagePaths must be an array of at most 4 non-empty strings',
    );
  }
  if (request.retryOf !== undefined && !nonEmptyString(request.retryOf)) {
    throw new Error('retryOf must not be empty');
  }
}

export function isImageGenerationRequest(
  value: unknown,
): value is ImageGenerationRequest {
  if (typeof value !== 'object' || value === null) return false;
  try {
    validateImageGenerationRequest(value as ImageGenerationRequest);
    return true;
  } catch {
    return false;
  }
}

function sanitizeRequest(
  input: ImageGenerationRequest,
): ImageGenerationRequest {
  const request: ImageGenerationRequest = {
    mode: 'image',
    modelId: input.modelId ?? DEFAULT_IMAGE_MODEL_ID,
    prompt: input.prompt,
    width: input.width,
    height: input.height,
    seed: input.seed,
    steps: input.steps,
  };
  if (input.referenceImagePaths !== undefined) {
    request.referenceImagePaths = [...input.referenceImagePaths];
  }
  if (input.batchCount !== undefined) request.batchCount = input.batchCount;
  if (input.seedMode !== undefined) request.seedMode = input.seedMode;
  return request;
}

const REFERENCE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

async function stageReferenceImage(
  sourcePath: string,
  workId: string,
  index: number,
  uploadsDirectory: string,
  copy: typeof copyFile,
  remove: typeof rm,
  reportCleanupError: (error: unknown) => void,
): Promise<string> {
  const extension = extname(sourcePath).toLowerCase();
  if (!REFERENCE_IMAGE_EXTENSIONS.has(extension)) {
    throw new Error('Reference image must be a PNG, JPEG, or WebP image');
  }
  await mkdir(uploadsDirectory, { recursive: true });
  const stagedPath = join(
    uploadsDirectory,
    `${workId}-${index}${extension}`,
  );
  try {
    await copy(sourcePath, stagedPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await cleanupStagedImage(stagedPath, remove, reportCleanupError);
    }
    throw error;
  }
  return stagedPath;
}

function reportCleanupError(error: unknown): void {
  console.error('[SMO.H3 Studio] Failed to clean staged reference image', error);
}

async function cleanupStagedImage(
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

function resolveWorkflowPath(
  workflowsDirectory: string,
  requestedWorkflowPath: string,
): string {
  if (isAbsolute(requestedWorkflowPath)) return requestedWorkflowPath;
  const root = resolve(workflowsDirectory);
  const workflowPath = resolve(root, requestedWorkflowPath);
  const child = relative(root, workflowPath);
  if (
    child.length === 0 ||
    child === '..' ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child)
  ) {
    throw new Error('Workflow path escapes workflowsDirectory');
  }
  return workflowPath;
}

function hasParentTraversal(value: string): boolean {
  return value.replaceAll('\\', '/').split('/').includes('..');
}

function assertPathInside(root: string, outputPath: string): void {
  const child = relative(root, outputPath);
  if (
    child.length === 0 ||
    child === '..' ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child)
  ) {
    throw new Error('Image output path escapes the output directory');
  }
}

interface ImageOutputTarget {
  directory: string;
  filenamePrefix: string;
}

function imageOutputTarget(
  outputDirectory: string,
  workId: string,
): ImageOutputTarget {
  if (
    !nonEmptyString(workId) ||
    workId !== workId.trim() ||
    workId === '.' ||
    workId === '..' ||
    workId.includes('/') ||
    workId.includes('\\') ||
    workId.includes(':')
  ) {
    throw new Error('Image output path escapes the SMO-Image output directory');
  }
  const root = resolve(outputDirectory);
  const directory = resolve(root, 'SMO-Image');
  assertPathInside(root, directory);
  return { directory, filenamePrefix: `${workId}_` };
}

function resolveHistoryOutputPath(
  outputDirectory: string,
  file: ComfyOutputFile,
): string {
  if (
    file.filename.length === 0 ||
    file.filename === '.' ||
    file.filename === '..' ||
    file.filename.includes('/') ||
    file.filename.includes('\\') ||
    hasParentTraversal(file.filename) ||
    hasParentTraversal(file.subfolder)
  ) {
    throw new Error('ComfyUI image output path escapes the output directory');
  }
  const root = resolve(outputDirectory);
  const outputPath = resolve(root, file.subfolder, file.filename);
  assertPathInside(root, outputPath);
  return outputPath;
}

function selectImageOutput(
  files: ComfyOutputFile[],
  outputNodeId: string,
  target: ImageOutputTarget,
  outputDirectory: string,
): string {
  for (const file of files) {
    if (
      file.nodeId !== outputNodeId ||
      file.type !== 'output' ||
      file.kind !== 'images' ||
      !file.filename.toLowerCase().endsWith('.png')
    ) {
      continue;
    }
    const outputPath = resolveHistoryOutputPath(outputDirectory, file);
    const counter = file.filename.slice(target.filenamePrefix.length, -4);
    if (
      dirname(outputPath) === target.directory &&
      file.filename.startsWith(target.filenamePrefix) &&
      /^[0-9]{5}$/.test(counter)
    ) {
      return outputPath;
    }
  }
  throw new Error(
    'ComfyUI history did not contain the expected PNG for the image output node',
  );
}

function reportProgressError(error: unknown): void {
  console.warn('[SMO.H3 Studio] Failed to persist image generation progress', error);
}

interface ImageGenerationWorkPlan {
  request: ImageGenerationRequest;
  modelId: ImageModelId;
  workflowFilename: string;
  workflowVersion: string;
}

function resolveImageGenerationWorkPlan(
  input: ImageGenerationRequest,
  executionOptions: GenerationExecutionOptions,
  imageModels: ImageGenerationHandlerOptions['imageModels'],
  mediaComponents: ImageGenerationHandlerOptions['mediaComponents'],
): ImageGenerationWorkPlan {
  validateImageGenerationRequest(input);
  const request = sanitizeRequest(input);
  const modelId = request.modelId!;
  if (
    modelId !== DEFAULT_IMAGE_MODEL_ID &&
    (request.referenceImagePaths?.length ?? 0) > 0
  ) {
    throw new Error(
      `Reference images are not supported for text-to-image model ${modelId}`,
    );
  }
  const definition = imageModels?.list().find((model) => model.id === modelId);
  let workflowFilename: string;
  if (definition) {
    workflowFilename = definition.workflowFile;
  } else if (
    !imageModels &&
    modelId === DEFAULT_IMAGE_MODEL_ID &&
    mediaComponents
  ) {
    workflowFilename = IMAGE_WORKFLOW_FILENAMES[modelId];
  } else {
    throw new Error(`Image model ${modelId} is not registered`);
  }
  return {
    request,
    modelId,
    workflowFilename,
    workflowVersion: executionOptions.workflowPath ?? workflowFilename,
  };
}

function imageWorkMetadata(
  plan: ImageGenerationWorkPlan,
  executionOptions: GenerationExecutionOptions,
  retryOf: string | undefined,
): WorkMetadata {
  return {
    modelId: plan.modelId,
    request: plan.request,
    workflowVersion: plan.workflowVersion,
    ...(executionOptions.imageBatch === undefined
      ? {}
      : {
          batchId: executionOptions.imageBatch.id,
          batchIndex: executionOptions.imageBatch.index,
          batchTotal: executionOptions.imageBatch.total,
          batchBaseSeed: executionOptions.imageBatch.baseSeed,
          batchSeedMode: executionOptions.imageBatch.seedMode,
        }),
    ...(retryOf === undefined ? {} : { retryOf }),
  };
}

export interface ImageGenerationStartFailureRecorderOptions {
  store: Pick<Store, 'addWork' | 'listWorks' | 'updateWork'>;
  mediaComponents?: Pick<MediaComponentService, 'getState'>;
  imageModels?: Pick<ImageModelService, 'list' | 'getState'>;
  idGenerator?: () => string;
}

export function createImageGenerationStartFailureRecorder(
  options: ImageGenerationStartFailureRecorderOptions,
): ImageGenerationStartFailureRecorder {
  const createId = options.idGenerator ?? randomUUID;
  return (input, executionOptions, error) => {
    const plan = resolveImageGenerationWorkPlan(
      input,
      executionOptions,
      options.imageModels,
      options.mediaComponents,
    );
    const metadata = imageWorkMetadata(plan, executionOptions, input.retryOf);
    const batch = executionOptions.imageBatch;
    const existing = batch === undefined
      ? undefined
      : options.store.listWorks().find((work) =>
          work.metadata?.batchId === batch.id &&
          work.metadata?.batchIndex === batch.index
        );
    const message = errorMessage(error);
    if (existing) {
      options.store.updateWork(existing.id, {
        status: 'failed',
        outputPath: null,
        completedAt: null,
        error: message,
        metadata: { ...existing.metadata, ...metadata },
      });
      return { id: existing.id };
    }

    const id = createId();
    const now = new Date().toISOString();
    options.store.addWork({
      id,
      avatarId: null,
      mode: 'image',
      outputPath: null,
      status: 'failed',
      completedAt: null,
      promptId: null,
      metadata: {
        ...metadata,
        execution: {
          stage: 'local-queued',
          updatedAt: now,
          lastProgressAt: now,
        },
      },
      error: message,
    });
    return { id };
  };
}

export function createImageGenerationHandler(
  options: ImageGenerationHandlerOptions,
): ImageGenerationHandler {
  const { store, comfy, mediaComponents, mediaRegistry, jobCoordinator } = options;
  const { imageModels } = options;
  const createId = options.idGenerator ?? randomUUID;
  const copy = options.copyFile ?? copyFile;
  const remove = options.removeFile ?? rm;
  const cleanupErrorReporter = options.cleanupErrorReporter ?? reportCleanupError;
  const progressErrorReporter =
    options.progressErrorReporter ?? reportProgressError;

  const requireReadyModel = (modelId: ImageModelId): void => {
    if (imageModels) {
      if (imageModels.getState(modelId).status !== 'ready') {
        throw new Error(`Image model ${modelId} must be installed and ready`);
      }
      return;
    }
    if (modelId === DEFAULT_IMAGE_MODEL_ID && mediaComponents) {
      if (mediaComponents.getState('image').status !== 'ready') {
        throw new Error('Image component must be installed and ready');
      }
      return;
    }
    throw new Error(`Image model ${modelId} must be installed and ready`);
  };

  return async (input, executionOptions = {}) => {
    const plan = resolveImageGenerationWorkPlan(
      input,
      executionOptions,
      imageModels,
      mediaComponents,
    );
    const { request, modelId, workflowFilename, workflowVersion } = plan;
    requireReadyModel(modelId);
    if (jobCoordinator.activeCount > 0) {
      throw new Error('Another generation is already running');
    }

    const originalRetryOf = input.retryOf;
    const workId = createId();
    const outputTarget = imageOutputTarget(
      options.outputDirectory,
      workId,
    );
    const defaultWorkflowPath = resolve(
      options.workflowsDirectory,
      workflowFilename,
    );
    const requestedWorkflowPath =
      executionOptions.workflowPath ?? defaultWorkflowPath;
    const workflowPath = resolveWorkflowPath(
      options.workflowsDirectory,
      requestedWorkflowPath,
    );
    for (const referencePath of request.referenceImagePaths ?? []) {
      if (!(await mediaRegistry.isSelectedImage(referencePath))) {
        throw new Error(
          'Reference image path must be explicitly selected through files.selectImage',
        );
      }
    }
    let frozenRetryWorkflow: ImageWorkflowGraph | undefined;
    if (
      modelId !== DEFAULT_IMAGE_MODEL_ID &&
      executionOptions.workflowPath !== undefined
    ) {
      const registeredRead = readFile(defaultWorkflowPath, 'utf8');
      const requestedRead = workflowPath === defaultWorkflowPath
        ? registeredRead
        : readFile(workflowPath, 'utf8');
      const [requestedSource, registeredSource] = await Promise.all([
        requestedRead,
        registeredRead,
      ]);
      const requestedGraph = JSON.parse(requestedSource) as ImageWorkflowGraph;
      const registeredGraph = JSON.parse(registeredSource) as ImageWorkflowGraph;
      if (!isDeepStrictEqual(requestedGraph, registeredGraph)) {
        throw new Error(
          `Retry workflow must match the frozen workflow for image model ${modelId}`,
        );
      }
      frozenRetryWorkflow = registeredGraph;
    }
    requireReadyModel(modelId);
    if (jobCoordinator.activeCount > 0) {
      throw new Error('Another generation is already running');
    }

    const baseMetadata = imageWorkMetadata(plan, executionOptions, originalRetryOf);
    const withCurrentFavorite = (): WorkMetadata => {
      const favorite = store.getWork(workId)?.metadata?.favorite;
      return {
        ...baseMetadata,
        ...(favorite === undefined ? {} : { favorite }),
      };
    };
    const nowIso = (): string => new Date().toISOString();
    let currentExecution: WorkExecutionState = {
      stage: 'local-queued',
      updatedAt: nowIso(),
      lastProgressAt: nowIso(),
    };
    let latestProgress: WorkProgress | null = null;
    let lastWrittenProgress: WorkProgress | null = null;
    let pendingProgress: WorkProgress | null = null;
    let progressTimer: ReturnType<typeof setTimeout> | null = null;

    const sameProgress = (
      previous: WorkProgress | null,
      next: WorkProgress,
    ): boolean =>
      previous !== null &&
      previous.value === next.value &&
      previous.max === next.max;

    const writeState = (): void => {
      const progressChanged =
        latestProgress !== null &&
        !sameProgress(lastWrittenProgress, latestProgress);
      try {
        store.updateWork(workId, {
          metadata: {
            ...withCurrentFavorite(),
            execution: currentExecution,
            ...(latestProgress === null ? {} : { progress: latestProgress }),
          },
        });
        if (progressChanged) lastWrittenProgress = latestProgress;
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
        ...(queuePosition === undefined ? {} : { queuePosition }),
      };
      writeState();
    };

    const writeProgress = (progress: WorkProgress): void => {
      const now = nowIso();
      const stage: WorkStage =
        currentExecution.stage === 'executing' ||
        currentExecution.stage === 'sampling'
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
            ...withCurrentFavorite(),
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
      if (sameProgress(lastWrittenProgress, progress)) return;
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

    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'image',
      outputPath: null,
      status: 'pending',
      promptId: null,
      metadata: { ...baseMetadata, execution: currentExecution },
      error: null,
    });

    const execution = {
      cancelRequested: false,
      completed: false,
      cleanupSent: false,
    };
    let submittedPromptId: string | undefined;
    const throwIfCancelled = (): void => {
      if (execution.cancelRequested) throw new Error('Generation cancelled');
    };
    const cleanupSubmittedPrompt = async (): Promise<void> => {
      if (
        submittedPromptId === undefined ||
        execution.completed ||
        execution.cleanupSent
      ) {
        return;
      }
      execution.cleanupSent = true;
      await comfy.cancel(submittedPromptId);
    };
    const interruptIfRequested = async (): Promise<void> => {
      if (execution.cancelRequested) await cleanupSubmittedPrompt();
    };
    const handleExecutionUpdate = (update: ComfyExecutionUpdate): void => {
      setExecution(update.stage, update.queuePosition);
    };

    const run = async (): Promise<void> => {
      try {
        throwIfCancelled();
        await options.ensureReady?.();
        throwIfCancelled();
        const frozen = frozenRetryWorkflow ?? JSON.parse(
          await readFile(workflowPath, 'utf8'),
        ) as ImageWorkflowGraph;
        throwIfCancelled();
        if ((request.referenceImagePaths?.length ?? 0) > 0) {
          setExecution('uploading');
        }
        const uploadedNames: string[] = [];
        for (const [index, sourcePath] of (
          request.referenceImagePaths ?? []
        ).entries()) {
          const stagedPath = await stageReferenceImage(
            sourcePath,
            workId,
            index,
            options.uploadsDirectory,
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
            await cleanupStagedImage(
              stagedPath,
              remove,
              cleanupErrorReporter,
            );
          }
        }
        throwIfCancelled();
        const { graph, nodeIds } = modelId === DEFAULT_IMAGE_MODEL_ID
          ? uploadedNames.length === 0
            ? patchQwenImageWorkflow(frozen, request)
            : patchQwenReferenceImageWorkflow(frozen, request, uploadedNames)
          : modelId === 'krea2-turbo'
            ? patchKrea2Workflow(frozen, request)
            : patchAnimaWorkflow(frozen, request);
        graph[nodeIds.output].inputs.filename_prefix = `SMO-Image/${workId}`;
        graph[nodeIds.output].inputs.format = 'png';
        throwIfCancelled();
        const submitted = await comfy.submit(graph);
        submittedPromptId = submitted.prompt_id;
        setExecution('backend-queued');
        store.updateWork(workId, { promptId: submitted.prompt_id });
        await interruptIfRequested();
        throwIfCancelled();
        await comfy.waitForCompletion(
          submitted.prompt_id,
          flushProgress,
          handleExecutionUpdate,
        );
        execution.completed = true;
        setExecution('finalizing');
        throwIfCancelled();
        const files = await comfy.history(submitted.prompt_id);
        throwIfCancelled();
        const outputPath = selectImageOutput(
          files,
          nodeIds.output,
          outputTarget,
          options.outputDirectory,
        );
        throwIfCancelled();
        store.updateWork(workId, {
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
          failure = new Error('Generation cancelled');
        } else {
          try {
            await cleanupSubmittedPrompt();
          } catch {
            // Preserve the generation failure if precise backend cleanup fails.
          }
        }
        store.updateWork(workId, {
          outputPath: null,
          completedAt: null,
          error: errorMessage(failure),
        });
        throw failure;
      } finally {
        flushPendingProgress();
      }
    };

    try {
      executionOptions.onWorkCreated?.(workId);
      void jobCoordinator
        .enqueue({
          id: workId,
          run,
          cancel: async () => {
            execution.cancelRequested = true;
            await interruptIfRequested();
          },
        })
        .then(
          () => executionOptions.onSettled?.(),
          (error: unknown) => executionOptions.onSettled?.(error),
        )
        .catch(() => undefined);
      return { id: workId };
    } catch (error) {
      store.updateWork(workId, {
        status: 'failed',
        error: errorMessage(error),
      });
      throw error;
    }
  };
}
