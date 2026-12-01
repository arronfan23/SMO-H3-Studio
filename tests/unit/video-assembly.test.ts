import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { planAudio, type LongAudioPlan } from '../../src/main/long-audio-plan';
import { assembleLongAudioVideo } from '../../src/main/video-assembly';

const execFileAsync = promisify(execFile);
const DEFAULT_FFMPEG_PATH =
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';
const FFMPEG_PATH =
  process.env.SMO_FFMPEG_PATH ?? DEFAULT_FFMPEG_PATH;
const FFPROBE_PATH =
  process.env.SMO_FFPROBE_PATH ??
  FFMPEG_PATH.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const REAL_FFMPEG_AVAILABLE =
  existsSync(FFMPEG_PATH) && existsSync(FFPROBE_PATH);
const describeWithRealFFmpeg = REAL_FFMPEG_AVAILABLE ? describe : describe.skip;
const FRAME_SIZE = 64;
const SAMPLE_RATE = 48_000;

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

async function decodePcm(filePath: string): Promise<Int16Array> {
  const { stdout } = await execFileAsync(
    FFMPEG_PATH,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      filePath,
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1',
    ],
    {
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    },
  );
  const bytes = stdout as unknown as Buffer;
  expect(bytes.byteLength % 2).toBe(0);
  return new Int16Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
}

function correlation(
  reference: Int16Array,
  referenceStart: number,
  candidate: Int16Array,
  candidateStart: number,
  length: number,
): number {
  let dot = 0;
  let referenceEnergy = 0;
  let candidateEnergy = 0;
  for (let index = 0; index < length; index += 1) {
    const referenceSample = reference[referenceStart + index];
    const candidateSample = candidate[candidateStart + index];
    dot += referenceSample * candidateSample;
    referenceEnergy += referenceSample * referenceSample;
    candidateEnergy += candidateSample * candidateSample;
  }
  const scale = Math.sqrt(referenceEnergy * candidateEnergy);
  return scale === 0 ? 0 : dot / scale;
}

function rms(samples: Int16Array): number {
  let energy = 0;
  for (const sample of samples) {
    energy += sample * sample;
  }
  return Math.sqrt(energy / samples.length);
}

function findAudioAlignment(
  reference: Int16Array,
  referenceStart: number,
  candidate: Int16Array,
  candidateStart: number,
): { lag: number; correlation: number } {
  const windowLength = 4_096;
  const windowCount = 3;
  let bestLag = 0;
  let bestCorrelation = Number.NEGATIVE_INFINITY;
  const scan = (minimumLag: number, maximumLag: number, step: number): void => {
    for (let lag = minimumLag; lag <= maximumLag; lag += step) {
      let value = 0;
      for (let window = 0; window < windowCount; window += 1) {
        const offset = window * SAMPLE_RATE;
        value +=
          correlation(
            reference,
            referenceStart + offset,
            candidate,
            candidateStart + lag + offset,
            windowLength,
          ) / windowCount;
      }
      if (value > bestCorrelation) {
        bestLag = lag;
        bestCorrelation = value;
      }
    }
  };

  scan(-2_048, 2_048, 4);
  const coarseLag = bestLag;
  scan(coarseLag - 3, coarseLag + 3, 1);
  return { lag: bestLag, correlation: bestCorrelation };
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

describeWithRealFFmpeg('assembleLongAudioVideo', () => {
  let root: string;
  let redSegment: string;
  let blueSegment: string;
  let generatedTailSegment: string;
  let sourceAudio: string;
  let plan: LongAudioPlan;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'smo-video-assembly-'));
    redSegment = join(root, 'segment-0.mp4');
    blueSegment = join(root, 'segment-1.mp4');
    generatedTailSegment = join(root, 'generated-tail.mp4');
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
      `color=c=red:s=${FRAME_SIZE}x${FRAME_SIZE}:r=24:d=1`,
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:s=${FRAME_SIZE}x${FRAME_SIZE}:r=24:d=2`,
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[video]',
      '-map',
      '[video]',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      generatedTailSegment,
    ]);
    const toneFrequencies = [
      220, 330, 440, 550, 660, 770, 880, 990, 1_100, 1_320, 1_540, 1_760,
      2_000,
    ];
    const toneInputs = toneFrequencies.flatMap((frequency) => [
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${frequency}:sample_rate=${SAMPLE_RATE}:duration=1`,
    ]);
    const toneLabels = toneFrequencies
      .map((_, index) => `[${index}:a]`)
      .join('');
    await runFfmpeg([
      ...toneInputs,
      '-filter_complex',
      `${toneLabels}concat=n=${toneFrequencies.length}:v=0:a=1[tones]`,
      '-map',
      '[tones]',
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

  test('clones the audio-end frame instead of retaining a generated tail', async () => {
    const outputPath = join(root, 'correct-final-frame.mp4');
    const shortPlan = planAudio({ trimStartMs: 0, durationMs: 1_000 });

    await assembleLongAudioVideo({
      segmentPaths: [generatedTailSegment],
      sourceAudioPath: sourceAudio,
      plan: shortPlan,
      outputPath,
      ffmpegPath: FFMPEG_PATH,
    });

    expectRed(await readPixel(outputPath, 1.5));
    expectRed(await readPixel(outputPath, 2.5));
  }, 30_000);

  test('keeps fractional millisecond timing within one 24fps frame', async () => {
    const outputPath = join(root, 'fractional-duration.mp4');
    const fractionalPlan = planAudio({
      trimStartMs: 250,
      durationMs: 12_000.25,
    });

    await assembleLongAudioVideo({
      segmentPaths: [redSegment, blueSegment],
      sourceAudioPath: sourceAudio,
      plan: fractionalPlan,
      outputPath,
      ffmpegPath: FFMPEG_PATH,
    });

    const result = await probe(outputPath);
    const actualDuration = Number(result.format.duration);
    const plannedDuration = fractionalPlan.finalDurationMs / 1_000;
    expect(Math.abs(actualDuration - plannedDuration)).toBeLessThanOrEqual(
      1 / 24,
    );
  }, 30_000);

  test('preserves the trimmed waveform and appends two seconds of silence', async () => {
    const outputPath = join(root, 'soundtrack.mp4');
    await assembleLongAudioVideo({
      segmentPaths: [redSegment, blueSegment],
      sourceAudioPath: sourceAudio,
      plan,
      outputPath,
      ffmpegPath: FFMPEG_PATH,
    });

    const [reference, decoded] = await Promise.all([
      decodePcm(sourceAudio),
      decodePcm(outputPath),
    ]);
    const trimSamples = (plan.trimStartMs * SAMPLE_RATE) / 1_000;
    const sourceSamples = (plan.sourceDurationMs * SAMPLE_RATE) / 1_000;
    const tailSamples =
      ((plan.finalDurationMs - plan.sourceDurationMs) * SAMPLE_RATE) / 1_000;

    const alignment = findAudioAlignment(
      reference,
      SAMPLE_RATE,
      decoded,
      SAMPLE_RATE - trimSamples,
    );
    expect(alignment.correlation).toBeGreaterThan(0.98);
    expect(Math.abs(alignment.lag)).toBeLessThanOrEqual(1_024);
    const tailStart = sourceSamples + alignment.lag;
    expect(decoded.length).toBeGreaterThanOrEqual(tailStart + tailSamples);

    const skippedReferenceSamples = Math.max(0, -alignment.lag);
    const skippedDecodedSamples = Math.max(0, alignment.lag);
    const comparedSamples = sourceSamples - Math.abs(alignment.lag);
    const activeCorrelation = correlation(
      reference,
      trimSamples + skippedReferenceSamples,
      decoded,
      skippedDecodedSamples,
      comparedSamples,
    );
    expect(activeCorrelation).toBeGreaterThan(0.98);

    const referenceRms = rms(
      reference.subarray(
        trimSamples + skippedReferenceSamples,
        trimSamples + skippedReferenceSamples + comparedSamples,
      ),
    );
    const decodedRms = rms(
      decoded.subarray(
        skippedDecodedSamples,
        skippedDecodedSamples + comparedSamples,
      ),
    );
    expect(decodedRms / referenceRms).toBeGreaterThan(0.8);
    expect(decodedRms / referenceRms).toBeLessThan(1.2);

    const tail = decoded.subarray(tailStart, tailStart + tailSamples);
    expect(rms(tail) / 32_768).toBeLessThan(0.001);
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
    const execute = vi.fn(async (_filePath: string, args: string[]) => {
      const temporaryPath = args.at(-1);
      if (temporaryPath === undefined) {
        throw new Error('FFmpeg output argument is missing');
      }
      await writeFile(temporaryPath, 'partial FFmpeg output');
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

    expect(execute.mock.calls[0][1]).toContain('-xerror');
    await expectNoFile(outputPath);
    expect(
      (await readdir(root)).filter((name) => name.includes('.tmp.')),
    ).toEqual([]);
  });
});

describe('assembleLongAudioVideo cancellation', () => {
  test('passes AbortSignal to FFmpeg and removes partial output after abort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'smo-video-assembly-abort-'));
    try {
      const segment = join(root, 'segment.mp4');
      const sourceAudio = join(root, 'source.wav');
      const outputPath = join(root, 'assembled.mp4');
      await Promise.all([
        writeFile(segment, 'segment'),
        writeFile(sourceAudio, 'audio'),
      ]);
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      let executorActive = 0;
      const execute = vi.fn(async (
        _filePath: string,
        args: string[],
        options: { signal?: AbortSignal },
      ) => {
        executorActive += 1;
        receivedSignal = options.signal;
        await writeFile(args.at(-1)!, 'partial-output');
        return new Promise<{ stdout: string; stderr: string }>((_resolve, reject) => {
          const timer = setTimeout(() => {
            executorActive -= 1;
            reject(new Error('executor did not receive abort'));
          }, 100);
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            executorActive -= 1;
            reject(new Error('executor aborted'));
          }, { once: true });
        });
      });

      const pending = assembleLongAudioVideo(
        {
          segmentPaths: [segment],
          sourceAudioPath: sourceAudio,
          plan: planAudio({ trimStartMs: 0, durationMs: 1_000 }),
          outputPath,
          ffmpegPath: FFMPEG_PATH,
        },
        { execute, signal: controller.signal },
      );
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      controller.abort();
      await expect(pending).rejects.toThrow(/executor aborted|did not receive abort/i);

      expect(receivedSignal).toBe(controller.signal);
      expect(executorActive).toBe(0);
      await expectNoFile(outputPath);
      expect((await readdir(root)).filter((name) => name.includes('.tmp.'))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
