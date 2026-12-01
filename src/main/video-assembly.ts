import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';

import type { LongAudioPlan } from './long-audio-plan';

const DEFAULT_FFMPEG_TIMEOUT_MS = 30 * 60_000;
const execFileAsync = promisify(execFile);

export interface AssembleLongAudioVideoInput {
  segmentPaths: string[];
  sourceAudioPath: string;
  plan: LongAudioPlan;
  outputPath: string;
  ffmpegPath: string;
}

export interface VideoAssemblyExecutorOptions {
  timeout: number;
  windowsHide: boolean;
  signal?: AbortSignal;
}

export interface VideoAssemblyExecutor {
  (
    filePath: string,
    args: string[],
    options: VideoAssemblyExecutorOptions,
  ): Promise<{ stdout: string; stderr: string }>;
}

export interface AssembleLongAudioVideoOptions {
  execute?: VideoAssemblyExecutor;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const defaultExecute: VideoAssemblyExecutor = async (
  filePath,
  args,
  options,
) =>
  execFileAsync(filePath, args, options) as Promise<{
    stdout: string;
    stderr: string;
  }>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function seconds(milliseconds: number): string {
  return String(milliseconds / 1000);
}

async function assertFile(filePath: string, label: string): Promise<void> {
  let details;
  try {
    details = await stat(filePath);
  } catch (error) {
    throw new Error(`${label} is missing: ${filePath}`, { cause: error });
  }
  if (!details.isFile()) {
    throw new Error(`${label} is not a file: ${filePath}`);
  }
}

function validateSegmentOrder(input: AssembleLongAudioVideoInput): void {
  const { plan, segmentPaths } = input;
  if (
    !Number.isInteger(plan.segmentCount) ||
    plan.segmentCount <= 0 ||
    plan.segments.length !== plan.segmentCount ||
    segmentPaths.length !== plan.segmentCount
  ) {
    throw new Error(
      `Segment count does not match the plan: expected ${plan.segmentCount}, received ${segmentPaths.length}`,
    );
  }
  for (let index = 0; index < plan.segments.length; index += 1) {
    if (plan.segments[index].index !== index) {
      throw new Error(`Segment order does not match the plan at index ${index}`);
    }
  }
}

function buildFilterComplex(plan: LongAudioPlan): string {
  const filters = plan.segments.map((segment, index) => {
    const duration = seconds(segment.durationMs);
    return `[${index}:v]fps=24,tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration},setpts=PTS-STARTPTS[v${index}]`;
  });
  const concatInputs = plan.segments.map((_, index) => `[v${index}]`).join('');
  const finalDuration = seconds(plan.finalDurationMs);
  const finalTail = seconds(plan.finalDurationMs - plan.sourceDurationMs);

  filters.push(
    `${concatInputs}concat=n=${plan.segmentCount}:v=1:a=0[ordered]`,
    `[ordered]tpad=stop_mode=clone:stop_duration=${finalTail},trim=duration=${finalDuration},setpts=PTS-STARTPTS[video]`,
    `[${plan.segmentCount}:a]asetpts=PTS-STARTPTS,apad=whole_dur=${finalDuration}[audio]`,
  );
  return filters.join(';');
}

function temporaryOutputPath(outputPath: string): string {
  const extension = extname(outputPath) || '.mp4';
  return join(
    dirname(outputPath),
    `.${basename(outputPath)}.${process.pid}.${randomUUID()}.tmp${extension}`,
  );
}

export async function assembleLongAudioVideo(
  input: AssembleLongAudioVideoInput,
  options: AssembleLongAudioVideoOptions = {},
): Promise<void> {
  validateSegmentOrder(input);
  for (let index = 0; index < input.segmentPaths.length; index += 1) {
    await assertFile(input.segmentPaths[index], `Segment ${index}`);
  }
  await assertFile(input.sourceAudioPath, 'Source audio');

  const { plan } = input;
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-xerror',
    '-nostdin',
    '-y',
  ];
  for (const segmentPath of input.segmentPaths) {
    args.push('-i', segmentPath);
  }
  args.push(
    '-ss',
    seconds(plan.trimStartMs),
    '-t',
    seconds(plan.sourceDurationMs),
    '-i',
    input.sourceAudioPath,
    '-filter_complex',
    buildFilterComplex(plan),
    '-map',
    '[video]',
    '-map',
    '[audio]',
    '-c:v',
    'libx264',
    '-crf',
    '16',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '24',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    '-t',
    seconds(plan.finalDurationMs),
  );

  await mkdir(dirname(input.outputPath), { recursive: true });
  const temporaryPath = temporaryOutputPath(input.outputPath);
  const execute = options.execute ?? defaultExecute;
  try {
    await execute(input.ffmpegPath, [...args, temporaryPath], {
      timeout: options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS,
      windowsHide: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new Error(
      `FFmpeg video assembly failed: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  try {
    await rename(temporaryPath, input.outputPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new Error(
      `Could not finalize assembled video: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}
