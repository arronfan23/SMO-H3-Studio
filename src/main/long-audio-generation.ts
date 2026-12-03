import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type {
  ComfyClient,
  ComfyExecutionUpdate,
  ComfyOutputFile,
  ComfyProgress,
} from './comfy';
import {
  createFfprobeDurationReader,
  DEFAULT_FFPROBE_PATH,
  type AudioDurationReader,
} from './audio-duration';
import {
  H3_DECODER_TAIL_PADDING_FRAMES,
  audioFrameExpression,
  audioSegmentFrameCount,
  type LongAudioPlan,
} from './long-audio-plan';
import {
  concatLockedBackgroundChunks,
  createLockedBackgroundWorkflow,
  LOCKED_BACKGROUND_CHUNK_FRAMES,
  LOCKED_BACKGROUND_OUTPUT_NODE,
  type ConcatLockedBackgroundChunksInput,
} from './locked-background';
import type { SparkAcceleration } from './spark-acceleration';
import { applySparkAcceleration } from './spark-acceleration';
import {
  assembleLongAudioVideo,
  type AssembleLongAudioVideoInput,
  type AssembleLongAudioVideoOptions,
  type VideoAssemblyExecutor,
} from './video-assembly';
import { patchWorkflow } from '../shared/workflow';
import { WORKFLOW_NODES, WORKFLOW_PATHS } from '../shared/workflow-nodes';
import type {
  LongAudioSegmentMetadata,
  LongAudioWorkMetadata,
  VideoGenerationRequest,
  Work,
  WorkExecutionState,
  WorkProgress,
} from '../shared/types';

type WorkflowGraph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

type AudioRequest = VideoGenerationRequest & { mode: 'audio' };

const VIDEO_DURATION_TOLERANCE_SECONDS = 1 / 24;
const VIDEO_VALIDATION_TIMEOUT_MS = 30 * 60_000;
const LOCKED_BACKGROUND_HISTORY_TIMEOUT_MS = 12 * 60_000;
const execFileAsync = promisify(execFile);

const defaultVideoValidationExecute: VideoAssemblyExecutor = async (
  filePath,
  args,
  options,
) =>
  execFileAsync(filePath, args, options) as Promise<{
    stdout: string;
    stderr: string;
  }>;

export interface AudioWorkflowSegment {
  index: number;
  start: number;
  duration: number;
  includeFinalTail: boolean;
}

export interface CreateAudioWorkflowInput {
  frozen: WorkflowGraph;
  request: AudioRequest;
  workId: string;
  image: string;
  audio: string;
  transitionStep: number;
  acceleration: SparkAcceleration;
  segment?: AudioWorkflowSegment;
}

/** Shared by short audio and each long-audio segment. */
export function createAudioWorkflow(
  input: CreateAudioWorkflowInput,
): WorkflowGraph {
  const { request, segment } = input;
  const changes: Record<string, unknown> = {
    [WORKFLOW_PATHS.audio.image]: input.image,
    [WORKFLOW_PATHS.audio.audio]: input.audio,
    [WORKFLOW_PATHS.audio.prompt]: request.prompt,
    [WORKFLOW_PATHS.audio.trimStart]: segment?.start ?? request.trimStart ?? 0,
    [WORKFLOW_PATHS.audio.trimDuration]: segment?.duration ?? request.duration,
    [WORKFLOW_PATHS.audio.seed]: request.seed,
    [WORKFLOW_PATHS.audio.steps]: request.steps,
    [WORKFLOW_PATHS.audio.output]: segment === undefined
      ? `SMO-H3/${input.workId}`
      : `SMO-H3/${input.workId}/segments/segment-${segment.index}`,
    [WORKFLOW_PATHS.audio.transitionStep]: input.transitionStep,
  };
  const patched = patchWorkflow(input.frozen, changes);
  if (segment !== undefined) {
    patched['71'].inputs.expression = audioFrameExpression(
      segment.includeFinalTail,
    );
  }
  if (request.steps === 1) {
    // A one-step BasicScheduler is [sigma, 0]. Force one intermediate
    // sigma so SelfLift can run one low- and one high-resolution NFE.
    const refinerId = 'smo_low_step_sigma_refiner';
    patched[refinerId] = {
      class_type: 'H3SigmaRefiner',
      inputs: {
        extra_steps: 1,
        start_at_sigma: 20,
        end_at_sigma: 0,
        spacing: 'cosine',
        sigmas: [WORKFLOW_NODES.audio.steps, 0],
      },
    };
    patched[WORKFLOW_NODES.audio.seed].inputs.sigmas = [refinerId, 0];
  }
  return applySparkAcceleration(patched, input.acceleration);
}

export interface LongAudioPlanHashInput {
  request: AudioRequest;
  workflowVersion: string;
  photoPath: string;
  modelDirectory: string;
}

export function createLongAudioPlanHash(
  input: LongAudioPlanHashInput,
): string {
  const signature = {
    request: input.request,
    workflowVersion: input.workflowVersion,
    photoPath: input.photoPath,
    prompt: input.request.prompt,
    seed: input.request.seed,
    steps: input.request.steps,
    modelDirectory: resolve(input.modelDirectory),
  };
  return createHash('sha256').update(JSON.stringify(signature)).digest('hex');
}

export function createLongAudioWorkMetadata(
  plan: LongAudioPlan,
  planHash: string,
): LongAudioWorkMetadata {
  return {
    version: 1,
    planHash,
    plan,
    segments: plan.segments.map((segment) => ({
      index: segment.index,
      start: segment.startMs,
      duration: segment.durationMs,
      tail: segment.tailMs,
      status: 'pending',
      promptId: null,
      outputPath: null,
      error: null,
    })),
    currentSegment: null,
    phase: 'local-queued',
    assembly: { status: 'pending', outputPath: null, error: null },
  };
}

export interface LongAudioGenerationCallbacks {
  throwIfCancelled: () => void;
  interruptIfRequested: () => Promise<void>;
  onPromptSubmitted: (promptId: string) => void;
  onPromptFinished: () => void;
  onMetadata: (
    metadata: LongAudioWorkMetadata,
    stage?: WorkExecutionState['stage'],
    queuePosition?: number,
  ) => void;
  onProgress: (
    progress: WorkProgress,
    metadata: LongAudioWorkMetadata,
  ) => void;
  selectOutput: (files: ComfyOutputFile[]) => ComfyOutputFile;
  resolveOutputPath: (file: ComfyOutputFile) => string;
}

export interface RunLongAudioGenerationInput extends LongAudioGenerationCallbacks {
  request: AudioRequest;
  workId: string;
  plan: LongAudioPlan;
  planHash: string;
  frozen: WorkflowGraph;
  image: string;
  audio: string;
  background?: { image: string };
  backgroundConcat?: (
    input: ConcatLockedBackgroundChunksInput,
  ) => Promise<void>;
  transitionStep: number;
  acceleration: SparkAcceleration;
  sourceAudioPath: string;
  outputDirectory: string;
  previousWorks?: Work[];
  comfy: Pick<
    ComfyClient,
    'submit' | 'waitForCompletion' | 'history'
  >;
  copyFile?: typeof copyFile;
  assemble?: (
    input: AssembleLongAudioVideoInput,
    options?: AssembleLongAudioVideoOptions,
  ) => Promise<void>;
  ffmpegPath?: string | (() => string);
  durationReader?: AudioDurationReader;
  videoValidationExecutor?: VideoAssemblyExecutor;
  signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function waitForLockedBackgroundOutput(
  input: Pick<
    RunLongAudioGenerationInput,
    'comfy' | 'throwIfCancelled'
  >,
  promptId: string,
): Promise<ComfyOutputFile> {
  const deadline = Date.now() + LOCKED_BACKGROUND_HISTORY_TIMEOUT_MS;
  for (;;) {
    input.throwIfCancelled();
    const output = (await input.comfy.history(promptId)).find(
      (file) =>
        file.type === 'output' &&
        file.nodeId === LOCKED_BACKGROUND_OUTPUT_NODE &&
        file.filename.toLowerCase().endsWith('.mp4'),
    );
    if (output !== undefined) return output;
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for the locked background MP4 history');
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function snapshot(metadata: LongAudioWorkMetadata): LongAudioWorkMetadata {
  return {
    ...metadata,
    plan: {
      ...metadata.plan,
      segments: metadata.plan.segments.map((segment) => ({ ...segment })),
    },
    segments: metadata.segments.map((segment) => ({ ...segment })),
    assembly: { ...metadata.assembly },
  };
}

interface VideoValidationContext {
  durationReader: AudioDurationReader;
  execute: VideoAssemblyExecutor;
  ffmpegPath: () => string;
  signal?: AbortSignal;
}

interface VideoDurationTolerance {
  earlySeconds: number;
  lateSeconds: number;
  expectation: string;
}

const ONE_FRAME_DURATION_TOLERANCE: VideoDurationTolerance = {
  earlySeconds: VIDEO_DURATION_TOLERANCE_SECONDS,
  lateSeconds: VIDEO_DURATION_TOLERANCE_SECONDS,
  expectation: 'within one frame',
};

const H3_SEGMENT_DURATION_TOLERANCE: VideoDurationTolerance = {
  earlySeconds: 0,
  lateSeconds: H3_DECODER_TAIL_PADDING_FRAMES / 24,
  expectation: `on the target grid with up to ${H3_DECODER_TAIL_PADDING_FRAMES} decoder-tail padding frames`,
};

async function assertVideoFile(
  filePath: string,
  label: string,
  expectedDurationSeconds: number,
  validation: VideoValidationContext,
  tolerance: VideoDurationTolerance = ONE_FRAME_DURATION_TOLERANCE,
): Promise<void> {
  let details;
  try {
    details = await stat(filePath);
  } catch (error) {
    throw new Error(`${label} is missing: ${filePath}`, { cause: error });
  }
  if (!details.isFile() || details.size === 0) {
    throw new Error(`${label} is empty or damaged: ${filePath}`);
  }

  try {
    const { stderr } = await validation.execute(
      validation.ffmpegPath(),
      [
        '-v',
        'error',
        '-xerror',
        '-i',
        filePath,
        '-map',
        '0:v:0',
        '-f',
        'null',
        '-',
      ],
      {
        timeout: VIDEO_VALIDATION_TIMEOUT_MS,
        windowsHide: true,
        ...(validation.signal === undefined
          ? {}
          : { signal: validation.signal }),
      },
    );
    if (stderr.trim().length > 0) {
      throw new Error(stderr.trim());
    }
  } catch (error) {
    throw new Error(
      `${label} is not decodable: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  let actualDuration: number;
  try {
    actualDuration = await validation.durationReader(filePath);
  } catch (error) {
    throw new Error(
      `${label} duration could not be read: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (!Number.isFinite(actualDuration) || actualDuration <= 0) {
    throw new Error(`${label} has an invalid duration: ${actualDuration}`);
  }
  const durationDelta = actualDuration - expectedDurationSeconds;
  if (
    durationDelta < -tolerance.earlySeconds - 1e-9 ||
    durationDelta > tolerance.lateSeconds + 1e-9
  ) {
    throw new Error(
      `${label} duration ${actualDuration}s does not match expected ${expectedDurationSeconds}s ${tolerance.expectation}`,
    );
  }
}

function defaultFfmpegPath(): string {
  if (process.env.SMO_FFMPEG_PATH) return process.env.SMO_FFMPEG_PATH;
  if (process.env.SMO_FFPROBE_PATH) {
    const ffmpegPath = process.env.SMO_FFPROBE_PATH.replace(
      /ffprobe\.exe$/i,
      'ffmpeg.exe',
    );
    if (ffmpegPath !== process.env.SMO_FFPROBE_PATH) return ffmpegPath;
  }
  return DEFAULT_FFPROBE_PATH.replace(/ffprobe\.exe$/i, 'ffmpeg.exe');
}

function managedSegmentDirectory(
  outputDirectory: string,
  workId: string,
): string {
  return join(outputDirectory, 'SMO-H3', workId, 'segments');
}

function managedSegmentPath(
  outputDirectory: string,
  workId: string,
  index: number,
): string {
  return join(
    managedSegmentDirectory(outputDirectory, workId),
    `${String(index).padStart(3, '0')}.mp4`,
  );
}

function rawH3SegmentPath(
  outputDirectory: string,
  workId: string,
  index: number,
): string {
  return join(
    managedSegmentDirectory(outputDirectory, workId),
    `segment-${index}_00001.mp4`,
  );
}

function isContainedPath(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return (
    relativePath.length > 0 &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

async function isManagedPreviousSegmentPath(
  outputDirectory: string,
  previousWorkId: string,
  index: number,
  candidate: string,
): Promise<boolean> {
  const managed = managedSegmentPath(outputDirectory, previousWorkId, index);
  const raw = rawH3SegmentPath(outputDirectory, previousWorkId, index);
  const resolvedCandidate = resolve(candidate);
  if (
    resolvedCandidate !== resolve(managed) &&
    resolvedCandidate !== resolve(raw)
  ) {
    return false;
  }
  const expected = resolvedCandidate === resolve(managed) ? managed : raw;

  const outputRoot = join(outputDirectory, 'SMO-H3');
  const previousRoot = managedSegmentDirectory(outputDirectory, previousWorkId);
  try {
    const [realOutputRoot, realPreviousRoot, realCandidate] = await Promise.all([
      realpath(outputRoot),
      realpath(previousRoot),
      realpath(candidate),
    ]);
    return (
      isContainedPath(realOutputRoot, realPreviousRoot) &&
      isContainedPath(realPreviousRoot, realCandidate) &&
      resolve(realCandidate) === resolve(join(realPreviousRoot, basename(expected)))
    );
  } catch {
    return false;
  }
}

function isMatchingReusableSegment(
  segment: LongAudioSegmentMetadata | undefined,
  planned: LongAudioPlan['segments'][number],
): segment is LongAudioSegmentMetadata {
  return (
    (segment?.status === 'done' || segment?.status === 'failed') &&
    segment.index === planned.index &&
    segment.start === planned.startMs &&
    segment.duration === planned.durationMs &&
    segment.tail === planned.tailMs
  );
}

function phaseForUpdate(
  update: ComfyExecutionUpdate,
): LongAudioWorkMetadata['phase'] {
  return update.stage === 'finalizing'
    ? 'segment-finalizing'
    : update.stage;
}

export async function runLongAudioGeneration(
  input: RunLongAudioGenerationInput,
): Promise<string> {
  const copy = input.copyFile ?? copyFile;
  const readVideoDuration = input.durationReader ?? createFfprobeDurationReader();
  const executeVideoValidation =
    input.videoValidationExecutor ?? defaultVideoValidationExecute;
  const resolveFfmpegPath = (): string => typeof input.ffmpegPath === 'function'
    ? input.ffmpegPath()
    : input.ffmpegPath ?? defaultFfmpegPath();
  const validateVideo = (
    filePath: string,
    label: string,
    expectedDurationSeconds: number,
  ): Promise<void> => assertVideoFile(
    filePath,
    label,
    expectedDurationSeconds,
    {
      durationReader: readVideoDuration,
      execute: executeVideoValidation,
      ffmpegPath: resolveFfmpegPath,
      signal: input.signal,
    },
  );
  const validateSegmentVideo = (
    filePath: string,
    label: string,
    planned: LongAudioPlan['segments'][number],
  ): Promise<void> => assertVideoFile(
    filePath,
    label,
    audioSegmentFrameCount(planned) / 24,
    {
      durationReader: readVideoDuration,
      execute: executeVideoValidation,
      ffmpegPath: resolveFfmpegPath,
      signal: input.signal,
    },
    H3_SEGMENT_DURATION_TOLERANCE,
  );
  const metadata = createLongAudioWorkMetadata(input.plan, input.planHash);
  const segmentDirectory = managedSegmentDirectory(
    input.outputDirectory,
    input.workId,
  );
  const finalOutputPath = join(
    input.outputDirectory,
    'SMO-H3',
    input.workId,
    'final.mp4',
  );
  const segmentPath = (index: number): string =>
    managedSegmentPath(input.outputDirectory, input.workId, index);
  const persist = (
    stage?: WorkExecutionState['stage'],
    queuePosition?: number,
  ): void => input.onMetadata(snapshot(metadata), stage, queuePosition);
  const progress = (completed: number, ratio = 0): void => {
    input.onProgress(
      { value: completed + ratio, max: input.plan.segmentCount },
      snapshot(metadata),
    );
  };

  await mkdir(segmentDirectory, { recursive: true });
  let completed = 0;
  let reuseSource: {
    work: Work;
    metadata: LongAudioWorkMetadata;
    completed: number;
    paths: string[];
  } | null = null;
  for (const previousWork of input.previousWorks ?? []) {
    input.throwIfCancelled();
    const previous = previousWork.metadata?.longAudio;
    if (previous?.version !== 1 || previous.planHash !== input.planHash) {
      continue;
    }
    let validPrefix = 0;
    const validPaths: string[] = [];
    for (const planned of input.plan.segments) {
      input.throwIfCancelled();
      const oldSegment = previous.segments?.[planned.index];
      if (!isMatchingReusableSegment(oldSegment, planned)) break;
      const candidates =
        typeof oldSegment.outputPath === 'string' && oldSegment.outputPath.length > 0
          ? [oldSegment.outputPath]
          : oldSegment.status === 'failed'
            // Older validation failures did not persist outputPath. Recover
            // only the managed copy or ComfyUI's deterministic raw filename.
            ? [
                managedSegmentPath(input.outputDirectory, previousWork.id, planned.index),
                rawH3SegmentPath(input.outputDirectory, previousWork.id, planned.index),
              ]
            : [];
      let validPath: string | null = null;
      for (const candidate of candidates) {
        if (!(await isManagedPreviousSegmentPath(
          input.outputDirectory,
          previousWork.id,
          planned.index,
          candidate,
        ))) {
          continue;
        }
        try {
          await validateSegmentVideo(
            candidate,
            `Previous segment ${planned.index}`,
            planned,
          );
          validPath = candidate;
          break;
        } catch {
          input.throwIfCancelled();
        }
      }
      if (validPath === null) break;
      input.throwIfCancelled();
      validPaths[planned.index] = validPath;
      validPrefix += 1;
    }
    if (reuseSource === null || validPrefix > reuseSource.completed) {
      reuseSource = {
        work: previousWork,
        metadata: previous,
        completed: validPrefix,
        paths: validPaths,
      };
    }
    if (validPrefix === input.plan.segmentCount) break;
  }

  if (reuseSource !== null) {
    for (const planned of input.plan.segments.slice(0, reuseSource.completed)) {
      input.throwIfCancelled();
      const oldSegment = reuseSource.metadata.segments[planned.index];
      const sourcePath = reuseSource.paths[planned.index];
      if (!isMatchingReusableSegment(oldSegment, planned) || sourcePath === undefined) {
        throw new Error(`Retry source changed at segment ${planned.index}`);
      }
      const destination = segmentPath(planned.index);
      await copy(sourcePath, destination, constants.COPYFILE_EXCL);
      await validateSegmentVideo(
        destination,
        `Copied segment ${planned.index}`,
        planned,
      );
      input.throwIfCancelled();
      metadata.segments[planned.index] = {
        ...metadata.segments[planned.index],
        status: 'done',
        promptId: oldSegment.promptId,
        outputPath: destination,
      };
      completed += 1;
    }
  }
  metadata.currentSegment = completed < input.plan.segmentCount ? completed : null;
  metadata.phase = 'uploading';
  persist('uploading');
  progress(completed);

  for (let index = completed; index < input.plan.segmentCount; index += 1) {
    const planned = input.plan.segments[index];
    const segment = metadata.segments[index];
    metadata.currentSegment = index;
    metadata.phase = 'local-queued';
    segment.status = 'running';
    segment.error = null;
    persist();
    try {
      input.throwIfCancelled();
      const workflow = createAudioWorkflow({
        frozen: input.frozen,
        request: input.request,
        workId: input.workId,
        image: input.image,
        audio: input.audio,
        transitionStep: input.transitionStep,
        acceleration: input.acceleration,
        segment: {
          index,
          start: planned.startMs / 1000,
          duration: planned.durationMs / 1000,
          includeFinalTail: planned.tailMs > 0,
        },
      });
      input.throwIfCancelled();
      const submitted = await input.comfy.submit(workflow);
      input.onPromptSubmitted(submitted.prompt_id);
      segment.promptId = submitted.prompt_id;
      metadata.phase = 'backend-queued';
      persist('backend-queued');
      await input.interruptIfRequested();
      input.throwIfCancelled();
      await input.comfy.waitForCompletion(
        submitted.prompt_id,
        (frame: ComfyProgress) => {
          if (
            !Number.isFinite(frame.value) ||
            !Number.isFinite(frame.max) ||
            frame.max <= 0
          ) {
            return;
          }
          const ratio = Math.min(1, Math.max(0, frame.value / frame.max));
          metadata.phase = 'sampling';
          progress(index, input.background === undefined ? ratio : ratio * 0.8);
        },
        (update: ComfyExecutionUpdate) => {
          metadata.phase = phaseForUpdate(update);
          persist(update.stage, update.queuePosition);
        },
      );
      input.onPromptFinished();
      metadata.phase = 'segment-finalizing';
      persist('finalizing');
      input.throwIfCancelled();
      const files = await input.comfy.history(submitted.prompt_id);
      input.throwIfCancelled();
      let outputPath = input.resolveOutputPath(input.selectOutput(files));
      segment.outputPath = outputPath;
      await validateSegmentVideo(
        outputPath,
        `Segment ${index} output`,
        planned,
      );
      if (input.background !== undefined) {
        input.throwIfCancelled();
        const chunkCount = Math.ceil(
          audioSegmentFrameCount(planned) / LOCKED_BACKGROUND_CHUNK_FRAMES,
        );
        const chunkPaths: string[] = [];
        for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
          const backgroundWorkflow = createLockedBackgroundWorkflow({
            videoPath: outputPath,
            backgroundImage: input.background.image,
            outputPrefix: `SMO-H3/${input.workId}/locked/segment-${index}-chunk-${chunkIndex}`,
            skipFirstFrames: chunkIndex * LOCKED_BACKGROUND_CHUNK_FRAMES,
            frameLoadCap: LOCKED_BACKGROUND_CHUNK_FRAMES,
          });
          const backgroundSubmission = await input.comfy.submit(backgroundWorkflow);
          input.onPromptSubmitted(backgroundSubmission.prompt_id);
          segment.promptId = backgroundSubmission.prompt_id;
          metadata.phase = 'backend-queued';
          persist('backend-queued');
          await input.interruptIfRequested();
          input.throwIfCancelled();
          await input.comfy.waitForCompletion(
            backgroundSubmission.prompt_id,
            (frame: ComfyProgress) => {
              if (
                !Number.isFinite(frame.value) ||
                !Number.isFinite(frame.max) ||
                frame.max <= 0
              ) {
                return;
              }
              const ratio = Math.min(1, Math.max(0, frame.value / frame.max));
              metadata.phase = 'segment-finalizing';
              progress(index, 0.8 + ((chunkIndex + ratio) / chunkCount) * 0.2);
            },
            (update: ComfyExecutionUpdate) => {
              metadata.phase = phaseForUpdate(update);
              persist(update.stage, update.queuePosition);
            },
          );
          metadata.phase = 'segment-finalizing';
          persist('finalizing');
          input.throwIfCancelled();
          const backgroundOutput = await waitForLockedBackgroundOutput(
            input,
            backgroundSubmission.prompt_id,
          );
          input.throwIfCancelled();
          chunkPaths.push(input.resolveOutputPath(backgroundOutput));
        }
        input.onPromptFinished();
        if (chunkPaths.length === 1) {
          outputPath = chunkPaths[0];
        } else {
          outputPath = join(segmentDirectory, `segment-${index}-locked.mp4`);
          if (input.backgroundConcat !== undefined) {
            await input.backgroundConcat({
              chunkPaths,
              outputPath,
              ffmpegPath: resolveFfmpegPath(),
            });
          } else {
            await concatLockedBackgroundChunks({
              chunkPaths,
              outputPath,
              ffmpegPath: resolveFfmpegPath(),
            }, { signal: input.signal });
          }
        }
        segment.outputPath = outputPath;
        await validateSegmentVideo(
          outputPath,
          `Segment ${index} locked background output`,
          planned,
        );
      }
      input.throwIfCancelled();
      const destination = segmentPath(index);
      if (resolve(outputPath) !== resolve(destination)) {
        await copy(outputPath, destination, constants.COPYFILE_EXCL);
      }
      await validateSegmentVideo(
        destination,
        `Segment ${index} output`,
        planned,
      );
      input.throwIfCancelled();
      segment.status = 'done';
      segment.outputPath = destination;
      segment.error = null;
      metadata.phase = 'segment-finalizing';
      persist('finalizing');
      progress(index + 1);
    } catch (error) {
      segment.status = 'failed';
      segment.error = errorMessage(error);
      metadata.phase = 'failed';
      persist();
      throw error;
    }
  }

  metadata.currentSegment = null;
  metadata.phase = 'assembling';
  metadata.assembly = { status: 'running', outputPath: null, error: null };
  persist('finalizing');
  try {
    input.throwIfCancelled();
    const segmentPaths = metadata.segments.map((segment, index) => {
      if (segment.status !== 'done' || segment.outputPath === null) {
        throw new Error(`Segment ${index} is missing or incomplete`);
      }
      return segment.outputPath;
    });
    for (const [index, path] of segmentPaths.entries()) {
      input.throwIfCancelled();
      const planned = input.plan.segments[index];
      await validateSegmentVideo(
        path,
        `Segment ${index}`,
        planned,
      );
      input.throwIfCancelled();
    }
    const assemble = input.assemble ?? assembleLongAudioVideo;
    await assemble({
      segmentPaths,
      sourceAudioPath: input.sourceAudioPath,
      plan: input.plan,
      outputPath: finalOutputPath,
      ffmpegPath: resolveFfmpegPath(),
    }, { signal: input.signal });
    input.throwIfCancelled();
    await validateVideo(
      finalOutputPath,
      'Assembled video',
      input.plan.finalDurationMs / 1000,
    );
    input.throwIfCancelled();
    metadata.assembly = {
      status: 'done',
      outputPath: finalOutputPath,
      error: null,
    };
    metadata.phase = 'done';
    persist('finalizing');
    progress(input.plan.segmentCount);
    return finalOutputPath;
  } catch (error) {
    metadata.phase = 'failed';
    metadata.assembly = {
      status: 'failed',
      outputPath: null,
      error: errorMessage(error),
    };
    persist('finalizing');
    throw error;
  }
}
