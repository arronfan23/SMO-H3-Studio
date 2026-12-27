import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import sharp from 'sharp';
import type { EnvironmentConfig } from '../../src/shared/environment';
import type { SmoApi } from '../../src/shared/ipc';
import type { ImageModelDefinition, ImageModelId } from '../../src/shared/image-models';
import type { ImageGenerationRequest, Work } from '../../src/shared/types';

const ENABLED = process.env.SMO_REAL_IMAGE_MODELS === '1';
const COMFY_BASE_URL = process.env.SMO_COMFYUI_BASE_URL ?? 'http://127.0.0.1:8188';
const RUNTIME_ROOT = process.env.SMO_COMFYUI_ROOT ??
  'G:\\SMO-H3-Data\\runtime\\ComfyUI_SelfLift_Spark_SM120_CUDA130';
const MODEL_DIRECTORY = process.env.SMO_IMAGE_MODEL_DIRECTORY ??
  'G:\\SMO-H3-Data\\models\\diffusion_models';
const COMFY_OUTPUT_DIRECTORY = process.env.SMO_COMFY_OUTPUT_DIRECTORY ??
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\ComfyUI\\output';
const EVIDENCE_ROOT = process.env.SMO_REAL_IMAGE_EVIDENCE ??
  'G:\\SMO-H3-Verification\\real-image-models';
const CODE_HEAD = process.env.SMO_REAL_IMAGE_CODE_HEAD ?? 'unknown';
const MODEL_TIMEOUT_MS = 4 * 60 * 60_000;
const GENERATION_TIMEOUT_MS = 60 * 60_000;
const TEST_TIMEOUT_MS = 6 * 60 * 60_000;
const REQUIRED_RUNTIME_NODES = [
  'SelfLiftH3Sampler',
  'SelfLiftAvatarH3Sampler',
  'VedaSparseAttention',
  'QwenH3PromptLocal',
  'MiniMaxH3ReferenceToVideo',
];

interface SmoGlobal {
  smo: SmoApi;
}

interface SystemStats {
  devices: Array<{
    name?: string;
    vram_total: number;
    vram_free: number;
  }>;
}

interface ModelVerification {
  modelId: ImageModelId;
  revision: string;
  files: Array<{ path: string; size: number; sha256: string }>;
  workId: string;
  promptId: string;
  workflowVersion: string;
  width: number;
  height: number;
  nonBlank: boolean;
  elapsedMs: number;
  baselineVramMiB: number;
  peakVramMiB: number;
  peakDeltaMiB: number;
  history: unknown;
  outputDeleted: boolean;
  uploadsRemaining: string[];
  queue: unknown;
  healthyAfter: boolean;
  codeHead: string;
  vramSampleCount: number;
  vramSampleErrors: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readJson(path: string): Promise<unknown> {
  const response = await fetch(new URL(path, COMFY_BASE_URL), {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`ComfyUI ${path} returned HTTP ${response.status}`);
  return response.json() as Promise<unknown>;
}

async function systemStats(): Promise<SystemStats> {
  return await readJson('system_stats') as SystemStats;
}

function usedVramMiB(stats: SystemStats): number {
  const device = stats.devices[0];
  if (!device) throw new Error('ComfyUI did not report a CUDA device');
  const used = (device.vram_total - device.vram_free) / (1024 * 1024);
  if (!Number.isFinite(used)) throw new Error('ComfyUI returned invalid VRAM data');
  return used;
}

async function assertHealthyIdleComfy(requiredNodes: string[]): Promise<void> {
  await systemStats();
  const objectInfo = await readJson('object_info') as Record<string, unknown>;
  const missingNodes = requiredNodes.filter((node) => !Object.hasOwn(objectInfo, node));
  if (missingNodes.length > 0) {
    throw new Error(`ComfyUI is missing required nodes: ${missingNodes.join(', ')}`);
  }
  const queue = await readJson('queue') as {
    queue_running: unknown[];
    queue_pending: unknown[];
  };
  if (queue.queue_running.length > 0 || queue.queue_pending.length > 0) {
    throw new Error('ComfyUI must be healthy and idle before real model acceptance');
  }
}

async function closeElectron(app: ElectronApplication): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    try {
      await Promise.race([
        app.close(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            timedOut = true;
            reject(new Error('Electron close timed out'));
          }, 60_000);
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        const child = app.process();
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          let killTimeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              once(child, 'exit'),
              new Promise<never>((_, reject) => {
                killTimeout = setTimeout(
                  () => reject(new Error('Forced Electron cleanup timed out')),
                  15_000,
                );
              }),
            ]);
          } finally {
            if (killTimeout) clearTimeout(killTimeout);
          }
        }
        throw Object.assign(
          new Error('Electron close timed out; forced process cleanup completed'),
          { forced: true },
        );
      }
      throw error;
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function writeRealEnvironment(dataDirectory: string): Promise<void> {
  const now = new Date().toISOString();
  const config: EnvironmentConfig = {
    schemaVersion: 1,
    runtimeId: 'sm120',
    runtimeRoot: RUNTIME_ROOT,
    modelDirectory: MODEL_DIRECTORY,
    outputDirectory: COMFY_OUTPUT_DIRECTORY,
    profile: 'balanced-16gb',
    hardwareFingerprint: {
      gpu: 'NVIDIA GeForce RTX 5080',
      vramGiB: 16,
      ramGiB: 64,
      cudaComputeCapability: '12.0',
    },
    manifestVersion: '1',
    status: 'ready',
    createdAt: now,
    updatedAt: now,
  };
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(
    join(dataDirectory, 'environment.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  );
}

async function readWork(page: Page, workId: string): Promise<Work | null> {
  return page.evaluate((id) => {
    const api = (window as unknown as SmoGlobal).smo;
    return api.works.list().then((works) => works.find((work) => work.id === id) ?? null);
  }, workId);
}

function historyGraph(value: unknown, promptId: string): Record<string, {
  class_type: string;
  inputs: Record<string, unknown>;
}> {
  if (typeof value !== 'object' || value === null) {
    throw new Error('ComfyUI history is not an object');
  }
  const entry = (value as Record<string, unknown>)[promptId];
  if (typeof entry !== 'object' || entry === null || !('prompt' in entry)) {
    throw new Error(`ComfyUI history is missing ${promptId}`);
  }
  const prompt = (entry as { prompt: unknown }).prompt;
  const graph = Array.isArray(prompt) ? prompt[2] : prompt;
  if (typeof graph !== 'object' || graph === null) {
    throw new Error('ComfyUI history prompt has no graph');
  }
  return graph as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
}

async function verifyModel(modelId: ImageModelId, testInfo: TestInfo): Promise<void> {
  const manifest = JSON.parse(await readFile(
    join(process.cwd(), 'resources', 'environment', 'image-models.json'),
    'utf8',
  )) as Record<'krea2-turbo' | 'anima-turbo', ImageModelDefinition>;
  const definition = manifest[modelId as 'krea2-turbo' | 'anima-turbo'];
  await assertHealthyIdleComfy([
    ...REQUIRED_RUNTIME_NODES,
    ...definition.requiredNodes,
  ]);
  const root = await mkdtemp(join(tmpdir(), `smo-real-${modelId}-`));
  const dataDirectory = join(root, 'data');
  const userDataDirectory = join(root, 'user');
  const uploadsDirectory = join(dataDirectory, 'uploads');
  const evidenceDirectory = join(EVIDENCE_ROOT, `${modelId}-${Date.now()}`);
  await Promise.all([
    mkdir(userDataDirectory, { recursive: true }),
    mkdir(evidenceDirectory, { recursive: true }),
    writeRealEnvironment(dataDirectory),
  ]);

  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  let work: Work | null = null;
  let completed = false;
  let failure: unknown;
  let downloadProgressTimer: ReturnType<typeof setInterval> | undefined;
  let vramTimer: ReturnType<typeof setInterval> | undefined;

  try {
    app = await electron.launch({
      args: [
        join(process.cwd(), 'dist/main/index.js'),
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--user-data-dir',
        userDataDirectory,
      ],
      env: {
        ...process.env,
        SMO_DATA_DIRECTORY: dataDirectory,
        SMO_OUTPUT_DIRECTORY: COMFY_OUTPUT_DIRECTORY,
        SMO_COMFYUI_BASE_URL: COMFY_BASE_URL,
        SMO_COMFYUI_ROOT: RUNTIME_ROOT,
      },
    });
    page = await app.firstWindow();
    await expect(page).toHaveTitle('SMO.H3 Studio');
    await page.click('#studio-image-button');
    const imagePanel = page.locator('#image-main-panel');
    await expect(imagePanel).toBeVisible({ timeout: 240_000 });
    await imagePanel.getByLabel('当前模型').selectOption(modelId);
    await expect(imagePanel.getByLabel('当前模型')).toHaveValue(modelId);

    const installButton = imagePanel.getByRole('button', {
      name: '下载并安装', exact: true,
    });
    await expect(installButton.or(page.locator('.image-model-ready'))).toBeVisible({
      timeout: 30_000,
    });
    if (await installButton.count() > 0) {
      console.log(`[real-image] ${modelId} clicking install, disabled=${await installButton.isDisabled()}`);
      await installButton.click();
      console.log(`[real-image] ${modelId} install clicked`);
    }
    await page.waitForTimeout(1_000);
    console.log(`[real-image] ${modelId} state after click`, await page.evaluate((id) =>
      (window as unknown as SmoGlobal).smo.imageModels.getState(id as ImageModelId),
    modelId));
    console.log(`[real-image] ${modelId} install alert`, await imagePanel.locator(
      '.image-model-download [role="alert"]',
    ).textContent().catch(() => null));
    downloadProgressTimer = setInterval(() => {
      void page!.evaluate((id) =>
        (window as unknown as SmoGlobal).smo.imageModels.getState(id as ImageModelId),
      modelId).then((state) => {
        console.log(`[real-image] ${modelId} ${state.status} ${state.downloadedBytes}/${state.totalBytes} ${state.currentFile ?? ''} ${state.error ?? ''}`);
      }).catch(() => undefined);
    }, 60_000);

    await expect.poll(async () => {
      const state = await page!.evaluate((id) =>
        (window as unknown as SmoGlobal).smo.imageModels.getState(id as ImageModelId),
      modelId);
      if (state.status === 'failed') throw new Error(state.error ?? `${modelId} install failed`);
      return state.status;
    }, { timeout: MODEL_TIMEOUT_MS, intervals: [2_000, 5_000, 15_000] }).toBe('ready');
    if (downloadProgressTimer) clearInterval(downloadProgressTimer);
    downloadProgressTimer = undefined;
    await page.click('#studio-image-button');
    await expect(imagePanel).toBeVisible();
    await imagePanel.getByLabel('当前模型').selectOption(modelId);
    await expect(imagePanel.getByLabel('当前模型')).toHaveValue(modelId);
    await expect(page.locator('.image-model-ready')).toContainText(definition.displayName, {
      timeout: 30_000,
    });

    const modelRoot = dirname(MODEL_DIRECTORY);
    const verifiedFiles: ModelVerification['files'] = [];
    for (const file of definition.files) {
      const path = join(modelRoot, ...file.path.split('/'));
      const details = await stat(path);
      expect(details.isFile()).toBe(true);
      expect(details.size).toBe(file.size);
      expect(await sha256(path)).toBe(file.sha256);
      verifiedFiles.push({ path: file.path, size: details.size, sha256: file.sha256 });
    }

    const baselineVramMiB = usedVramMiB(await systemStats());
    let peakVramMiB = baselineVramMiB;
    let generationVramSampleCount = 0;
    const vramSampleErrors: string[] = [];
    let vramReadPromise: Promise<void> | null = null;
    const sampleVram = async (): Promise<void> => {
      try {
        const current = usedVramMiB(await systemStats());
        generationVramSampleCount += 1;
        peakVramMiB = Math.max(peakVramMiB, current);
      } catch (error) {
        vramSampleErrors.push(errorMessage(error));
      }
    };
    const scheduleVramRead = (): void => {
      if (vramReadPromise) return;
      const pending = sampleVram().finally(() => {
        if (vramReadPromise === pending) vramReadPromise = null;
      });
      vramReadPromise = pending;
    };

    await assertHealthyIdleComfy([
      ...REQUIRED_RUNTIME_NODES,
      ...definition.requiredNodes,
    ]);
    const startedAt = Date.now();
    scheduleVramRead();
    vramTimer = setInterval(scheduleVramRead, 250);
    const request: ImageGenerationRequest = {
      mode: 'image',
      modelId,
      prompt: modelId === 'anima-turbo'
        ? 'masterpiece, best quality, safe, a small red cube beside a blue sphere, clean studio lighting, white background'
        : 'A small red cube beside a blue sphere, clean studio lighting, white background, product photography',
      width: 512,
      height: 512,
      seed: 20261217,
      steps: 8,
      batchCount: 1,
      seedMode: 'increment',
      referenceImagePaths: [],
    };
    const { id: workId } = await page.evaluate((generationRequest) =>
      (window as unknown as SmoGlobal).smo.jobs.start(generationRequest),
    request);
    await expect.poll(async () => {
      work = await readWork(page!, workId);
      if (work?.status === 'failed') throw new Error(work.error ?? `${modelId} generation failed`);
      return work?.status;
    }, { timeout: GENERATION_TIMEOUT_MS, intervals: [1_000, 5_000, 15_000] }).toBe('done');
    if (vramTimer) clearInterval(vramTimer);
    vramTimer = undefined;
    await vramReadPromise;
    expect(generationVramSampleCount).toBeGreaterThan(0);
    expect(Number.isFinite(peakVramMiB)).toBe(true);
    const elapsedMs = Date.now() - startedAt;
    work = await readWork(page, workId);
    expect(work?.outputPath).toBeTruthy();
    expect(work?.promptId).toBeTruthy();
    expect(work?.metadata).toMatchObject({
      modelId,
      workflowVersion: definition.workflowFile,
      batchIndex: 1,
      batchTotal: 1,
    });
    const outputPath = work!.outputPath!;
    const promptId = work!.promptId!;
    const image = sharp(outputPath);
    expect(await image.metadata()).toMatchObject({ width: 512, height: 512, format: 'png' });
    const stats = await image.stats();
    const nonBlank = Math.max(...stats.channels.map((channel) => channel.stdev)) > 5;
    expect(nonBlank).toBe(true);
    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const resultImage = page.getByRole('img', { name: `作品图像 ${workId}` });
    await expect(resultImage).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => resultImage.evaluate(
      (element) => (element as HTMLImageElement).naturalWidth,
    )).toBe(512);

    const historyValue = await readJson(`history/${encodeURIComponent(promptId)}`);
    const graph = historyGraph(historyValue, promptId);
    if (modelId === 'krea2-turbo') {
      expect(graph['10'].inputs.unet_name).toBe(basename(definition.files[0].path));
      expect(graph['11'].inputs).toMatchObject({
        clip_name: basename(definition.files[1].path),
        type: 'krea2',
      });
      expect(graph['12'].inputs.vae_name).toBe(basename(definition.files[2].path));
      expect(graph['3'].inputs).toMatchObject({ seed: 20261217, steps: 8 });
      expect(graph['5'].inputs).toMatchObject({ width: 512, height: 512, batch_size: 1 });
      expect(graph['14'].class_type).toBe('SaveImageAdvanced');
    } else {
      expect(graph['78'].inputs.unet_name).toBe(basename(definition.files[0].path));
      expect(graph['71'].inputs).toMatchObject({
        clip_name: basename(definition.files[1].path),
        type: 'stable_diffusion',
      });
      expect(graph['72'].inputs.vae_name).toBe(basename(definition.files[2].path));
      expect(graph['76'].inputs).toMatchObject({ seed: 20261217, steps: 8 });
      expect(graph['74'].inputs).toMatchObject({ width: 512, height: 512, batch_size: 1 });
      expect(graph['79'].class_type).toBe('SaveImageAdvanced');
    }

    await page.evaluate((id) => (window as unknown as SmoGlobal).smo.works.delete(id), workId);
    const deletedOutput = await stat(outputPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    expect(deletedOutput).toBeNull();
    const uploadsRemaining = await readdir(uploadsDirectory).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
      throw error;
    });
    expect(uploadsRemaining).toEqual([]);
    await closeElectron(app);
    app = undefined;
    const queue = await readJson('queue') as {
      queue_running: unknown[];
      queue_pending: unknown[];
    };
    expect(queue.queue_running).toEqual([]);
    expect(queue.queue_pending).toEqual([]);
    expect((await systemStats()).devices.length).toBeGreaterThan(0);

    const evidence: ModelVerification = {
      modelId,
      revision: definition.revision,
      files: verifiedFiles,
      workId,
      promptId,
      workflowVersion: definition.workflowFile,
      width: 512,
      height: 512,
      nonBlank,
      elapsedMs,
      baselineVramMiB,
      peakVramMiB,
      peakDeltaMiB: peakVramMiB - baselineVramMiB,
      history: historyValue,
      outputDeleted: true,
      uploadsRemaining,
      queue,
      healthyAfter: true,
      codeHead: CODE_HEAD,
      vramSampleCount: generationVramSampleCount,
      vramSampleErrors,
    };
    const evidencePath = join(evidenceDirectory, 'result.json');
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    await testInfo.attach(`${modelId}-result`, {
      path: evidencePath,
      contentType: 'application/json',
    });
    completed = true;
    console.log(`[real-image] ${modelId} PASS ${JSON.stringify({
      elapsedMs,
      baselineVramMiB,
      peakVramMiB,
      evidencePath,
    })}`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (downloadProgressTimer) clearInterval(downloadProgressTimer);
    if (vramTimer) clearInterval(vramTimer);
    let closeFailure: unknown;
    let closeForced = false;
    if (app && app.process().exitCode === null && app.process().signalCode === null) {
      try {
        await closeElectron(app);
      } catch (error) {
        closeFailure = error;
        closeForced = (error as { forced?: boolean }).forced === true;
        console.error(`[real-image] ${modelId} Electron close failed`, error);
      }
    }
    if (!completed) {
      const outputDeleted = work?.outputPath
        ? await stat(work.outputPath).then(() => false).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
            return null;
          })
        : null;
      let evidenceCopyError: string | null = null;
      try {
        await cp(root, join(evidenceDirectory, 'app-data'), { recursive: true });
      } catch (error) {
        evidenceCopyError = errorMessage(error);
      }
      const failureEvidence = {
        modelId,
        error: errorMessage(failure),
        closeError: closeFailure === undefined ? null : errorMessage(closeFailure),
        closeForced,
        workId: work?.id ?? null,
        outputPath: work?.outputPath ?? null,
        outputDeleted,
        evidenceCopyError,
        codeHead: CODE_HEAD,
      };
      await writeFile(
        join(evidenceDirectory, 'failure.json'),
        `${JSON.stringify(failureEvidence, null, 2)}\n`,
        'utf8',
      );
      if (work?.outputPath && outputDeleted === false) {
        console.error(`[real-image] ${modelId} failed; output retained at ${work.outputPath}`);
      } else {
        console.error(`[real-image] ${modelId} failed; no retained output file`);
      }
    }
    await rm(root, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`[real-image] ${modelId} temporary cleanup failed`, error);
    });
  }
}

test.skip(!ENABLED, 'Set SMO_REAL_IMAGE_MODELS=1 after explicit download approval.');

test('real Krea 2 Turbo download and 512px generation', async ({}, testInfo) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  await verifyModel('krea2-turbo', testInfo);
});

test('real Anima Turbo download and 512px generation', async ({}, testInfo) => {
  test.setTimeout(TEST_TIMEOUT_MS);
  await verifyModel('anima-turbo', testInfo);
});
