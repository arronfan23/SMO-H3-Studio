import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { planAudio, type LongAudioPlan } from '../../src/main/long-audio-plan';
import { assembleLongAudioVideo } from '../../src/main/video-assembly';

const execFileAsync = promisify(execFile);
const FFMPEG_PATH =
  process.env.SMO_FFMPEG_PATH ??
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';
const FFPROBE_PATH =
  process.env.SMO_FFPROBE_PATH ??
  FFMPEG_PATH.replace(/ffmpeg\.exe$/i, 'ffprobe.exe');
const FRAME_SIZE = 64;

interface ProbeResult {
  format: { duration: string };
  streams: Array<{
    codec_name: string;
    codec_type: string;
    r_frame_rate?: string;
  }>;
}

async function runFfmpeg(args: string[]): Promise<void> {
  await execFileAsync(
    FFMPEG_PATH,
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
    { timeout: 30_000, windowsHide: true },
  );
}

async function probe(filePath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync(
    FFPROBE_PATH,
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_name,codec_type,r_frame_rate:format=duration',
      '-of',
      'json',
      filePath,
    ],
    { timeout: 30_000, windowsHide: true },
  );
  return JSON.parse(stdout) as ProbeResult;
}

async function readPixel(filePath: string, seconds: number): Promise<number[]> {
  const { stdout } = await execFileAsync(
    FFMPEG_PATH,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(seconds),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    {
      encoding: 'buffer',
      timeout: 30_000,
      windowsHide: true,
    },
  );
  const bytes = stdout as unknown as Buffer;
  expect(bytes).toHaveLength(FRAME_SIZE * FRAME_SIZE * 3);
  return [...bytes.subarray(0, 3)];
}

function expectRed(pixel: number[]): void {
  expect(pixel[0]).toBeGreaterThan(180);
  expect(pixel[1]).toBeLessThan(80);
  expect(pixel[2]).toBeLessThan(80);
}

function expectBlue(pixel: number[]): void {
  expect(pixel[0]).toBeLessThan(80);
  expect(pixel[1]).toBeLessThan(80);
  expect(pixel[2]).toBeGreaterThan(180);
}

async function expectNoFile(filePath: string): Promise<void> {
  await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('assembleLongAudioVideo', () => {
  let root: string;
  let redSegment: string;
  let blueSegment: string;
  let sourceAudio: string;
  let plan: LongAudioPlan;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'smo-video-assembly-'));
    redSegment = join(root, 'segment-0.mp4');
    blueSegment = join(root, 'segment-1.mp4');
    sourceAudio = join(root, 'source.wav');
    plan = planAudio({ trimStartMs: 250, durationMs: 12_500 });

    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=c=red:s=${FRAME_SIZE}x${FRAME_SIZE}:r=24:d=0.25`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      redSegment,
    ]);
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:s=${FRAME_SIZE}x${FRAME_SIZE}:r=24:d=0.25`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      blueSegment,
    ]);
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=13',
      '-c:a',
      'pcm_s16le',
      sourceAudio,
    ]);
  }, 30_000);

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('normalizes, orders, and muxes a real H264/AAC video', async () => {
    const outputPath = join(root, 'assembled.mp4');

    await assembleLongAudioVideo({
      segmentPaths: [redSegment, blueSegment],
      sourceAudioPath: sourceAudio,
      plan,
      outputPath,
      ffmpegPath: FFMPEG_PATH,
    });

    const result = await probe(outputPath);
    const videoStreams = result.streams.filter(
      (stream) => stream.codec_type === 'video',
    );
    const audioStreams = result.streams.filter(
      (stream) => stream.codec_type === 'audio',
    );

    expect(Number(result.format.duration)).toBeCloseTo(14.5, 1);
    expect(Math.abs(Number(result.format.duration) - 14.5)).toBeLessThanOrEqual(
      1 / 24,
    );
    expect(videoStreams).toHaveLength(1);
    expect(videoStreams[0]).toMatchObject({
      codec_name: 'h264',
      r_frame_rate: '24/1',
    });
    expect(audioStreams).toHaveLength(1);
    expect(audioStreams[0].codec_name).toBe('aac');

    expectRed(await readPixel(outputPath, 0.5));
    expectBlue(await readPixel(outputPath, 12.25));
    expectBlue(await readPixel(outputPath, 14.25));
    const sourceStats = await stat(sourceAudio);
    expect(sourceStats.isFile()).toBe(true);
    expect(sourceStats.size).toBeGreaterThan(0);
  }, 30_000);

  test('rejects a missing segment before invoking FFmpeg', async () => {
    const outputPath = join(root, 'missing-segment.mp4');
    const execute = vi.fn();

    await expect(
      assembleLongAudioVideo(
        {
          segmentPaths: [redSegment, join(root, 'does-not-exist.mp4')],
          sourceAudioPath: sourceAudio,
          plan,
          outputPath,
          ffmpegPath: FFMPEG_PATH,
        },
        { execute },
      ),
    ).rejects.toThrow(/segment 1.*missing|missing.*segment 1/i);

    expect(execute).not.toHaveBeenCalled();
    await expectNoFile(outputPath);
  });

  test('rejects a segment count that does not match the plan', async () => {
    const outputPath = join(root, 'missing-plan-segment.mp4');
    const execute = vi.fn();

    await expect(
      assembleLongAudioVideo(
        {
          segmentPaths: [redSegment],
          sourceAudioPath: sourceAudio,
          plan,
          outputPath,
          ffmpegPath: FFMPEG_PATH,
        },
        { execute },
      ),
    ).rejects.toThrow(/segment count/i);

    expect(execute).not.toHaveBeenCalled();
    await expectNoFile(outputPath);
  });

  test('leaves no completed output when FFmpeg fails', async () => {
    const outputPath = join(root, 'failed.mp4');
    const execute = vi.fn(async () => {
      throw new Error('injected FFmpeg failure');
    });

    await expect(
      assembleLongAudioVideo(
        {
          segmentPaths: [redSegment, blueSegment],
          sourceAudioPath: sourceAudio,
          plan,
          outputPath,
          ffmpegPath: FFMPEG_PATH,
        },
        { execute },
      ),
    ).rejects.toThrow(/FFmpeg video assembly failed.*injected FFmpeg failure/i);

    await expectNoFile(outputPath);
    expect(
      (await readdir(root)).filter((name) => name.includes('.tmp.')),
    ).toEqual([]);
  });
});
