import type { ImageModelId } from './image-models';

export type PromptTemplateCategory =
  | 'portrait'
  | 'product'
  | 'anime-portrait'
  | 'layout'
  | 'custom';

export interface PromptTemplate {
  id: string;
  name: string;
  prompt: string;
  category: PromptTemplateCategory;
  builtIn: boolean;
}

export interface PromptTemplateInput {
  name: string;
  prompt: string;
}

export type VideoMode = 'text' | 'audio';
export type WorkMode = VideoMode | 'speech' | 'image';
export type AudioOutputFormat = 'wav' | 'mp3' | 'flac' | 'm4a';
export type SpeechMode = 'custom' | 'clone';

export interface VideoGenerationRequest {
  mode: VideoMode;
  avatarId: string | null;
  prompt: string;
  duration: number;
  seed: number;
  steps: number;
  referenceImagePaths?: string[];
  audioPath?: string;
  trimStart?: number;
  /** Long-audio only: composite each segment over a clean fixed background. */
  backgroundMode?: 'locked';
  backgroundImagePath?: string;
  retryOf?: string;
}

export interface SpeechGenerationRequest {
  mode: 'speech';
  speechMode: SpeechMode;
  prompt: string;
  language: string;
  outputFormat: AudioOutputFormat;
  speechRate?: number;
  speaker?: string;
  instruct?: string;
  referenceAudioPath?: string;
  referenceText?: string;
  retryOf?: string;
  /** Legacy video metadata reads can inspect this only as undefined. */
  steps?: never;
}

export interface ImageGenerationRequest {
  mode: 'image';
  modelId?: ImageModelId;
  prompt: string;
  width: number;
  height: number;
  seed: number;
  steps: number;
  batchCount?: number;
  seedMode?: 'increment' | 'random';
  referenceImagePaths?: string[];
  retryOf?: string;
}

export type GenerationRequest =
  | VideoGenerationRequest
  | SpeechGenerationRequest
  | ImageGenerationRequest;

export interface SpeechCapabilities {
  speakers: string[];
  languages: string[];
}

export interface GenerationStartResult {
  /** Identifies a queued job; generation may still be running. */
  id: string;
}

export interface Avatar {
  id: string;
  name: string;
  photoPath: string;
  createdAt: string;
}

export type MediaAssetKind = 'image' | 'audio';

export interface MediaAsset {
  id: string;
  kind: MediaAssetKind;
  name: string;
  originalName: string;
  path: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  updatedAt: string;
}

export type NewMediaAsset = Omit<MediaAsset, 'createdAt' | 'updatedAt'>;

export interface MediaAssetImportResult {
  asset: MediaAsset | null;
  sourcePath: string;
  error: string | null;
  duplicate: boolean;
}

export type WorkStatus = 'pending' | 'running' | 'done' | 'failed';

/** Real frame progress reported by ComfyUI (e.g. value 12 of max 24 frames). */
export interface WorkProgress {
  value: number;
  max: number;
}

/** Coarse execution stage of a work item, from local queue to finalizing. */
export type WorkStage =
  | 'local-queued'
  | 'uploading'
  | 'backend-queued'
  | 'executing'
  | 'sampling'
  | 'finalizing';

export interface WorkExecutionState {
  stage: WorkStage;
  /** ISO timestamp of the last state write. */
  updatedAt: string;
  /** ISO timestamp of the last real stage, queue, or frame change. */
  lastProgressAt: string;
  /** Number of tasks ahead of this work in the ComfyUI queue, when known. */
  queuePosition?: number;
}

export type ImageBatchStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface ImageBatchState {
  batchId: string;
  current: number;
  total: number;
  completed: number;
  status: ImageBatchStatus;
  failedWorkId?: string;
  error?: string;
}

export interface LongAudioSegmentPlanMetadata {
  index: number;
  startMs: number;
  durationMs: number;
  tailMs: number;
}

export interface LongAudioPlanMetadata {
  trimStartMs: number;
  sourceDurationMs: number;
  finalDurationMs: number;
  segmentCount: number;
  segments: LongAudioSegmentPlanMetadata[];
}

export type LongAudioSegmentStatus = 'pending' | 'running' | 'done' | 'failed';

export interface LongAudioSegmentMetadata {
  index: number;
  /** Segment timing is persisted in milliseconds, matching the audio plan. */
  start: number;
  duration: number;
  tail: number;
  status: LongAudioSegmentStatus;
  promptId: string | null;
  outputPath: string | null;
  error: string | null;
}

export type LongAudioPhase =
  | 'local-queued'
  | 'uploading'
  | 'backend-queued'
  | 'executing'
  | 'sampling'
  | 'segment-finalizing'
  | 'assembling'
  | 'done'
  | 'failed';

export interface LongAudioAssemblyMetadata {
  status: 'pending' | 'running' | 'done' | 'failed';
  outputPath: string | null;
  error: string | null;
}

export interface LongAudioWorkMetadata {
  version: 1;
  planHash: string;
  plan: LongAudioPlanMetadata;
  segments: LongAudioSegmentMetadata[];
  currentSegment: number | null;
  phase: LongAudioPhase;
  assembly: LongAudioAssemblyMetadata;
}

export interface WorkMetadata {
  [key: string]: unknown;
  /** User-managed library flag stored alongside the generation snapshot. */
  favorite?: boolean;
  /** Actual image model used for generation; absent on legacy works. */
  modelId?: ImageModelId;
  /** Sequential image batch identity and one-based position. */
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
  /** Original batch inputs retained separately from each item's retry request. */
  batchBaseSeed?: number;
  batchSeedMode?: 'increment' | 'random';
  /** Sanitized request snapshot kept for retry; written when the work is queued. */
  request?: GenerationRequest;
  /** Workflow identifier (frozen filename or explicit path) used for retry. */
  workflowVersion?: string;
  /** Id of the failed work this one retries, when applicable. */
  retryOf?: string;
  /** Last frame progress reported by ComfyUI while running. */
  progress?: WorkProgress;
  /** Latest execution stage snapshot for the work. */
  execution?: WorkExecutionState;
  /** Segment and assembly state for audio works longer than twelve seconds. */
  longAudio?: LongAudioWorkMetadata;
}

export interface Work {
  id: string;
  avatarId: string | null;
  mode: WorkMode;
  outputPath: string | null;
  status: WorkStatus;
  createdAt: string;
  /** Optional user-given title; the UI falls back to the avatar name when null. */
  title: string | null;
  /** ISO timestamp recorded when the generation finished; null for older records. */
  completedAt: string | null;
  promptId: string | null;
  metadata: WorkMetadata | null;
  error: string | null;
}

export type NewWork = Omit<
  Work,
  'createdAt' | 'title' | 'completedAt' | 'promptId' | 'metadata' | 'error'
> &
  Partial<Pick<Work, 'title' | 'completedAt' | 'promptId' | 'metadata' | 'error'>>;

export type WorkUpdate = Partial<
  Pick<
    Work,
    'status' | 'outputPath' | 'title' | 'completedAt' | 'promptId' | 'error' | 'metadata'
  >
>;

export interface LlmProfile {
  baseUrl: string;
  model: string;
}

export type LlmKeyStatus = 'valid' | 'reenter-required';

export interface LlmProfileView extends LlmProfile {
  keyStatus: LlmKeyStatus;
}

export interface LlmCredentials extends LlmProfile {
  apiKey: string;
}

export interface LlmDiscoveryInput {
  baseUrl: string;
  model?: string;
  apiKey?: string;
}

export interface LlmConnection {
  baseUrl: string;
  apiKey: string;
  model?: string;
}

export type HardwarePreset =
  | 'conservative'
  | 'balanced-16gb'
  | 'high-memory-candidate';

export type HardwareModelPolicy = 'int8' | 'bf16-if-present';

export interface HardwareRecommendationInput {
  gpu: string;
  vramGiB: number;
  ramGiB: number;
}

export interface HardwareProfile {
  preset: HardwarePreset;
  modelPolicy: HardwareModelPolicy;
  megapixels: number;
  /** Raw H3 ResolutionSelector aspect ratio; omitted to keep the frozen workflow value. */
  aspectRatio?: string;
  lowvram: boolean;
  tiling: number | 'auto';
  requiresConfirmation: boolean;
}

export interface HardwareInfo extends HardwareRecommendationInput {
  windowsVersion: string;
  driverVersion: string;
  cudaComputeCapability: string;
  freeDiskGiB: number;
}
