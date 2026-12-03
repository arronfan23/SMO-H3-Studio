import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { VideoAssemblyExecutor } from './video-assembly';

export const LOCKED_BACKGROUND_OUTPUT_NODE = 'background-output';
export const LOCKED_BACKGROUND_CHUNK_FRAMES = 144;

const execFileAsync = promisify(execFile);

type WorkflowGraph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

export interface LockedBackgroundWorkflowInput {
  videoPath: string;
  backgroundImage: string;
  outputPrefix: string;
  skipFirstFrames?: number;
  frameLoadCap?: number;
}

export function createLockedBackgroundWorkflow(
  input: LockedBackgroundWorkflowInput,
): WorkflowGraph {
  return {
    'load-video': {
      class_type: 'VHS_LoadVideoPath',
      inputs: {
        video: input.videoPath,
        force_rate: 24,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: input.frameLoadCap ?? 0,
        skip_first_frames: input.skipFirstFrames ?? 0,
        select_every_nth: 1,
      },
    },
    'video-info': {
      class_type: 'VHS_VideoInfo',
      inputs: { video_info: ['load-video', 3] },
    },
    'background-image': {
      class_type: 'LoadImage',
      inputs: { image: input.backgroundImage },
    },
    'background-size': {
      class_type: 'ImageScale',
      inputs: {
        image: ['background-image', 0],
        upscale_method: 'lanczos',
        width: ['video-info', 3],
        height: ['video-info', 4],
        crop: 'center',
      },
    },
    'background-batch': {
      class_type: 'RepeatImageBatch',
      inputs: {
        image: ['background-size', 0],
        amount: ['load-video', 1],
      },
    },
    'person-mask': {
      class_type: 'BatchCLIPSeg',
      inputs: {
        images: ['load-video', 0],
        text: 'person',
        threshold: 0.35,
        binary_mask: false,
        combine_mask: false,
        use_cuda: true,
        blur_sigma: 1.2,
      },
    },
    composite: {
      class_type: 'ImageCompositeMasked',
      inputs: {
        destination: ['background-batch', 0],
        source: ['load-video', 0],
        x: 0,
        y: 0,
        resize_source: false,
        mask: ['person-mask', 0],
      },
    },
    [LOCKED_BACKGROUND_OUTPUT_NODE]: {
      class_type: 'VHS_VideoCombine',
      inputs: {
        images: ['composite', 0],
        frame_rate: 24,
        loop_count: 0,
        filename_prefix: input.outputPrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 12,
        save_metadata: false,
        trim_to_audio: false,
        pingpong: false,
        save_output: true,
      },
    },
  };
}

export interface ConcatLockedBackgroundChunksInput {
  chunkPaths: string[];
  outputPath: string;
  ffmpegPath: string;
}

export interface ConcatLockedBackgroundChunksOptions {
  execute?: VideoAssemblyExecutor;
  signal?: AbortSignal;
}

function temporaryOutputPath(outputPath: string): string {
  const extension = extname(outputPath) || '.mp4';
  return join(
    dirname(outputPath),
    `.${basename(outputPath)}.${process.pid}.${randomUUID()}.tmp${extension}`,
  );
}

export async function concatLockedBackgroundChunks(
  input: ConcatLockedBackgroundChunksInput,
  options: ConcatLockedBackgroundChunksOptions = {},
): Promise<void> {
  if (input.chunkPaths.length === 0) {
    throw new Error('Locked background requires at least one video chunk');
  }
  for (const [index, path] of input.chunkPaths.entries()) {
    const details = await stat(path);
    if (!details.isFile()) throw new Error(`Locked background chunk ${index} is not a file`);
  }

  const args = ['-hide_banner', '-loglevel', 'error', '-xerror', '-nostdin', '-y'];
  for (const path of input.chunkPaths) args.push('-i', path);
  const inputs = input.chunkPaths.map((_, index) => `[${index}:v]`).join('');
  args.push(
    '-filter_complex',
    `${inputs}concat=n=${input.chunkPaths.length}:v=1:a=0[video]`,
    '-map', '[video]',
    '-an',
    '-c:v', 'libx264',
    '-crf', '12',
    '-pix_fmt', 'yuv420p',
    '-r', '24',
    '-movflags', '+faststart',
  );

  await mkdir(dirname(input.outputPath), { recursive: true });
  const temporaryPath = temporaryOutputPath(input.outputPath);
  const execute = options.execute ?? (async (filePath, args, executeOptions) =>
    execFileAsync(filePath, args, executeOptions) as Promise<{ stdout: string; stderr: string }>);
  try {
    await execute(input.ffmpegPath, [...args, temporaryPath], {
      timeout: 30 * 60_000,
      windowsHide: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    await rename(temporaryPath, input.outputPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
