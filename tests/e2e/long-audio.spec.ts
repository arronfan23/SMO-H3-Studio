import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import packageManifest from '../../package.json' with { type: 'json' };
import { startComfyMock } from '../fixtures/mock-comfy';
import { startLlmMock } from '../fixtures/mock-llm';
import { writeReadyEnvironment } from '../fixtures/ready-environment';
import { seedAvatar } from '../fixtures/seed-avatar';
import { DEFAULT_MODEL_DIRECTORY } from '../../src/shared/generation-options';
import type { SmoApi } from '../../src/shared/ipc';
import type { ComfyExecutionUpdate, ComfyProgress } from '../../src/main/comfy';
import { audioFrameExpression, planAudio } from '../../src/main/long-audio-plan';

const __dirname = dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const TEST_LLM_API_KEY = 'smo-long-audio-e2e-key';
const AVATAR_NAME = 'Long Audio E2E Avatar';
const FFMPEG_PATH =
  process.env.SMO_FFMPEG_PATH ??
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';
const FFPROBE_PATH =
  process.env.SMO_FFPROBE_PATH ??
  FFMPEG_PATH.replace(/ffmpeg\.exe$/i, 'ffprobe.exe');
const SAMPLE_RATE = 48_000;

type WorkflowGraph = Record<
  string,
  { inputs: Record<string, unknown> }
>;

interface FfprobeStream {
  codec_type: string;
  codec_name?: string;
  duration?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
}

interface FfprobeInfo {
  streams: FfprobeStream[];
  format: { duration?: string };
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

async function createTestMedia(directory: string): Promise<{
  imagePath: string;
  audioPath: string;
}> {
  const imagePath = join(directory, 'avatar.png');
  const audioPath = join(directory, 'voice.wav');
  await Promise.all([
    execFileAsync(FFMPEG_PATH, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=400x800:rate=1',
      '-vframes',
      '1',
      imagePath,
    ]),
    execFileAsync(FFMPEG_PATH, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=1000:duration=36',
      '-c:a',
      'pcm_s16le',
      audioPath,
    ]),
  ]);
  return { imagePath, audioPath };
}

async function createServiceProbeEntry(): Promise<string> {
  const sourcePath = join(__dirname, '../../dist/main/index.js');
  const source = await readFile(sourcePath, 'utf8');
  const needle = 'const services = await bootstrapApplication(';
  if (!source.includes(needle)) {
    throw new Error('Could not locate the application services bootstrap in the test build');
  }
  const probePath = join(
    __dirname,
    `../../dist/main/long-audio-probe-${process.pid}.js`,
  );
  await writeFile(
    probePath,
    source.replace(
      needle,
      'const services = process.__smoLongAudioE2eServices = await bootstrapApplication(',
    ),
    'utf8',
  );
  return probePath;
}

async function installProgressGates(app: ElectronApplication): Promise<void> {
  await expect.poll(() =>
    app.evaluate(() => Object.hasOwn(process, '__smoLongAudioE2eServices')),
  ).toBe(true);
  await app.evaluate(() => {
    type WaitForCompletion = (
      promptId: string,
      onProgress?: (progress: ComfyProgress) => void,
      onUpdate?: (update: ComfyExecutionUpdate) => void,
    ) => Promise<void>;
    interface ProgressGate {
      promptId: string;
      held: boolean;
      promise: Promise<void>;
      release: () => void;
    }
    const probeGlobal = process as unknown as {
      __smoLongAudioE2eServices?: {
        comfy: { waitForCompletion: WaitForCompletion };
      };
      __smoLongAudioE2eGates?: ProgressGate[];
    };
    const services = probeGlobal.__smoLongAudioE2eServices;
    if (!services) {
      throw new Error('Long-audio E2E service probe is unavailable');
    }
    const gates = probeGlobal.__smoLongAudioE2eGates ??= [];
    const originalWait = services.comfy.waitForCompletion.bind(services.comfy);
    services.comfy.waitForCompletion = async (
      promptId,
      onProgress,
      onUpdate,
    ) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const gate: ProgressGate = { promptId, held: false, promise, release };
      gates.push(gate);
      let held = false;
      const completion = originalWait(
        promptId,
        (progress) => {
          if (held || progress.value !== 12 || progress.max !== 24) {
            return;
          }
          held = true;
          gate.held = true;
          onProgress?.(progress);
        },
        (update) => {
          if (!held) onUpdate?.(update);
        },
      );
      await completion;
      await promise;
    };
  });
}

async function releaseProgressGate(
  app: ElectronApplication,
  index: number,
): Promise<void> {
  await app.evaluate((_electron, gateIndex) => {
    const gate = (process as unknown as {
      __smoLongAudioE2eGates?: Array<{
        held: boolean;
        release: () => void;
      }>;
    }).__smoLongAudioE2eGates?.[gateIndex];
    if (!gate?.held) {
      throw new Error(`Long-audio progress gate ${gateIndex} is not held`);
    }
    gate.release();
  }, index);
}

async function releaseAllProgressGates(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => {
    const probeGlobal = process as unknown as {
      __smoLongAudioE2eGates?: Array<{ release: () => void }>;
    };
    for (const gate of probeGlobal.__smoLongAudioE2eGates ?? []) {
      gate.release();
    }
  }).catch(() => undefined);
}

async function saveLlmProfile(page: Page, baseUrl: string): Promise<void> {
  await page.click('nav[aria-label="主导航"] button:has-text("设置")');
  await expect(page.locator('#llm-base-url')).toBeVisible();
  await page.fill('#llm-base-url', `${baseUrl}/v1`);
  await page.fill('#llm-model', 'model-a');
  await page.fill('#llm-api-key', TEST_LLM_API_KEY);
  await page.click('#llm-save-profile');
  await expect(page.locator('h3:has-text("已配置 LLM")')).toBeVisible();
  await expect(page.locator('#llm-api-key')).toHaveValue('');
}

async function waitForStableStatus(
  page: Page,
  jobId: string,
): Promise<void> {
  await expect.poll(() =>
    page.evaluate((id) => {
      const code = Array.from(document.querySelectorAll('code')).find(
        (candidate) => candidate.textContent === id,
      );
      const container = code?.closest(
        'section[aria-label="任务状态"], article.work-item',
      );
      return container?.querySelector('.status-badge')?.textContent ?? null;
    }, jobId),
  ).toContain('已完成');
}

async function waitForVideoReadyByJobId(
  page: Page,
  jobId: string,
): Promise<void> {
  const selector = `video[aria-label="作品视频 ${jobId}"]`;
  await page.waitForFunction(
    (videoSelector) => {
      const video = document.querySelector(videoSelector) as HTMLVideoElement | null;
      return (
        video !== null &&
        video.readyState >= 1 &&
        Number.isFinite(video.duration) &&
        video.duration > 0
      );
    },
    selector,
    { timeout: 15_000 },
  );
}

test('plans 400 seconds as 34 segments without running inference', () => {
  const plan = planAudio({ trimStartMs: 0, durationMs: 400_000 });

  expect(plan.segmentCount).toBe(34);
  expect(plan.segments).toHaveLength(34);
  expect(plan.finalDurationMs).toBe(402_000);
  expect(plan.segments.at(-1)).toEqual({
    index: 33,
    startMs: 396_000,
    durationMs: 4_000,
    tailMs: 2_000,
  });
});

test('36-second audio generates three ordered segments and one playable 38-second work', async ({}, testInfo) => {
  test.setTimeout(180_000);
  let app: ElectronApplication | undefined;
  let tempDirectory: string | undefined;
  let probeEntry: string | undefined;
  let llmMock: Awaited<ReturnType<typeof startLlmMock>> | undefined;
  let comfyMock: Awaited<ReturnType<typeof startComfyMock>> | undefined;

  try {
    tempDirectory = await mkdtemp(join(tmpdir(), 'smo-long-audio-e2e-'));
    const root = tempDirectory;
    const mediaDirectory = join(root, 'media');
    const dataDirectory = join(root, 'data');
    const outputDirectory = join(root, 'output');
    const userDataDir = join(root, 'user');
    await Promise.all([
      mkdir(mediaDirectory, { recursive: true }),
      mkdir(dataDirectory, { recursive: true }),
      mkdir(outputDirectory, { recursive: true }),
      mkdir(userDataDir, { recursive: true }),
    ]);
    await writeReadyEnvironment({
      dataDirectory,
      installRoot: join(root, 'environment'),
      modelDirectory: DEFAULT_MODEL_DIRECTORY,
      outputDirectory,
    });
    const media = await createTestMedia(mediaDirectory);
    await seedAvatar({
      dataDirectory,
      outputDirectory,
      name: AVATAR_NAME,
      photoPath: media.imagePath,
    });

    llmMock = await startLlmMock();
    comfyMock = await startComfyMock({
      outputDirectory,
      ffmpegPath: FFMPEG_PATH,
    });
    probeEntry = await createServiceProbeEntry();
    app = await electron.launch({
      args: [
        probeEntry,
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--user-data-dir',
        userDataDir,
      ],
      env: {
        ...process.env,
        npm_package_version: packageManifest.version,
        SMO_DATA_DIRECTORY: dataDirectory,
        SMO_OUTPUT_DIRECTORY: outputDirectory,
        SMO_COMFYUI_BASE_URL: comfyMock.baseUrl,
        SMO_TEST_FILE_DIALOG: JSON.stringify([media.audioPath]),
        SMO_FFMPEG_PATH: FFMPEG_PATH,
        SMO_FFPROBE_PATH: FFPROBE_PATH,
      },
    });
    const page = await app.firstWindow();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await expect(page).toHaveTitle('SMO.H3 Studio');
    await installProgressGates(app);
    await page.evaluate(async () => {
      const api = (window as unknown as { smo: SmoApi }).smo;
      window.localStorage.setItem(
        'smo-h3-studio:seen-version',
        await api.app.getVersion(),
      );
    });
    await page.reload();

    await saveLlmProfile(page, llmMock.baseUrl);
    const parent = page.locator('#studio-nav-button');
    if (await parent.getAttribute('aria-expanded') !== 'true') {
      await parent.click();
    }
    await page.locator('#studio-video-button').click();
    await page.click('#audio-mode-tab');
    await expect(
      page.locator(`.person-preview h2:has-text("${AVATAR_NAME}")`),
    ).toBeVisible();
    await page.click('#audio-mode-panel button:has-text("选择音频")');
    await expect(page.locator('.audio-file')).toContainText('voice.wav');
    const selectedAudio = page.locator('audio[aria-label="所选音频"]');
    await expect(selectedAudio).toBeVisible();
    await expect.poll(() =>
      selectedAudio.evaluate((element) => (element as HTMLAudioElement).duration),
    ).toBeCloseTo(36, 1);
    await expect(page.locator('#audio-duration')).toHaveValue('36');
    await expect(page.getByText(
      '将自动分 3 段生成，最终总时长 38.00 秒（含 2 秒定格）',
      { exact: true },
    )).toBeVisible();
    await page.fill('#audio-prompt', 'A calm presenter speaks with natural lip movement.');
    await page.click('#audio-mode-panel button:has-text("AI 润色")');
    await expect(page.locator('#audio-polished-text')).toBeVisible({ timeout: 30_000 });
    expect(llmMock.requests.some((request) =>
      request.method === 'POST' && request.url === '/v1/chat/completions',
    )).toBe(true);

    await page.click('#audio-mode-panel button:has-text("生成视频")');
    const jobLocator = page.locator(
      '#audio-mode-panel section[aria-label="任务状态"]:visible code',
    );
    await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
    const jobId = (await jobLocator.textContent())!;
    const status = page.locator(
      '#audio-mode-panel section[aria-label="任务状态"]:visible',
    );
    const progressBar = status.getByRole('progressbar', {
      name: `生成进度 ${jobId}`,
    });

    for (const [index, expectedPercent] of [17, 50, 83].entries()) {
      await expect.poll(() =>
        page.evaluate(async (id) => {
          const works = await (window as unknown as { smo: SmoApi }).smo.works.list();
          const work = works.find((candidate) => candidate.id === id);
          return {
            workCount: works.length,
            phase: work?.metadata?.longAudio?.phase ?? null,
            currentSegment: work?.metadata?.longAudio?.currentSegment ?? null,
            progress: work?.metadata?.progress ?? null,
          };
        }, jobId),
      ).toEqual({
        workCount: 1,
        phase: 'sampling',
        currentSegment: index,
        progress: { value: index + 0.5, max: 3 },
      });
      await expect(status.locator('.work-progress-detail'))
        .toContainText(`第${index + 1}/3段`);
      await expect(status.locator('.work-progress-detail'))
        .toContainText('正在采样生成');
      await expect(progressBar).toHaveAttribute(
        'aria-valuenow',
        String(expectedPercent),
      );
      await releaseProgressGate(app, index);
    }

    await waitForStableStatus(page, jobId);
    expect(comfyMock.submittedPromptIds).toHaveLength(3);
    const graphs = comfyMock.submittedPrompts.map(
      (submitted) => submitted.prompt as WorkflowGraph,
    );
    expect(graphs.map((graph) => ({
      start: graph['85'].inputs.start_index,
      duration: graph['85'].inputs.duration,
      expression: graph['71'].inputs.expression,
      prefix: graph['65'].inputs.filename_prefix,
    }))).toEqual([
      {
        start: 0,
        duration: 12,
        expression: audioFrameExpression(false),
        prefix: `SMO-H3/${jobId}/segments/segment-0`,
      },
      {
        start: 12,
        duration: 12,
        expression: audioFrameExpression(false),
        prefix: `SMO-H3/${jobId}/segments/segment-1`,
      },
      {
        start: 24,
        duration: 12,
        expression: audioFrameExpression(true),
        prefix: `SMO-H3/${jobId}/segments/segment-2`,
      },
    ]);
    expect(graphs[0]['71'].inputs.expression).not.toMatch(/\+ 48$/);
    expect(graphs[1]['71'].inputs.expression).not.toMatch(/\+ 48$/);
    expect(graphs[2]['71'].inputs.expression).toMatch(/\+ 48$/);

    const works = await page.evaluate(async () =>
      (window as unknown as { smo: SmoApi }).smo.works.list(),
    );
    expect(works).toHaveLength(1);
    const finished = works[0];
    expect(finished).toMatchObject({
      id: jobId,
      mode: 'audio',
      status: 'done',
      outputPath: join(outputDirectory, 'SMO-H3', jobId, 'final.mp4'),
    });
    expect(finished.metadata?.longAudio).toMatchObject({
      currentSegment: null,
      phase: 'done',
      plan: { segmentCount: 3, sourceDurationMs: 36_000, finalDurationMs: 38_000 },
      assembly: { status: 'done', outputPath: finished.outputPath, error: null },
    });
    expect(finished.metadata?.longAudio?.segments.map((segment) => ({
      index: segment.index,
      start: segment.start,
      duration: segment.duration,
      tail: segment.tail,
      status: segment.status,
      promptId: segment.promptId,
    }))).toEqual([
      { index: 0, start: 0, duration: 12_000, tail: 0, status: 'done', promptId: comfyMock.submittedPromptIds[0] },
      { index: 1, start: 12_000, duration: 12_000, tail: 0, status: 'done', promptId: comfyMock.submittedPromptIds[1] },
      { index: 2, start: 24_000, duration: 12_000, tail: 2_000, status: 'done', promptId: comfyMock.submittedPromptIds[2] },
    ]);
    expect(finished.metadata?.progress).toEqual({ value: 3, max: 3 });
    expect(existsSync(finished.outputPath!)).toBe(true);
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);

    for (const [index, expectedFrames] of [294, 294, 345].entries()) {
      const segmentPath =
        finished.metadata?.longAudio?.segments[index].outputPath;
      expect(typeof segmentPath).toBe('string');
      const { stdout } = await execFileAsync(FFPROBE_PATH, [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,nb_frames:format=duration',
        '-of',
        'json',
        segmentPath!,
      ]);
      const probe = JSON.parse(stdout) as FfprobeInfo;
      const video = probe.streams.find((stream) => stream.codec_type === 'video');
      expect(Number(video?.nb_frames)).toBe(expectedFrames);
      expect(Number(probe.format.duration)).toBeCloseTo(expectedFrames / 24, 6);
    }

    const { stdout } = await execFileAsync(FFPROBE_PATH, [
      '-v',
      'error',
      '-show_entries',
      'stream=index,codec_type,codec_name,duration,r_frame_rate,avg_frame_rate,nb_frames:format=duration,size',
      '-of',
      'json',
      finished.outputPath!,
    ]);
    const probe = JSON.parse(stdout) as FfprobeInfo;
    const ffprobePath = testInfo.outputPath('long-audio-final.ffprobe.json');
    await writeFile(ffprobePath, `${JSON.stringify(probe, null, 2)}\n`, 'utf8');
    const videoStreams = probe.streams.filter((stream) => stream.codec_type === 'video');
    const audioStreams = probe.streams.filter((stream) => stream.codec_type === 'audio');
    expect(videoStreams).toHaveLength(1);
    expect(audioStreams).toHaveLength(1);
    expect(videoStreams[0].r_frame_rate).toBe('24/1');
    expect(videoStreams[0].avg_frame_rate).toBe('24/1');
    expect(Number(videoStreams[0].nb_frames)).toBe(38 * 24);
    for (const duration of [
      probe.format.duration,
      videoStreams[0].duration,
      audioStreams[0].duration,
    ]) {
      expect(Number(duration)).toBeCloseTo(38, 1);
    }

    const [reference, decoded] = await Promise.all([
      decodePcm(media.audioPath),
      decodePcm(finished.outputPath!),
    ]);
    const sourceSamples = 36 * SAMPLE_RATE;
    const tailSamples = 2 * SAMPLE_RATE;
    const alignment = findAudioAlignment(
      reference,
      SAMPLE_RATE,
      decoded,
      SAMPLE_RATE,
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
      skippedReferenceSamples,
      decoded,
      skippedDecodedSamples,
      comparedSamples,
    );
    expect(activeCorrelation).toBeGreaterThan(0.98);

    const referenceRms = rms(
      reference.subarray(
        skippedReferenceSamples,
        skippedReferenceSamples + comparedSamples,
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

    const inlinePreview = page.locator('video[aria-label="生成视频结果"]');
    await expect(inlinePreview).toBeVisible();
    await expect.poll(() =>
      inlinePreview.evaluate((element) => (element as HTMLVideoElement).duration),
    ).toBeCloseTo(38, 1);

    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setZoomFactor(1);
      window.setContentSize(1280, 820);
    });
    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    await expect(page.locator('.works-list article')).toHaveCount(1);
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    const workVideo = work.locator('video');
    await expect(workVideo).toBeVisible();
    await waitForVideoReadyByJobId(page, jobId);
    await expect.poll(() =>
      workVideo.evaluate((element) => (element as HTMLVideoElement).duration),
    ).toBeCloseTo(38, 1);
    await workVideo.evaluate((element) => {
      const video = element as HTMLVideoElement;
      video.pause();
      video.currentTime = 1;
    });
    await page.waitForFunction((id) => {
      const video = document.querySelector(
        `video[aria-label="作品视频 ${id}"]`,
      ) as HTMLVideoElement | null;
      return (
        video !== null &&
        !video.seeking &&
        video.readyState >= 2 &&
        video.currentTime >= 0.9 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      );
    }, jobId);
    const screenshotPath = testInfo.outputPath('long-audio-final.png');
    await workVideo.screenshot({ path: screenshotPath });
    expect((await stat(screenshotPath)).size).toBeGreaterThan(1000);
    const screenshot = sharp(screenshotPath);
    const { width = 0, height = 0 } = await screenshot.metadata();
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    const videoContentStats = await screenshot
      .extract({
        left: Math.floor(width * 0.2),
        top: Math.floor(height * 0.05),
        width: Math.floor(width * 0.6),
        height: Math.floor(height * 0.75),
      })
      .stats();
    expect(Math.max(...videoContentStats.channels.map((channel) => channel.stdev)))
      .toBeGreaterThan(20);
    await testInfo.attach('long-audio-final.png', {
      path: screenshotPath,
      contentType: 'image/png',
    });
    await testInfo.attach('long-audio-final.ffprobe.json', {
      path: ffprobePath,
      contentType: 'application/json',
    });
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    try {
      if (app) {
        await releaseAllProgressGates(app);
        await app.close();
      }
    } finally {
      try {
        await Promise.all([
          llmMock?.close(),
          comfyMock?.close(),
        ]);
      } finally {
        try {
          if (probeEntry) {
            await rm(probeEntry, { force: true });
          }
        } finally {
          if (tempDirectory) {
            await rm(tempDirectory, { recursive: true, force: true });
          }
        }
      }
    }
  }
});
