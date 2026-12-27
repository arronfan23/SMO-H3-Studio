import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, dialog, protocol, shell } from 'electron';
import type { GenerationHandler, IpcServices } from './ipc';
import { createFfprobeDurationReader, type AudioDurationReader } from './audio-duration';
import { AvatarService } from './avatars';
import { ComfyClient } from './comfy';
import {
  ComfyProcessManager,
  DEFAULT_COMFY_ROOT,
  type ComfyProcessManagerOptions,
} from './comfy-process';
import { parseEnvironmentManifest } from './environment-manifest';
import {
  EnvironmentSetupService,
  REQUIRED_COMFY_NODES,
  inspectImageRuntime,
  type EnvironmentBackendInput,
  type EnvironmentBackendTransaction,
} from './environment-setup';
import { EnvironmentStore, resolveEnvironmentPaths } from './environment-store';
import { FileService, type FileDialog } from './files';
import { createGenerationHandler, createRetryHandler } from './generation';
import {
  createImageGenerationHandler,
  createImageGenerationStartFailureRecorder,
  type ImageGenerationHandler,
} from './image-generation';
import { ImageBatchCoordinator } from './image-batch';
import { createSpeechGenerationHandler } from './speech-generation';
import { SpeechProcessManager } from './speech-process';
import { SpeechRuntime } from './speech-runtime';
import {
  MediaComponentService,
  type ImageRuntimeInspectionContext,
} from './media-components';
import { ImageModelService } from './image-model-service';
import { refreshComfyModelChoices } from './image-model-refresh';
import { MediaAssetService } from './media-assets';
import type { AudioConverter } from './audio-converter';
import { RecordingService } from './recordings';
import { detectHardware, recommendHardware } from './hardware';
import { HardwareWorkflowStore } from "./hardware-workflows";
import { defaultWorkflowsDirectory } from './paths';
import { JobCoordinator, type JobEventErrorHandler } from './jobs';
import { LlmService } from './llm';
import { FileLlmConfigStore } from './llm-config';
import { FilePromptTemplateStore } from './prompt-templates';
import { FileSanmaoConfigStore } from './sanmao-config';
import { SanmaoConversationStore } from './sanmao-conversations';
import { SanmaoAttachmentService } from './sanmao-attachments';
import { SanmaoService } from './sanmao-service';
import { SkillsService } from './skills';
import { Store } from './store';
import { WorkService } from './works';
import type {
  EnvironmentConfig,
  EnvironmentPaths,
  EnvironmentState,
} from '../shared/environment';
import {
  MediaRegistry,
  registerMediaProtocol,
  type MediaProtocolRegistrar,
} from './media';

export const DEFAULT_DATA_DIRECTORY = 'G:\\SMO-H3-Data';
export const DEFAULT_OUTPUT_DIRECTORY =
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\ComfyUI\\output';
export const DEFAULT_COMFYUI_BASE_URL = 'http://127.0.0.1:8188';

export interface AppServices extends IpcServices {
  imageModels: ImageModelService;
  imageBatches: ImageBatchCoordinator;
  assets: MediaAssetService;
  store: Store;
  llmConfig: FileLlmConfigStore;
  promptTemplates: FilePromptTemplateStore;
  llm: LlmService;
  skills: SkillsService;
  comfy: ComfyClient;
  jobCoordinator: JobCoordinator;
  recordings: RecordingService;
  close(): Promise<void>;
}

export interface AppServicesOptions {
  dataDirectory?: string;
  outputDirectory?: string;
  comfyBaseUrl?: string;
  generationHandler?: GenerationHandler;
  videoGenerationHandler?: GenerationHandler;
  imageGenerationHandler?: ImageGenerationHandler;
  errorReporter?: JobEventErrorHandler;
  fileDialog?: FileDialog;
  mediaProtocol?: MediaProtocolRegistrar;
  recordingConverter?: AudioConverter;
  speechConverter?: AudioConverter;
  speechDurationReader?: AudioDurationReader;
  speechProcessFactory?: () => SpeechProcessManager;
}

export function resolveStringOption(
  option: string | undefined,
  env: string | undefined,
  defaultValue: string,
): string {
  const candidate = option ?? env;
  return candidate === undefined || candidate.trim().length === 0 ? defaultValue : candidate;
}

/**
 * On a machine that never ran the G: based setup, data lives under the
 * Electron userData directory instead of requiring a G: drive.
 */
function defaultDataDirectory(): string {
  if (existsSync(DEFAULT_DATA_DIRECTORY)) {
    return DEFAULT_DATA_DIRECTORY;
  }
  const electronApp = app as { getPath?: (name: string) => string };
  if (typeof electronApp.getPath === 'function') {
    return join(electronApp.getPath('userData'), 'data');
  }
  return DEFAULT_DATA_DIRECTORY;
}

function environmentManifestPath(): string {
  const resourcesPath = (
    process as NodeJS.Process & { resourcesPath?: string }
  ).resourcesPath;
  if (resourcesPath) {
    const packaged = join(
      resourcesPath,
      'resources',
      'environment',
      'selflift-spark.json',
    );
    if (existsSync(packaged)) {
      return packaged;
    }
  }
  return fileURLToPath(
    new URL('../../resources/environment/selflift-spark.json', import.meta.url),
  );
}

function speechProjectDirectory(): string {
  const resourcesPath = (
    process as NodeJS.Process & { resourcesPath?: string }
  ).resourcesPath;
  if (resourcesPath) {
    const packaged = join(resourcesPath, 'resources', 'speech');
    if (existsSync(join(packaged, 'index_tts_service.py'))) {
      return packaged;
    }
  }
  return fileURLToPath(new URL('../../resources/speech/', import.meta.url));
}

/**
 * Lets an abort signal cancel a pending wait; on abort the cleanup callback
 * runs (e.g. terminating the candidate process manager) and is awaited
 * before the wait rejects, so cleanup is finished when the error surfaces.
 */
function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => void | Promise<void>,
): Promise<T> {
  const abortError = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error(
          signal.reason === undefined
            ? 'Environment setup cancelled'
            : String(signal.reason),
        );
  if (signal.aborted) {
    return Promise.resolve()
      .then(onAbort)
      .then(() => {
        throw abortError();
      });
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      void Promise.resolve()
        .then(onAbort)
        .catch(() => undefined)
        .then(() => reject(abortError()));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', handleAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface EnvironmentStartBackendAdapterOptions {
  comfy: ComfyClient;
  baseUrl: string;
  logPath: string;
  activePaths: EnvironmentPaths;
  getActiveManager: () => ComfyProcessManager | undefined;
  setActiveManager: (manager: ComfyProcessManager) => void;
  onObjectInfo?: (objectInfo: Record<string, unknown>) => void;
  startupEvidenceTimeoutMs?: number;
  killProcessTree?: (pid: number) => Promise<void>;
  createManager?: (
    options: ComfyProcessManagerOptions,
    client: Pick<ComfyClient, 'health'>,
  ) => ComfyProcessManager;
}

function sameRuntimeRoot(a: string, b: string): boolean {
  return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

const STARTUP_EVIDENCE_TIMEOUT_MS = 10_000;
const STARTUP_EVIDENCE_POLL_MS = 50;

function backendPort(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.port.length > 0) {
      return url.port;
    }
    return url.protocol === 'https:' ? '443' : '80';
  } catch {
    return '';
  }
}

/**
 * A freshly started ComfyUI logs its bind line; the port must match the
 * configured backend so a different process cannot satisfy the check.
 * The GUI address is parsed as a URL so IPv6 hosts ([::1]) compare safely.
 */
export function hasStartupEvidence(logContent: string, port: string): boolean {
  if (
    !logContent.includes('Starting server') ||
    !logContent.includes('To see the GUI go to:')
  ) {
    return false;
  }
  const guiLine = logContent
    .split(/\r?\n/)
    .find((line) => line.includes('To see the GUI go to:'));
  if (guiLine === undefined || port.length === 0) {
    return false;
  }
  const rawUrl = guiLine
    .slice(guiLine.indexOf('To see the GUI go to:') + 'To see the GUI go to:'.length)
    .trim();
  try {
    return new URL(rawUrl).port === port;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls the candidate's independent log for proof that THIS ComfyUI bound
 * the expected port. Never surfaces log content in errors.
 */
async function waitForStartupEvidence(input: {
  logPath: string;
  port: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    input.signal.throwIfAborted();
    let content = '';
    try {
      content = await readFile(input.logPath, 'utf8');
    } catch {
      // The launcher creates the log only once ComfyUI starts writing.
    }
    if (hasStartupEvidence(content, input.port)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        'Could not confirm the new ComfyUI runtime started: its log shows ' +
          'no startup evidence for the expected port; refusing to mark the ' +
          'environment ready',
      );
    }
    await delay(Math.min(STARTUP_EVIDENCE_POLL_MS, deadline - Date.now()));
  }
}

/**
 * Builds the environment setup's backend starter. A candidate manager must
 * prove itself (health + required nodes) before it replaces the active one;
 * on any failure or abort it is closed without touching the existing
 * backend. A healthy backend only vouches for the runtime it was started
 * from: when it serves a different runtime root than the candidate, the
 * install must refuse to proceed instead of impersonating the new runtime.
 * Because the old backend can race the pre-check and answer the candidate's
 * first health probe, a new runtime must additionally prove itself through
 * its own startup log before it is accepted.
 */
export function createEnvironmentStartBackend(
  adapter: EnvironmentStartBackendAdapterOptions,
): (input: EnvironmentBackendInput) => Promise<EnvironmentBackendTransaction> {
  const createManager =
    adapter.createManager ??
    ((
      options: ComfyProcessManagerOptions,
      client: Pick<ComfyClient, 'health'>,
    ) => new ComfyProcessManager(options, client));
  return async (input: EnvironmentBackendInput) => {
    const requiresNewRuntime = !sameRuntimeRoot(
      input.runtimeRoot,
      adapter.activePaths.runtimeRoot,
    );
    let backendHealthy = false;
    try {
      await adapter.comfy.health();
      backendHealthy = true;
    } catch {
      backendHealthy = false;
    }
    if (backendHealthy && requiresNewRuntime) {
      throw new Error(
        'Another ComfyUI backend is already running from ' +
          `${adapter.activePaths.runtimeRoot}; close it before starting the ` +
          `environment at ${input.runtimeRoot}`,
      );
    }

    // Every candidate gets its own log AND its own launch directory (inner
    // launcher, hidden launcher, paths file, pid file) under one UUID —
    // whether or not the runtime is new: any candidate may start a process,
    // and neither the old backend nor a concurrently launching active
    // manager may share a file with this attempt's startup chain.
    const candidateId = randomUUID();
    const candidateLogPath = join(
      dirname(adapter.logPath),
      `environment-${candidateId}.log`,
    );
    const candidateLaunchDirectory = join(
      dirname(adapter.logPath),
      `environment-${candidateId}`,
    );
    const candidate = createManager(
      {
        baseUrl: adapter.baseUrl,
        rootDirectory: input.runtimeRoot,
        pythonPath: input.pythonPath,
        launchScript: input.launchScript,
        outputDirectory: input.outputDirectory,
        lowvram: input.profile !== 'high-memory-candidate',
        logPath: candidateLogPath,
        launchDirectory: candidateLaunchDirectory,
        ownedProcess: true,
        ...(adapter.killProcessTree === undefined
          ? {}
          : { killProcessTree: adapter.killProcessTree }),
      },
      adapter.comfy,
    );
    const closeCandidate = () => {
      return candidate.terminate().catch(() => undefined);
    };
    let systemStats: unknown;
    let objectInfo: Record<string, unknown>;
    try {
      systemStats = await raceWithAbort(
        candidate.ensureReady(),
        input.signal,
        closeCandidate,
      );
      if (requiresNewRuntime) {
        // Health alone is not proof for a new runtime: the old backend may
        // have answered the probe. Only this candidate's own startup log
        // closes that window.
        await waitForStartupEvidence({
          logPath: candidateLogPath,
          port: backendPort(adapter.baseUrl),
          signal: input.signal,
          timeoutMs:
            adapter.startupEvidenceTimeoutMs ?? STARTUP_EVIDENCE_TIMEOUT_MS,
        });
      }
      objectInfo = await raceWithAbort(
        adapter.comfy.objectInfo(),
        input.signal,
        closeCandidate,
      );
      const missingNodes = REQUIRED_COMFY_NODES.filter(
        (node) => !Object.hasOwn(objectInfo, node),
      );
      if (missingNodes.length > 0) {
        throw new Error(
          `Backend is missing required nodes: ${missingNodes.join(', ')}`,
        );
      }
      input.signal.throwIfAborted();
    } catch (error) {
      await candidate.terminate().catch(() => undefined);
      throw error;
    }

    // The verified candidate does not replace the active backend here: the
    // caller commits the ready configuration first and only then activates.
    let settled = false;
    const activate = async (): Promise<void> => {
      if (settled) {
        throw new Error('Environment backend transaction is already settled');
      }
      settled = true;
      const previous = adapter.getActiveManager();
      const previousPaths: EnvironmentPaths = { ...adapter.activePaths };
      try {
        adapter.setActiveManager(candidate);
        adapter.activePaths.runtimeRoot = input.runtimeRoot;
        adapter.activePaths.modelDirectory = input.modelDirectory;
        adapter.activePaths.outputDirectory = input.outputDirectory;
        await previous?.close();
        adapter.onObjectInfo?.(objectInfo);
      } catch (error) {
        if (previous !== undefined) {
          adapter.setActiveManager(previous);
        }
        adapter.activePaths.runtimeRoot = previousPaths.runtimeRoot;
        adapter.activePaths.modelDirectory = previousPaths.modelDirectory;
        adapter.activePaths.outputDirectory = previousPaths.outputDirectory;
        await candidate.terminate().catch(() => undefined);
        throw error;
      }
    };
    const rollback = async (): Promise<void> => {
      if (settled) {
        return;
      }
      settled = true;
      await candidate.terminate();
    };
    return { systemStats, objectInfo, activate, rollback };
  };
}

function jobErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return error === undefined ? 'Unknown job error' : String(error);
}

const defaultErrorReporter: JobEventErrorHandler = (error, event) => {
  console.error(
    `[SMO.H3 Studio] Work status update failed for job ${event.id} (${event.status})`,
    error,
  );
};

function createTestFileDialog(): FileDialog | undefined {
  const raw = process.env.SMO_TEST_FILE_DIALOG;
  if (app.isPackaged || !raw) {
    return undefined;
  }
  let paths: string[];
  try {
    paths = JSON.parse(raw) as string[];
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return {
    showOpenDialog: async () => {
      const path = paths.shift();
      return path === undefined
        ? { canceled: true, filePaths: [] }
        : { canceled: false, filePaths: [path] };
    },
  };
}

export async function createAppServices(
  options: AppServicesOptions = {},
): Promise<AppServices> {
  const legacyEnvironmentExists = existsSync(DEFAULT_DATA_DIRECTORY);
  const dataDirectory = resolveStringOption(
    options.dataDirectory,
    process.env.SMO_DATA_DIRECTORY,
    defaultDataDirectory(),
  );
  const comfyBaseUrl = resolveStringOption(
    options.comfyBaseUrl,
    process.env.SMO_COMFYUI_BASE_URL,
    DEFAULT_COMFYUI_BASE_URL,
  );

  // The recorded environment configuration wins over option/env/default
  // paths; a corrupt store only surfaces as the setup error state.
  const environmentStore = new EnvironmentStore(
    join(dataDirectory, 'environment.json'),
  );
  let environmentConfig: EnvironmentConfig | null = null;
  try {
    environmentConfig = await environmentStore.load();
  } catch {
    environmentConfig = null;
  }
  const environmentPaths = resolveEnvironmentPaths(environmentConfig, {
    runtimeRoot: resolveStringOption(
      undefined,
      process.env.SMO_COMFYUI_ROOT,
      legacyEnvironmentExists ? DEFAULT_COMFY_ROOT : join(dataDirectory, 'runtime'),
    ),
    modelDirectory: join(dataDirectory, 'models'),
    outputDirectory: resolveStringOption(
      options.outputDirectory,
      process.env.SMO_OUTPUT_DIRECTORY,
      legacyEnvironmentExists
        ? DEFAULT_OUTPUT_DIRECTORY
        : join(dataDirectory, 'output'),
    ),
  });
  // Resolved once here so every consumer (setup, media, files, works,
  // generation) shares the same fixed output directory.
  const outputDirectory = environmentPaths.outputDirectory;
  const recordingsDirectory = join(dataDirectory, 'recordings');

  const environmentManifest = parseEnvironmentManifest(
    JSON.parse(await readFile(environmentManifestPath(), 'utf8')),
  );

  await mkdir(dataDirectory, { recursive: true });
  const profilesDirectory = join(dataDirectory, "workflow-profiles");
  const hardwareWorkflows = new HardwareWorkflowStore({ profilesDirectory });

  let store: Store | undefined;
  let comfy: ComfyClient | undefined;
  let activeComfyProcess: ComfyProcessManager | undefined;
  let jobCoordinator: JobCoordinator | undefined;
  let environmentSetup: EnvironmentSetupService | undefined;
  let recordings: RecordingService | undefined;
  let mediaComponents: MediaComponentService | undefined;
  let imageModels: ImageModelService | undefined;
  let imageBatches: ImageBatchCoordinator | undefined;
  let speechRuntime: SpeechRuntime | undefined;
  let speechProcess: SpeechProcessManager | undefined;
  let sanmao: SanmaoService | undefined;
  const activeEnvironmentPaths: EnvironmentPaths = { ...environmentPaths };
  let activatedImageRuntime: {
    runtimeRoot: string;
    modelDirectory: string;
    objectInfo: Record<string, unknown>;
  } | undefined;
  let imageRuntimeGeneration = 0;
  let latestImageRuntimeRequestId = 0;
  const cacheActivatedImageRuntimeObjectInfo = (
    objectInfo: Record<string, unknown>,
  ): void => {
    imageRuntimeGeneration += 1;
    activatedImageRuntime = {
      runtimeRoot: activeEnvironmentPaths.runtimeRoot,
      modelDirectory: activeEnvironmentPaths.modelDirectory,
      objectInfo,
    };
  };
  const resolveImageRuntimeObjectInfo = async (
    operation: ImageRuntimeInspectionContext['operation'],
  ): Promise<Record<string, unknown>> => {
    if (operation === 'restore') {
      const cached = activatedImageRuntime;
      if (
        !cached ||
        !sameRuntimeRoot(cached.runtimeRoot, activeEnvironmentPaths.runtimeRoot) ||
        !sameRuntimeRoot(cached.modelDirectory, activeEnvironmentPaths.modelDirectory)
      ) {
        throw new Error(
          'Image runtime health cache is unavailable for the current environment; ' +
            'validate the environment before restoring image models',
        );
      }
      return cached.objectInfo;
    }

    const runtimeRoot = activeEnvironmentPaths.runtimeRoot;
    const modelDirectory = activeEnvironmentPaths.modelDirectory;
    const generation = imageRuntimeGeneration;
    const requestId = ++latestImageRuntimeRequestId;
    const objectInfo = operation === 'refresh'
      ? await refreshComfyModelChoices(modelDirectory, () => comfy!.objectInfo())
      : await comfy!.objectInfo();
    if (
      generation === imageRuntimeGeneration &&
      requestId === latestImageRuntimeRequestId &&
      sameRuntimeRoot(runtimeRoot, activeEnvironmentPaths.runtimeRoot) &&
      sameRuntimeRoot(modelDirectory, activeEnvironmentPaths.modelDirectory)
    ) {
      activatedImageRuntime = { runtimeRoot, modelDirectory, objectInfo };
    }
    return objectInfo;
  };

  try {
    await hardwareWorkflows.load();

    const mediaRegistry = new MediaRegistry({
      avatarsDirectory: join(dataDirectory, 'avatars'),
      outputDirectory,
      recordingsDirectory,
      assetsImagesDirectory: join(dataDirectory, 'assets', 'images'),
      assetsAudioDirectory: join(dataDirectory, 'assets', 'audio'),
    });
    registerMediaProtocol(mediaRegistry, options.mediaProtocol ?? protocol);

    store = new Store(join(dataDirectory, 'studio.sqlite'));
    const avatars = new AvatarService({
      avatarsDirectory: join(dataDirectory, 'avatars'),
      assetsImagesDirectory: join(dataDirectory, 'assets', 'images'),
      store,
      mediaRegistry,
    });
    const assets = new MediaAssetService({
      dataDirectory,
      store,
      mediaRegistry,
    });
    await assets.recoverPendingDeletions();
    const fileDialog = options.fileDialog ?? createTestFileDialog() ?? dialog;
    const files = new FileService({
      mediaRegistry,
      dialog: fileDialog,
      outputDirectory,
      dataDirectory,
    });
    const llmConfig = new FileLlmConfigStore(join(dataDirectory, 'llm-config.json'));
    const promptTemplates = new FilePromptTemplateStore(
      join(dataDirectory, 'prompt-templates.json'),
    );
    const llm = new LlmService();
    const sanmaoConfig = new FileSanmaoConfigStore(
      join(dataDirectory, 'sanmao-config.json'),
    );
    sanmao = new SanmaoService({
      store: sanmaoConfig,
      conversations: new SanmaoConversationStore(join(dataDirectory, 'studio.sqlite')),
      attachments: new SanmaoAttachmentService({ dialog: fileDialog }),
      workingDirectory: dataDirectory,
      configurationDirectory: join(dataDirectory, 'sanmao-sdk'),
      requestPermission: async ({ toolName, input, title }) => {
        const result = await dialog.showMessageBox({
          type: 'question',
          title: '三脚猫权限请求',
          message: title ?? `三脚猫请求使用 ${toolName}`,
          detail: JSON.stringify(input, null, 2).slice(0, 6000),
          buttons: ['允许一次', '拒绝'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        return result.response === 0;
      },
    });
    comfy = new ComfyClient(comfyBaseUrl);
    activeComfyProcess = new ComfyProcessManager(
      {
        baseUrl: comfyBaseUrl,
        rootDirectory: environmentPaths.runtimeRoot,
        outputDirectory,
        lowvram: environmentConfig?.profile !== 'high-memory-candidate',
        logPath: join(dataDirectory, 'logs', 'comfyui-backend.log'),
      },
      comfy,
    );
    const startEnvironmentBackend = createEnvironmentStartBackend({
      comfy,
      baseUrl: comfyBaseUrl,
      logPath: join(dataDirectory, 'logs', 'comfyui-backend.log'),
      activePaths: activeEnvironmentPaths,
      getActiveManager: () => activeComfyProcess,
      setActiveManager: (manager) => {
        activeComfyProcess = manager;
      },
      onObjectInfo: cacheActivatedImageRuntimeObjectInfo,
    });
    const setup = new EnvironmentSetupService({
      store: environmentStore,
      manifest: environmentManifest,
      defaultInstallRoot: dataDirectory,
      outputDirectory,
      detectHardware: (installRoot) => detectHardware(undefined, installRoot),
      startBackend: startEnvironmentBackend,
    });
    environmentSetup = setup;
    // The ffprobe binary follows the active runtime; explicit env overrides
    // keep their original precedence.
    const durationReader: AudioDurationReader = (filePath) => {
      if (process.env.SMO_FFPROBE_PATH || process.env.SMO_FFMPEG_PATH) {
        return createFfprobeDurationReader()(filePath);
      }
      return createFfprobeDurationReader({
        ffprobePath: join(
          activeEnvironmentPaths.runtimeRoot,
          'tools',
          'ffmpeg',
          'ffprobe.exe',
        ),
      })(filePath);
    };
    const ffmpegPath = (): string => {
      if (process.env.SMO_FFMPEG_PATH) {
        return process.env.SMO_FFMPEG_PATH;
      }
      if (process.env.SMO_FFPROBE_PATH) {
        const ffmpegPath = process.env.SMO_FFPROBE_PATH.replace(
          /ffprobe\.exe$/i,
          'ffmpeg.exe',
        );
        if (ffmpegPath !== process.env.SMO_FFPROBE_PATH) {
          return ffmpegPath;
        }
      }
      return join(
        activeEnvironmentPaths.runtimeRoot,
        'tools',
        'ffmpeg',
        'ffmpeg.exe',
      );
    };
    recordings = new RecordingService({
      recordingsDirectory,
      mediaRegistry,
      ffmpegPath,
      ...(options.recordingConverter === undefined
        ? {}
        : { converter: options.recordingConverter }),
    });
    jobCoordinator = new JobCoordinator({
      onEvent: (event) => {
        store!.updateWork(event.id, {
          status: event.status,
          ...(event.status === 'failed'
            ? { error: jobErrorMessage(event.error) }
            : {}),
        });
      },
      onEventError: options.errorReporter ?? defaultErrorReporter,
    });
    jobCoordinator.recover(store.listWorks());
    const startVideoGeneration =
      options.videoGenerationHandler ??
      createGenerationHandler({
        store,
        comfy,
        jobCoordinator,
        workflowsDirectory: defaultWorkflowsDirectory(),
        workflowResolver: hardwareWorkflows.getActiveWorkflow,
        outputDirectory,
        mediaRegistry,
        uploadsDirectory: join(dataDirectory, 'uploads'),
        ensureReady: () => activeComfyProcess!.ensureReady(),
        acceleration: environmentConfig ?? undefined,
        durationReader,
        ffmpegPath,
        modelDirectory: () => activeEnvironmentPaths.modelDirectory,
      });

    const speechModelDirectory = join(
      dataDirectory,
      'components',
      'speech',
      'models',
    );
    const speechRuntimeDirectory = join(
      dataDirectory,
      'components',
      'speech',
      'runtime',
    );
    const speechProject = speechProjectDirectory();
    mediaComponents = new MediaComponentService({
      dataDirectory,
      modelDirectory: () => activeEnvironmentPaths.modelDirectory,
      inspectImageRuntime: async ({ operation }) =>
        inspectImageRuntime(await resolveImageRuntimeObjectInfo(operation)),
    });
    imageModels = new ImageModelService({
      dataDirectory,
      mediaComponents,
      modelDirectory: () => activeEnvironmentPaths.modelDirectory,
      inspectImageRuntime: async (definition, { operation }) => {
        const objectInfo = await resolveImageRuntimeObjectInfo(operation);
        const missingNodes = definition.requiredNodes.filter(
          (node) => !Object.hasOwn(objectInfo, node),
        );
        return {
          missingNodes,
          error: missingNodes.length > 0
            ? `运行时需要支持 ${definition.displayName}`
            : null,
        };
      },
    });
    const legacyQwenState = (
      state: ReturnType<ImageModelService['getState']>,
    ): ReturnType<MediaComponentService['getState']> => {
      const { modelId: _modelId, ...legacyState } = state;
      return legacyState;
    };
    const assertGenerationInactive = (): void => {
      if (jobCoordinator!.activeCount > 0 || imageBatches?.isActive) {
        throw new Error('Another generation is already running');
      }
    };
    // Keep the service instance and its adapter flights visible to legacy callers.
    const installImageModel = imageModels.install.bind(imageModels);
    imageModels.install = async (modelId) => {
      assertGenerationInactive();
      return installImageModel(modelId);
    };
    // Legacy Qwen calls must share ImageModelService's flight registry.
    // The wrapper retains the raw media service, so this cannot recurse.
    const components: IpcServices['components'] = {
      getState: (id) =>
        id === 'image'
          ? legacyQwenState(imageModels!.getState('qwen-image-2.1'))
          : mediaComponents!.getState(id),
      restore: (id) =>
        id === 'image'
          ? imageModels!.restore('qwen-image-2.1').then(legacyQwenState)
          : mediaComponents!.restore(id),
      install: async (id) => {
        assertGenerationInactive();
        return id === 'image'
          ? imageModels!.install('qwen-image-2.1').then(legacyQwenState)
          : mediaComponents!.install(id);
      },
      cancel: (id) => {
        if (id === 'image') imageModels!.cancel('qwen-image-2.1');
        else mediaComponents!.cancel(id);
      },
    };
    void mediaComponents.restore('speech').catch(() => undefined);
    const restoreImageComponents = (environmentChanged: boolean): void => {
      if (environmentChanged) imageModels!.cancelAll();
      for (const { id } of imageModels!.list()) {
        if (!environmentChanged && imageModels!.getState(id).status === 'ready') {
          continue;
        }
        void imageModels!.restore(id).catch(() => undefined);
      }
    };
    const afterEnvironmentReady = async (
      operation: () => Promise<EnvironmentState>,
    ): Promise<EnvironmentState> => {
      const previousRuntimeRoot = activeEnvironmentPaths.runtimeRoot;
      const previousModelDirectory = activeEnvironmentPaths.modelDirectory;
      const state = await operation();
      if (state.config?.status === 'ready' && state.healthy) {
        const environmentChanged =
          !sameRuntimeRoot(previousRuntimeRoot, activeEnvironmentPaths.runtimeRoot) ||
          !sameRuntimeRoot(previousModelDirectory, activeEnvironmentPaths.modelDirectory);
        restoreImageComponents(environmentChanged);
      }
      return state;
    };
    const rejectEnvironmentRecovery = (): Promise<EnvironmentState> => {
      return Promise.reject(
        new Error('Environment start and retry are disabled during real image acceptance'),
      );
    };
    const imageGenerationOptions = {
      store,
      comfy,
      mediaComponents,
      imageModels,
      mediaRegistry,
      jobCoordinator,
      workflowsDirectory: defaultWorkflowsDirectory(),
      outputDirectory,
      uploadsDirectory: join(dataDirectory, 'uploads'),
      ensureReady: () => activeComfyProcess!.ensureReady(),
    };
    const startImageGeneration = options.imageGenerationHandler ??
      createImageGenerationHandler(imageGenerationOptions);
    imageBatches = new ImageBatchCoordinator({
      startImage: startImageGeneration,
      jobCoordinator,
      recordStartFailure: createImageGenerationStartFailureRecorder(
        imageGenerationOptions,
      ),
    });
    speechRuntime = new SpeechRuntime({
      modelDirectory: speechModelDirectory,
      runtimeDirectory: speechRuntimeDirectory,
      projectDirectory: speechProject,
    });
    const createSpeechProcess = (): SpeechProcessManager =>
      options.speechProcessFactory?.() ??
      new SpeechProcessManager({
        pythonPath: join(
          speechRuntimeDirectory,
          'venv',
          'Scripts',
          'python.exe',
        ),
        serviceScript: join(speechProject, 'index_tts_service.py'),
        modelDirectory: speechModelDirectory,
      });
    speechProcess = createSpeechProcess();
    const getSpeechProcess = (): SpeechProcessManager => {
      speechProcess ??= createSpeechProcess();
      return speechProcess;
    };
    const closeSpeechProcess = async (
      current = speechProcess,
    ): Promise<void> => {
      if (current === undefined) return;
      await current.close();
      if (speechProcess === current) speechProcess = undefined;
    };
    const callSpeechProcess = async <T>(
      operation: (process: SpeechProcessManager) => Promise<T>,
    ): Promise<T> => {
      const current = getSpeechProcess();
      try {
        return await operation(current);
      } catch (error) {
        await closeSpeechProcess(current).catch(() => undefined);
        throw error;
      }
    };
    const requireSpeechComponent = (): void => {
      if (mediaComponents!.getState('speech').status !== 'ready') {
        throw new Error('Speech component must be installed and ready');
      }
    };
    const prepareSpeechRuntime = async (signal?: AbortSignal): Promise<void> => {
      requireSpeechComponent();
      await speechRuntime!.prepare(signal);
    };
    const startSpeechGeneration = createSpeechGenerationHandler({
      store,
      speech: {
        generate: (request) =>
          callSpeechProcess((process) => process.generate(request)),
        close: closeSpeechProcess,
      },
      mediaComponents,
      mediaRegistry,
      jobCoordinator,
      outputDirectory,
      temporaryDirectory: join(dataDirectory, 'speech-tmp'),
      ffmpegPath,
      ensureReady: prepareSpeechRuntime,
      ...(options.speechConverter === undefined
        ? {}
        : { converter: options.speechConverter }),
      durationReader: options.speechDurationReader ?? durationReader,
    });
    const startGeneration: GenerationHandler =
      options.generationHandler ??
      (async (request, executionOptions) => {
        assertGenerationInactive();
        if (request.mode === 'speech') return startSpeechGeneration(request);
        if (request.mode === 'image') {
          const useBatch = request.retryOf === undefined && (
            request.batchCount !== undefined || request.seedMode !== undefined
          );
          if (useBatch) {
            const started = await imageBatches!.start(request, executionOptions);
            return { id: started.id };
          }
          return startImageGeneration(request, executionOptions);
        }
        return startVideoGeneration(request, executionOptions);
      });

    const retryWork = createRetryHandler({
      store,
      mediaRegistry,
      startGeneration,
    });
    const workService = new WorkService({
      outputDirectory,
      store,
      openFolder: (path) => files.openFolder(path),
      showSaveDialog: (options) => dialog.showSaveDialog(options),
    });
    const openComfy = async (): Promise<void> => {
      await shell.openExternal(comfyBaseUrl);
    };

    let closed = false;
    let closePromise: Promise<void> | null = null;
    const cleanupSteps = new Map<string, Promise<void>>();
    const runCleanupStep = (
      id: string,
      cleanup: () => void | Promise<void>,
    ): Promise<void> => {
      const existing = cleanupSteps.get(id);
      if (existing) return existing;
      const pending = (async () => cleanup())();
      cleanupSteps.set(id, pending);
      void pending.catch(() => {
        if (cleanupSteps.get(id) === pending) cleanupSteps.delete(id);
      });
      return pending;
    };
    return {
      startGeneration,
      retryWork,
      cancelGeneration: (id) => imageBatches!.cancel(id),
      imageBatches,
      deleteWork: (id) => workService.deleteWork(id),
      downloadWork: (id) => workService.downloadWork(id),
      setFavorite: (id, favorite) => workService.setFavorite(id, favorite),
      revealWork: (id) => workService.revealWork(id),
      jobCoordinator,
      llm,
      skills: new SkillsService(llm),
      llmConfig,
      promptTemplates,
      sanmao,
      sanmaoConfig,
      assets,
      avatars,
      files,
      recordings,
      speech: {
        getCapabilities: async (speechMode) => {
          await prepareSpeechRuntime();
          return callSpeechProcess((process) => process.capabilities(speechMode));
        },
      },
      components,
      imageModels,
      store,
      comfy,
      openComfy,
      startComfy: async () => {
        const stats = await activeComfyProcess!.ensureReady();
        restoreImageComponents(false);
        return stats;
      },
      environment: {
        getState: () => Promise.resolve(setup.getState()),
        selectExistingRoot: async () => {
          const result = await fileDialog.showOpenDialog({
            title: '选择已有 ComfyUI 运行目录',
            properties: ['openDirectory'],
          });
          return result.canceled ? null : result.filePaths[0] ?? null;
        },
        importExisting: (input) => afterEnvironmentReady(() => setup.importExisting(input)),
        detect: (installRoot?: string) => setup.detect(installRoot),
        start: (input) => {
          if (process.env.SMO_REAL_IMAGE_MODELS === '1') {
            return rejectEnvironmentRecovery();
          }
          return afterEnvironmentReady(() => setup.start(input));
        },
        retry: (input) => {
          if (process.env.SMO_REAL_IMAGE_MODELS === '1') {
            return rejectEnvironmentRecovery();
          }
          return afterEnvironmentReady(() => setup.retry(input));
        },
        cancel: () => setup.cancel(),
        validate: () => afterEnvironmentReady(() => setup.validate()),
      },
      hardware: {
        detect: () => detectHardware(undefined, outputDirectory),
        recommend: async (input) => recommendHardware(input),
        apply: (request) =>
          hardwareWorkflows.apply(request),
        reset: (mode) =>
          hardwareWorkflows.reset(mode),
      },
      close: () => {
        if (closed) {
          return closePromise ?? Promise.resolve();
        }
        if (closePromise !== null) return closePromise;
        const pending = (async () => {
          const errors: unknown[] = [];
          const attempt = async (
            id: string,
            cleanup: () => void | Promise<void>,
          ): Promise<void> => {
            try {
              await runCleanupStep(id, cleanup);
            } catch (error) {
              if (!errors.includes(error)) errors.push(error);
            }
          };
          await attempt('recordings', () => recordings!.close());
          await attempt('environment-setup', async () => {
            await setup.cancel();
          });
          const jobsCleanup = runCleanupStep('jobs', () => imageBatches!.close());
          await attempt('jobs', () => jobsCleanup);
          await attempt('media-assets', () => assets.close());
          await attempt('speech-runtime', () => speechRuntime!.close());
          await attempt('speech-process', () => closeSpeechProcess());
          await attempt('sanmao', () => sanmao!.close());
          await attempt('speech-components', () => mediaComponents!.cancel('speech'));
          await attempt('image-components', () => imageModels!.cancelAll());
          await attempt('comfy-process', () => activeComfyProcess!.close());
          await attempt('comfy-client', () => comfy!.close());
          await attempt('store', async () => {
            await jobsCleanup;
            store!.close();
          });
          if (errors.length > 0) {
            throw new AggregateError(
              errors,
              `Application services cleanup failed: ${errors.map(jobErrorMessage).join('; ')}`,
            );
          }
        })();
        closePromise = pending;
        pending.then(
          () => {
            closed = true;
          },
          () => {
            closed = false;
            closePromise = null;
          },
        );
        return pending;
      },
    };
  } catch (error) {
    await recordings?.close();
    await environmentSetup?.cancel().catch(() => undefined);
    if (imageBatches) await imageBatches.close();
    else await jobCoordinator?.close();
    await speechRuntime?.close().catch(() => undefined);
    await speechProcess?.close().catch(() => undefined);
    sanmao?.close();
    mediaComponents?.cancel('speech');
    if (imageModels) imageModels.cancelAll();
    else mediaComponents?.cancel('image');
    await activeComfyProcess?.close();
    await Promise.allSettled([
      comfy?.close() ?? Promise.resolve(),
      (async () => store?.close())(),
    ]);
    throw error;
  }
}
