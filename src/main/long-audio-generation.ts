import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  ComfyClient,
  ComfyExecutionUpdate,
  ComfyOutputFile,
  ComfyProgress,
} from './comfy';
import { DEFAULT_FFPROBE_PATH } from './audio-duration';
import {
  audioFrameExpression,
  type LongAudioPlan,
} from './long-audio-plan';
import type { SparkAcceleration } from './spark-acceleration';
import { applySparkAcceleration } from './spark-acceleration';
import {
  assembleLongAudioVideo,
  type AssembleLongAudioVideoInput,
  type AssembleLongAudioVideoOptions,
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
  transitionStep: number;
  acceleration: SparkAcceleration;
  sourceAudioPath: string;
  outputDirectory: string;
  previousWork?: Work | null;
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
  signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

async function assertVideoFile(filePath: string, label: string): Promise<void> {
  let details;
  try {
    details = await stat(filePath);
  } catch (error) {
    throw new Error(`${label} is missing: ${filePath}`, { cause: error });
  }
  if (!details.isFile() || details.size === 0) {
    throw new Error(`${label} is empty or damaged: ${filePath}`);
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
  const expected = managedSegmentPath(outputDirectory, previousWorkId, index);
  if (resolve(candidate) !== resolve(expected)) return false;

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

function isMatchingCompletedSegment(
  segment: LongAudioSegmentMetadata | undefined,
  planned: LongAudioPlan['segments'][number],
): segment is LongAudioSegmentMetadata & { outputPath: string } {
  return (
    segment?.status === 'done' &&
    segment.index === planned.index &&
    segment.start === planned.startMs &&
    segment.duration === planned.durationMs &&
    segment.tail === planned.tailMs &&
    typeof segment.outputPath === 'string' &&
    segment.outputPath.length > 0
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
  const previousWorkId = input.previousWork?.id;
  const previous = input.previousWork?.metadata?.longAudio;
  if (
    previousWorkId !== undefined &&
    previous?.version === 1 &&
    previous.planHash === input.planHash
  ) {
    for (const planned of input.plan.segments) {
      const oldSegment = previous.segments?.[planned.index];
      if (!isMatchingCompletedSegment(oldSegment, planned)) break;
      if (!(await isManagedPreviousSegmentPath(
        input.outputDirectory,
        previousWorkId,
        planned.index,
        oldSegment.outputPath,
      ))) {
        break;
      }
      try {
        await assertVideoFile(
          oldSegment.outputPath,
          `Completed segment ${planned.index}`,
        );
      } catch {
        break;
      }
      const destination = segmentPath(planned.index);
      await copy(oldSegment.outputPath, destination, constants.COPYFILE_EXCL);
      await assertVideoFile(destination, `Copied segment ${planned.index}`);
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
          progress(index, ratio);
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
      const outputPath = input.resolveOutputPath(input.selectOutput(files));
      await assertVideoFile(outputPath, `Segment ${index} output`);
      const destination = segmentPath(index);
      if (resolve(outputPath) !== resolve(destination)) {
        await copy(outputPath, destination, constants.COPYFILE_EXCL);
      }
      await assertVideoFile(destination, `Segment ${index} output`);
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
      await assertVideoFile(path, `Segment ${index}`);
    }
    const assemble = input.assemble ?? assembleLongAudioVideo;
    await assemble({
      segmentPaths,
      sourceAudioPath: input.sourceAudioPath,
      plan: input.plan,
      outputPath: finalOutputPath,
      ffmpegPath: typeof input.ffmpegPath === 'function'
        ? input.ffmpegPath()
        : input.ffmpegPath ?? defaultFfmpegPath(),
    }, { signal: input.signal });
    input.throwIfCancelled();
    await assertVideoFile(finalOutputPath, 'Assembled video');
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
