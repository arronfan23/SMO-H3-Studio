import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import packageManifest from '../../package.json' with { type: 'json' };
import { startComfyMock } from '../fixtures/mock-comfy';
import { startLlmMock } from '../fixtures/mock-llm';
import { writeReadyEnvironment } from '../fixtures/ready-environment';
import { DEFAULT_MODEL_DIRECTORY } from '../../src/shared/generation-options';
import type { Work } from '../../src/shared/types';
import { Store } from '../../src/main/store';
import { convertAudio } from '../../src/main/audio-converter';

const __dirname = dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const TEST_LLM_API_KEY = 'smo-e2e-test-key';

interface SmoGlobal {
  smo: {
    works: {
      list: () => Promise<Work[]>;
    };
  };
}

type ComfyGraph = Record<
  string,
  { class_type: string; inputs: Record<string, unknown> }
>;

interface MultiModelImageProbeSnapshot {
  installRequests: string[];
  revealRequests: Array<string | null>;
  submissions: Array<{
    workId: string;
    promptId: string;
    activeJobsAtSubmit: number;
    activeWaitsAtSubmit: number;
  }>;
  completionOrder: string[];
  maxActiveWaits: number;
}

const FFMPEG_PATH =
  process.env.SMO_FFMPEG_PATH ??
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';

async function createTestMedia(directory: string): Promise<{
  imagePath: string;
  audioPath: string;
}> {
  const imagePath = join(directory, 'avatar.png');
  const audioPath = join(directory, 'voice.mp3');
  await execFileAsync(FFMPEG_PATH, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=1:size=400x800:rate=1',
    '-vframes',
    '1',
    imagePath,
  ]);
  await execFileAsync(FFMPEG_PATH, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:duration=8',
    audioPath,
  ]);
  return { imagePath, audioPath };
}

interface LaunchAppOptions {
  dataDirectory: string;
  outputDirectory: string;
  userDataDir: string;
  comfyBaseUrl: string;
  fileDialogPaths: string[];
  appPath?: string;
}

async function launchApp(options: LaunchAppOptions): Promise<ElectronApplication> {
  const appPath = options.appPath ?? join(__dirname, '../../dist/main/index.js');
  return electron.launch({
    args: [
      appPath,
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--user-data-dir',
      options.userDataDir,
    ],
    env: {
      ...process.env,
      // Exercise the current release through the real app:getVersion IPC.
      npm_package_version: packageManifest.version,
      SMO_DATA_DIRECTORY: options.dataDirectory,
      SMO_OUTPUT_DIRECTORY: options.outputDirectory,
      SMO_COMFYUI_BASE_URL: options.comfyBaseUrl,
      SMO_TEST_FILE_DIALOG: JSON.stringify(options.fileDialogPaths),
      SMO_FFMPEG_PATH: FFMPEG_PATH,
    },
  });
}

async function createImageServiceProbeEntry(): Promise<string> {
  const sourcePath = join(__dirname, '../../dist/main/index.js');
  const source = await readFile(sourcePath, 'utf8');
  const needle = 'const services = await bootstrapApplication(';
  if (!source.includes(needle)) {
    throw new Error('Could not locate the application services bootstrap in the test build');
  }
  const probePath = join(
    __dirname,
    `../../dist/main/image-service-probe-${process.pid}.js`,
  );
  await writeFile(
    probePath,
    source.replace(
      needle,
      'const services = process.__smoImageE2eServices = await bootstrapApplication(',
    ),
    'utf8',
  );
  return probePath;
}

async function installImageBackendProbe(
  app: ElectronApplication,
  options: { outputDirectory: string; pngBase64: string },
): Promise<void> {
  await expect.poll(() =>
    app.evaluate(() => Object.hasOwn(process, '__smoImageE2eServices')),
  ).toBe(true);
  await app.evaluate(async (_electron, { outputDirectory, pngBase64 }) => {
    type Graph = Record<string, { inputs: Record<string, unknown> }>;
    type ProbeServices = {
      components: { getState: (id: 'speech' | 'image') => unknown };
      imageModels: { getState: (modelId: string) => unknown };
      comfy: {
        uploadFile: (input: {
          filePath: string;
          kind: 'image' | 'audio';
        }) => Promise<string>;
        submit: (graph: Graph) => Promise<{
          prompt_id: string;
          number: number;
          node_errors: Record<string, never>;
        }>;
        waitForCompletion: (promptId: string) => Promise<void>;
        history: (promptId: string) => Promise<Array<{
          nodeId: string;
          kind: 'images';
          filename: string;
          subfolder: string;
          type: 'output';
        }>>;
      };
    };
    const probeGlobal = process as unknown as {
      __smoImageE2eServices?: ProbeServices;
      __smoImageE2eGraph?: Graph;
      __smoImageE2eUploads?: Array<{ filePath: string; kind: string }>;
    };
    const services = probeGlobal.__smoImageE2eServices;
    if (!services) {
      throw new Error('Image E2E service probe is unavailable');
    }
    services.imageModels.getState = (modelId) => ({
      modelId,
      status: 'ready',
      downloadedBytes: 1,
      totalBytes: 1,
      currentFile: null,
      error: null,
      active: false,
    });
    const originalGetState = services.components.getState.bind(services.components);
    services.components.getState = (id) =>
      id === 'image'
        ? {
            id,
            status: 'ready',
            downloadedBytes: 1,
            totalBytes: 1,
            currentFile: null,
            error: null,
            active: false,
          }
        : originalGetState(id);

    let workId = '';
    services.comfy.uploadFile = async ({ filePath, kind }) => {
      const uploads = probeGlobal.__smoImageE2eUploads ??= [];
      uploads.push({ filePath, kind });
      return `uploaded-${uploads.length}.png`;
    };
    services.comfy.submit = async (graph) => {
      const prefix = graph['461']?.inputs.filename_prefix;
      if (typeof prefix !== 'string') {
        throw new Error('Image output prefix is missing from the submitted graph');
      }
      workId = prefix.slice(prefix.lastIndexOf('/') + 1);
      probeGlobal.__smoImageE2eGraph = structuredClone(graph);
      const { mkdir, writeFile } = process.getBuiltinModule('node:fs/promises');
      const { join } = process.getBuiltinModule('node:path');
      const directory = join(outputDirectory, 'SMO-Image');
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${workId}_00001.png`),
        Buffer.from(pngBase64, 'base64'),
      );
      return { prompt_id: 'image-e2e-prompt', number: 1, node_errors: {} };
    };
    services.comfy.waitForCompletion = async () => undefined;
    services.comfy.history = async () => [
      {
        nodeId: '461',
        kind: 'images',
        filename: `${workId}_00001.png`,
        subfolder: 'SMO-Image',
        type: 'output',
      },
    ];
  }, options);
}

async function installMultiModelImageBackendProbe(
  app: ElectronApplication,
  options: { outputDirectory: string; pngBase64: string },
): Promise<void> {
  await expect.poll(() =>
    app.evaluate(() => Object.hasOwn(process, '__smoImageE2eServices')),
  ).toBe(true);
  await app.evaluate(async (_electron, { outputDirectory, pngBase64 }) => {
    type Graph = Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;
    type ModelState = {
      modelId: string;
      status: 'ready';
      downloadedBytes: number;
      totalBytes: number;
      currentFile: null;
      error: null;
      active: false;
    };
    type Submission = {
      workId: string;
      outputNodeId: string;
      promptId: string;
      activeJobsAtSubmit: number;
      activeWaitsAtSubmit: number;
    };
    type Probe = {
      installRequests: string[];
      revealRequests: Array<string | null>;
      submissions: Submission[];
      completionOrder: string[];
      activeWaits: number;
      maxActiveWaits: number;
    };
    type ProbeServices = {
      imageModels: {
        getState: (modelId: string) => ModelState;
        restore: (modelId: string) => Promise<ModelState>;
        install: (modelId: string) => Promise<ModelState>;
      };
      comfy: {
        submit: (graph: Graph) => Promise<{
          prompt_id: string;
          number: number;
          node_errors: Record<string, never>;
        }>;
        waitForCompletion: (
          promptId: string,
          onProgress?: (progress: { value: number; max: number }) => void,
          onExecution?: (update: unknown) => void,
        ) => Promise<void>;
        history: (promptId: string) => Promise<Array<{
          nodeId: string;
          kind: 'images';
          filename: string;
          subfolder: string;
          type: 'output';
        }>>;
      };
      jobCoordinator: { activeCount: number };
      revealWork: (id?: string) => Promise<void>;
    };
    const probeGlobal = process as unknown as {
      __smoImageE2eServices?: ProbeServices;
      __smoMultiImageE2eProbe?: Probe;
    };
    const services = probeGlobal.__smoImageE2eServices;
    if (!services) {
      throw new Error('Image E2E service probe is unavailable');
    }
    const probe: Probe = {
      installRequests: [],
      revealRequests: [],
      submissions: [],
      completionOrder: [],
      activeWaits: 0,
      maxActiveWaits: 0,
    };
    probeGlobal.__smoMultiImageE2eProbe = probe;

    const readyState = (modelId: string): ModelState => ({
      modelId,
      status: 'ready',
      downloadedBytes: 1,
      totalBytes: 1,
      currentFile: null,
      error: null,
      active: false,
    });
    services.imageModels.getState = (modelId) => readyState(modelId);
    services.imageModels.restore = async (modelId) => readyState(modelId);
    services.imageModels.install = async (modelId) => {
      probe.installRequests.push(modelId);
      throw new Error('The multi-model E2E test must not install model weights');
    };

    services.revealWork = async (id) => {
      probe.revealRequests.push(id ?? null);
    };

    const originalSubmit = services.comfy.submit.bind(services.comfy);
    const originalWaitForCompletion =
      services.comfy.waitForCompletion.bind(services.comfy);
    const byPromptId = new Map<string, Submission>();

    services.comfy.submit = async (graph) => {
      const output = Object.entries(graph).find(
        ([, node]) => node.class_type === 'SaveImageAdvanced',
      );
      const prefix = output?.[1].inputs.filename_prefix;
      if (!output || typeof prefix !== 'string') {
        throw new Error('Image output prefix is missing from the submitted graph');
      }
      const submission: Submission = {
        workId: prefix.slice(prefix.lastIndexOf('/') + 1),
        outputNodeId: output[0],
        promptId: '',
        activeJobsAtSubmit: services.jobCoordinator.activeCount,
        activeWaitsAtSubmit: probe.activeWaits,
      };
      probe.submissions.push(submission);
      const submitted = await originalSubmit(graph);
      submission.promptId = submitted.prompt_id;
      byPromptId.set(submitted.prompt_id, submission);
      return submitted;
    };

    services.comfy.waitForCompletion = async (
      promptId,
      onProgress,
      onExecution,
    ) => {
      probe.activeWaits += 1;
      probe.maxActiveWaits = Math.max(probe.maxActiveWaits, probe.activeWaits);
      try {
        await originalWaitForCompletion(promptId, onProgress, onExecution);
        const submission = byPromptId.get(promptId);
        if (!submission) {
          throw new Error(`No probed image submission for ${promptId}`);
        }
        const { mkdir, writeFile } = process.getBuiltinModule('node:fs/promises');
        const { join } = process.getBuiltinModule('node:path');
        const directory = join(outputDirectory, 'SMO-Image');
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, `${submission.workId}_00001.png`),
          Buffer.from(pngBase64, 'base64'),
        );
        probe.completionOrder.push(submission.workId);
      } finally {
        probe.activeWaits -= 1;
      }
    };

    services.comfy.history = async (promptId) => {
      const submission = byPromptId.get(promptId);
      if (!submission) {
        throw new Error(`No probed image history for ${promptId}`);
      }
      return [{
        nodeId: submission.outputNodeId,
        kind: 'images',
        filename: `${submission.workId}_00001.png`,
        subfolder: 'SMO-Image',
        type: 'output',
      }];
    };
  }, options);
}

async function readMultiModelImageProbe(
  app: ElectronApplication,
): Promise<MultiModelImageProbeSnapshot> {
  return app.evaluate(() => {
    const probe = (process as unknown as {
      __smoMultiImageE2eProbe?: MultiModelImageProbeSnapshot;
    }).__smoMultiImageE2eProbe;
    if (!probe) throw new Error('Multi-model image probe is unavailable');
    return {
      installRequests: [...probe.installRequests],
      revealRequests: [...probe.revealRequests],
      submissions: probe.submissions.map((submission) => ({ ...submission })),
      completionOrder: [...probe.completionOrder],
      maxActiveWaits: probe.maxActiveWaits,
    };
  });
}

async function assertNonBlankScreenshot(path: string): Promise<void> {
  const stats = await sharp(path).stats();
  expect(stats.channels.length).toBeGreaterThan(0);
  expect(Math.max(...stats.channels.map((channel) => channel.stdev)))
    .toBeGreaterThan(5);
}

async function assertMultiModelImageLayout(
  page: Page,
  viewport: { width: number; height: number },
): Promise<void> {
  const violations = await page.evaluate(() => {
    const selectors = [
      '.image-model-picker',
      '#image-main-panel .button-generate',
      '[aria-label="当前批次进度"]',
      '.recent-images',
    ];
    const elements = selectors.map((selector) => ({
      selector,
      element: document.querySelector(selector),
    }));
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 2) {
      problems.push(
        `document scrollWidth ${document.documentElement.scrollWidth} > ${window.innerWidth}`,
      );
    }
    const rects: Array<{ selector: string; rect: DOMRect }> = [];
    for (const { selector, element } of elements) {
      if (!element) {
        problems.push(`${selector} is missing`);
        continue;
      }
      const rect = element.getBoundingClientRect();
      rects.push({ selector, rect });
      if (rect.width <= 0 || rect.height <= 0) {
        problems.push(`${selector} has no visible area`);
      }
      if (rect.left < -2 || rect.right > window.innerWidth + 2) {
        problems.push(`${selector} horizontally overflows: ${JSON.stringify(rect)}`);
      }
      if (element.scrollWidth > element.clientWidth + 2) {
        problems.push(
          `${selector} scrollWidth ${element.scrollWidth} > ${element.clientWidth}`,
        );
      }
    }
    for (let first = 0; first < rects.length; first += 1) {
      for (let second = first + 1; second < rects.length; second += 1) {
        const a = rects[first];
        const b = rects[second];
        const overlapWidth = Math.min(a.rect.right, b.rect.right) -
          Math.max(a.rect.left, b.rect.left);
        const overlapHeight = Math.min(a.rect.bottom, b.rect.bottom) -
          Math.max(a.rect.top, b.rect.top);
        if (overlapWidth > 2 && overlapHeight > 2) {
          problems.push(`${a.selector} overlaps ${b.selector}`);
        }
      }
    }
    return problems;
  });
  expect(violations, `${viewport.width}x${viewport.height}`).toEqual([]);
}

function attachMainProcessLogs(
  app: ElectronApplication,
  mainProcessRaw: (Buffer | string)[],
): void {
  const proc = app.process();
  const push = (data: Buffer | string) => mainProcessRaw.push(data);
  proc.stdout?.on('data', push);
  proc.stderr?.on('data', push);
}

function attachRendererLogs(
  page: Page,
  pageErrors: Error[],
  consoleErrors: string[],
  rendererLogs: string[],
): void {
  page.on('pageerror', (error) => pageErrors.push(error));
  page.on('console', (message) => {
    const text = message.text();
    rendererLogs.push(text);
    if (message.type() === 'error') {
      consoleErrors.push(text);
    }
  });
}


async function waitForStableStatus(
  page: Page,
  jobId: string,
  status: 'done' | 'failed',
  timeoutMs = 30_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        return page.evaluate((id) => {
          const code = Array.from(document.querySelectorAll('code')).find(
            (candidate) => candidate.textContent === id,
          );
          const container = code?.closest('section[aria-label="任务状态"], article.work-item');
          return container?.querySelector('.status-badge')?.textContent ?? null;
        }, jobId);
      },
      { timeout: timeoutMs },
    )
    .toContain(status === 'done' ? '已完成' : '失败');
}

async function setViewport(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const [actualWidth, actualHeight] = await app.evaluate(({ BrowserWindow }, { width, height }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
      throw new Error('No BrowserWindow found');
    }
    win.webContents.setZoomFactor(1);
    win.setContentSize(width, height);
    return win.getContentSize();
  }, { width, height });

  // Windows fractional-DPI rounding: observed diff is 0-2 px on a 1.75 scale display.
  expect(Math.abs(actualWidth - width)).toBeLessThanOrEqual(2);
  expect(Math.abs(actualHeight - height)).toBeLessThanOrEqual(2);

  await expect
    .poll(
      async () => page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })),
      { timeout: 5_000 },
    )
    .toEqual({ w: actualWidth, h: actualHeight });
}

async function setZoomedViewport(
  app: ElectronApplication,
  page: Page,
  cssWidth: number,
  cssHeight: number,
  maxCssWidth = 800,
): Promise<void> {
  const [actualWidth, actualHeight] = await app.evaluate(({ BrowserWindow }, { cssWidth, cssHeight }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
      throw new Error('No BrowserWindow found');
    }
    win.webContents.setZoomFactor(2);
    win.setContentSize(cssWidth * 2, cssHeight * 2);
    return win.getContentSize();
  }, { cssWidth, cssHeight });

  // Renderer CSS pixels are content pixels divided by zoom factor.
  // BrowserWindow minWidth/minHeight may enlarge the content area; keep that real value.
  const expectedWidth = actualWidth / 2;
  const expectedHeight = actualHeight / 2;
  await expect
    .poll(
      async () => {
        const size = await page.evaluate(() => ({
          w: window.innerWidth,
          h: window.innerHeight,
        }));
        return {
          size,
          withinTolerance:
            Math.abs(size.w - expectedWidth) <= 2 &&
            Math.abs(size.h - expectedHeight) <= 2,
        };
      },
      { timeout: 5_000 },
    )
    .toEqual({ size: expect.any(Object), withinTolerance: true });

  // Confirm the effective CSS viewport is inside the requested breakpoint.
  const innerWidth = await page.evaluate(() => window.innerWidth);
  expect(innerWidth).toBeLessThanOrEqual(maxCssWidth);
}

async function waitForVideoReadyByJobId(page: Page, jobId: string): Promise<void> {
  const selector = `video[aria-label="作品视频 ${jobId}"]`;
  await page.waitForFunction(
    (sel) => {
      const video = document.querySelector(sel) as HTMLVideoElement | null;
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

function readWindowBounds(
  app: ElectronApplication,
): Promise<{ x: number; y: number; width: number; height: number }> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) {
      throw new Error('No BrowserWindow found');
    }
    return win.getBounds();
  });
}

function readWindowMaximized(page: Page): Promise<boolean> {
  return page.evaluate(() =>
    (
      window as unknown as {
        smo: { window: { isMaximized(): Promise<boolean> } };
      }
    ).smo.window.isMaximized(),
  );
}

async function assertViewLayout(
  page: Page,
  viewName: string,
  selectors: string[],
  textAssertions: Array<{ selector: string; text: string }> = [],
): Promise<void> {
  type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  type Violation = { view: string; type: string; selector?: string; message: string; rect?: Rect };

  const documentViolations = await page.evaluate(
    ({ view }) => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const results: Violation[] = [];
      if (document.documentElement.scrollWidth > viewport.width) {
        results.push({
          view,
          type: 'document-overflow',
          message: `scrollWidth ${document.documentElement.scrollWidth} > innerWidth ${viewport.width}`,
        });
      }
      return results;
    },
    { view: viewName },
  );
  expect(documentViolations).toEqual([]);

  for (const selector of selectors) {
    await page.locator(selector).scrollIntoViewIfNeeded();
    const violations = await page.evaluate(
      ({ view, selector }) => {
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const results: Array<{
          view: string;
          type: string;
          selector?: string;
          message: string;
          rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
        }> = [];
        const element = document.querySelector(selector);
        if (!element) {
          results.push({ view, type: 'missing', selector, message: 'element not found' });
          return results;
        }
        const rect = element.getBoundingClientRect();
        // Fractional-DPI displays (1.75 scale) snap scroll positions to device
        // pixels (~0.57 px), so allow the same 0-2 px rounding setViewport uses.
        const tolerance = 2;
        if (
          rect.left < -tolerance ||
          rect.right > viewport.width + tolerance ||
          rect.top < -tolerance ||
          rect.bottom > viewport.height + tolerance
        ) {
          results.push({
            view,
            type: 'out-of-viewport',
            selector,
            message: `element overflows viewport ${JSON.stringify(viewport)}`,
            rect: {
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            },
          });
        }
        return results;
      },
      { view: viewName, selector },
    );
    expect(violations).toEqual([]);
  }

  const overlapViolations = await page.evaluate(({ view, selectors: targets }) => {
    const rects = targets.map((selector) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      return rect === undefined
        ? { selector, rect: null }
        : {
            selector,
            rect: {
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            },
          };
    });
    const results: Array<{ view: string; first: string; second: string }> = [];
    for (let first = 0; first < rects.length; first += 1) {
      for (let second = first + 1; second < rects.length; second += 1) {
        const a = rects[first];
        const b = rects[second];
        if (a.rect === null || b.rect === null) continue;
        const overlapWidth = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const overlapHeight = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (overlapWidth > 2 && overlapHeight > 2) {
          results.push({ view, first: a.selector, second: b.selector });
        }
      }
    }
    return results;
  }, { view: viewName, selectors });
  expect(overlapViolations).toEqual([]);

  for (const assertion of textAssertions) {
    const locator = page.locator(assertion.selector);
    await expect(locator, `${viewName}: ${assertion.text}`).toBeVisible();
    await expect(locator, `${viewName}: ${assertion.text}`).toHaveText(assertion.text);
  }
}

async function assertCurrentOptionText(
  page: Page,
  viewName: string,
  selector: string,
  expectedText: string,
): Promise<void> {
  const select = page.locator(selector);
  await expect(select, `${viewName}: select visible`).toBeVisible();
  await expect(select, `${viewName}: select value`).not.toHaveValue('');

  const metrics = await select.evaluate((element) => {
    const selectElement = element as HTMLSelectElement;
    const option = selectElement.selectedOptions[0];
    if (!option) {
      throw new Error('No selected option');
    }
    const selectStyle = getComputedStyle(element);
    const optionStyle = getComputedStyle(option);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas text measurement is unavailable');
    }
    context.font = `${optionStyle.fontStyle} ${optionStyle.fontWeight} ${optionStyle.fontSize} ${optionStyle.fontFamily}`;
    const optionText = option.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const optionRow = selectElement.closest('.image-option-row');
    const horizontalPadding =
      Number.parseFloat(selectStyle.paddingLeft) +
      Number.parseFloat(selectStyle.paddingRight);
    return {
      optionText,
      optionVisibility: optionStyle.visibility,
      optionDisplay: optionStyle.display,
      viewportWidth: window.innerWidth,
      selectWidth: selectElement.clientWidth,
      optionRowColumns: optionRow === null ? null : getComputedStyle(optionRow).gridTemplateColumns,
      textWidth: context.measureText(optionText).width,
      availableTextWidth: selectElement.clientWidth - horizontalPadding - 28,
    };
  });

  expect(metrics.optionText, `${viewName}: complete option text`).toBe(expectedText);
  expect(metrics.optionVisibility, `${viewName}: option visibility`).toBe('visible');
  expect(metrics.optionDisplay, `${viewName}: option display`).not.toBe('none');
  expect(metrics.availableTextWidth, `${viewName}: text space`).toBeGreaterThan(0);
  expect(metrics.textWidth, `${viewName}: ${JSON.stringify(metrics)}`)
    .toBeLessThanOrEqual(metrics.availableTextWidth + 2);
}

async function createAvatar(page: Page, name: string): Promise<void> {
  await page.click('nav[aria-label="主导航"] button:has-text("数字模特")');
  await expect(page.locator('#avatar-name')).toBeVisible();
  await expect(page.locator('.avatar-preview-empty')).toHaveText('尚未选择照片');
  await page.fill('#avatar-name', name);

  await page.click('button:has-text("选择照片")');
  const preview = page.locator('img[alt="待保存模特照片预览"]');
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute('src', /^smo-media:\/\//);
  await expect(page.locator('.selected-file')).toHaveText('avatar.png');

  await page.click('button:has-text("移除照片")');
  await expect(preview).toHaveCount(0);
  await expect(page.locator('.avatar-preview-empty')).toHaveText('尚未选择照片');

  await page.click('button:has-text("选择照片")');
  await expect(page.locator('.selected-file')).toHaveText('avatar.png');
  await page.click('button:has-text("保存模特")');

  const avatar = page.locator('.avatar-list article').filter({ hasText: name });
  await expect(avatar).toBeVisible();
  await expect(avatar.getByRole('button', { name: '当前模特' })).toBeDisabled();
}

function seedSpeechWork(options: {
  dataDirectory: string;
  id: string;
  outputPath: string;
}): void {
  const store = new Store(join(options.dataDirectory, 'studio.sqlite'));
  try {
    store.addWork({
      id: options.id,
      avatarId: null,
      mode: 'speech',
      outputPath: options.outputPath,
      status: 'done',
      title: '模拟语音作品',
      completedAt: new Date().toISOString(),
      metadata: null,
      error: null,
    });
  } finally {
    store.close();
  }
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

async function openStudio(page: Page, avatarName?: string): Promise<void> {
  const parent = page.locator('#studio-nav-button');
  if (await parent.getAttribute('aria-expanded') !== 'true') {
    await parent.click();
  }
  await page.locator('#studio-video-button').click();
  if (avatarName !== undefined) {
    await expect(page.locator('#text-mode-panel')).toBeVisible();
    await expect(page.locator('.person-preview:visible')).toHaveCount(0);
  } else {
    await expect(page.locator('#text-mode-panel')).toBeVisible();
  }
}

async function selectCurrentAvatarReference(page: Page): Promise<void> {
  await page.click('#reference-mode-tab');
  await page.click('#reference-mode-panel button:has-text("使用当前模特")');
  await expect(page.locator('#reference-mode-panel .reference-image-count'))
    .toHaveText('1 / 9');
}

async function assertStudioAvatarLayout(page: Page, viewName: string): Promise<void> {
  const previewSelector = '#audio-mode-panel .studio-editor-pane .person-preview';
  const image = page.locator(`${previewSelector} .avatar-image img`);
  await image.scrollIntoViewIfNeeded();
  await expect(image).toBeVisible();
  await expect(page.locator(`${previewSelector} .reference-label`)).toHaveCount(1);
  await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

  const layout = await page.evaluate((selector) => {
    const imageElement = document.querySelector<HTMLImageElement>(
      `${selector} .avatar-image img`,
    );
    const container = document.querySelector<HTMLElement>(`${selector} .avatar-image`);
    if (!imageElement || !container) {
      return null;
    }
    const imageRect = imageElement.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const imageStyle = getComputedStyle(imageElement);
    const containerStyle = getComputedStyle(container);
    return {
      naturalRatio: imageElement.naturalWidth / imageElement.naturalHeight,
      containerRatio: containerRect.width / containerRect.height,
      renderedRatio: imageRect.width / imageRect.height,
      imageRect: { width: imageRect.width, height: imageRect.height },
      containerRect: { width: containerRect.width, height: containerRect.height },
      imageWidth: imageStyle.width,
      imageHeight: imageStyle.height,
      imageMaxWidth: imageStyle.maxWidth,
      imageMaxHeight: imageStyle.maxHeight,
      containerWidth: containerStyle.width,
      containerHeight: containerStyle.height,
      objectFit: imageStyle.objectFit,
      containerOverflow: containerStyle.overflow,
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  }, previewSelector);

  expect(layout, viewName).not.toBeNull();
  expect(layout!.naturalRatio, viewName).toBeCloseTo(0.5, 2);
  expect(layout!.containerRatio, viewName).toBeCloseTo(1, 2);
  expect(layout!.renderedRatio, `${viewName}: ${JSON.stringify(layout)}`).toBeCloseTo(1, 2);
  expect(layout!.objectFit, viewName).toBe('contain');
  expect(layout!.containerOverflow, viewName).toBe('hidden');
  expect(layout!.documentOverflow, viewName).toBe(false);
}

async function readImageFormAcceptanceState(page: Page): Promise<{
  prompt: string;
  aspect: string;
  resolution: string;
  seed: string;
  steps: string;
  jobId: string | null;
  resultReady: boolean;
}> {
  return page.evaluate(() => {
    const value = (selector: string): string =>
      (document.querySelector(selector) as HTMLInputElement | HTMLSelectElement).value;
    const image = document.querySelector<HTMLImageElement>('.generation-result-image');
    return {
      prompt: value('#text-image-prompt'),
      aspect: value('#image-aspect'),
      resolution: value('#image-resolution'),
      seed: value('#image-seed'),
      steps: value('#image-steps'),
      jobId: document.querySelector(
        '#image-main-panel section[aria-label="任务状态"] code',
      )?.textContent ?? null,
      resultReady: image !== null && image.complete && image.naturalWidth > 0,
    };
  });
}

async function expectVisibleRect(locator: Locator, name: string): Promise<void> {
  await expect(locator, name).toBeVisible();
  const rect = await locator.boundingBox();
  expect(rect, `${name}: bounding rect`).not.toBeNull();
  expect(rect!.width, `${name}: width`).toBeGreaterThan(0);
  expect(rect!.height, `${name}: height`).toBeGreaterThan(0);
}

async function assertImageWorkspaceLayout(
  page: Page,
  jobId: string,
  expected: { width: number; height: number },
  viewport: { width: number; height: number },
): Promise<void> {
  const panel = page.locator('#image-main-panel');
  const output = panel.locator('.studio-output-pane');
  const image = panel.getByLabel('生成图像结果');
  const jobIdLocator = panel.locator('section[aria-label="任务状态"] code');
  const progress = panel.getByRole('progressbar', { name: `生成进度 ${jobId}` });
  const resultButtons = output.locator('.generation-result-actions button');
  await expect(resultButtons).toHaveCount(2);
  const visibleControls = [
    { name: '任务 ID', locator: jobIdLocator },
    { name: '进度条', locator: progress },
    { name: '媒体', locator: image },
    { name: '打开目录按钮', locator: resultButtons.nth(0) },
    { name: '进入我的作品按钮', locator: resultButtons.nth(1) },
  ];
  for (const { name, locator } of visibleControls) {
    await expectVisibleRect(locator, name);
  }
  await expect.poll(() => image.evaluate((element) => ({
    complete: (element as HTMLImageElement).complete,
    width: (element as HTMLImageElement).naturalWidth,
    height: (element as HTMLImageElement).naturalHeight,
  }))).toEqual({ complete: true, ...expected });
  await image.evaluate((element) => (element as HTMLImageElement).decode());

  const viewName = `studio-image-${expected.width}x${expected.height}-${viewport.width}x${viewport.height}`;
  const layout = await page.evaluate(({ jobId: id }) => {
    const readRect = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    };
    const editor = document.querySelector('#image-main-panel .studio-editor-pane')!;
    const output = document.querySelector('#image-main-panel .studio-output-pane')!;
    const media = document.querySelector<HTMLImageElement>('.generation-result-image')!;
    const jobId = document.querySelector<HTMLElement>(
      '#image-main-panel section[aria-label="任务状态"] code',
    )!;
    const progress = document.querySelector(
      `#image-main-panel [role="progressbar"][aria-label="生成进度 ${id}"]`,
    )!;
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(
      '#image-main-panel .generation-result-actions button',
    ));
    const controls = [
      { name: 'jobId', element: jobId },
      { name: 'progress', element: progress },
      { name: 'media', element: media as Element },
      ...buttons.map((element, index) => ({ name: `resultButton${index + 1}`, element })),
    ];
    const overlaps: string[] = [];
    for (let first = 0; first < controls.length; first += 1) {
      for (let second = first + 1; second < controls.length; second += 1) {
        const a = controls[first].element.getBoundingClientRect();
        const b = controls[second].element.getBoundingClientRect();
        const overlapWidth = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapHeight = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapWidth > 2 && overlapHeight > 2) {
          overlaps.push(`${controls[first].name} / ${controls[second].name}`);
        }
      }
    }
    const jobIdStyle = getComputedStyle(jobId);
    const actions = document.querySelector('.generation-result-actions')!;
    const overflowContainers = [
      { name: 'main-content', element: document.querySelector('.main-content')! },
      { name: 'studio-page', element: document.querySelector('.studio-page')! },
      {
        name: 'studio-workspace-grid',
        element: document.querySelector('#image-main-panel .studio-workspace-grid')!,
      },
    ];
    const containerOverflows = overflowContainers
      .filter(({ element }) => element.scrollWidth > element.clientWidth + 2)
      .map(({ name, element }) => ({
        name,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
    return {
      editor: readRect(editor),
      output: readRect(output),
      media: readRect(media),
      controlRects: Object.fromEntries(
        controls.map(({ name, element }) => [name, readRect(element)]),
      ),
      naturalRatio: media.naturalWidth / media.naturalHeight,
      renderedRatio: media.getBoundingClientRect().width / media.getBoundingClientRect().height,
      objectFit: getComputedStyle(media).objectFit,
      outputPosition: getComputedStyle(output).position,
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      containerOverflows,
      overlaps,
      resultButtonCount: buttons.length,
      jobIdOverflow: jobId.scrollWidth > jobId.clientWidth + 2,
      jobIdWrap: {
        overflowWrap: jobIdStyle.overflowWrap,
        wordBreak: jobIdStyle.wordBreak,
      },
      actionsWrap: getComputedStyle(actions).flexWrap,
      buttonOverflow: buttons.some((button) => button.scrollWidth > button.clientWidth + 2),
      buttonWrap: buttons.every((button) => {
        const style = getComputedStyle(button);
        return style.whiteSpace === 'normal' && style.overflowWrap === 'anywhere';
      }),
    };
  }, { jobId });

  const details = `${viewName}: ${JSON.stringify(layout)}`;
  if (viewport.width >= 1280) {
    expect(Math.abs(layout.editor.top - layout.output.top), details).toBeLessThanOrEqual(2);
    expect(layout.output.left, details).toBeGreaterThanOrEqual(layout.editor.right - 2);
    expect(
      layout.outputPosition,
      details,
    ).toBe(viewport.height >= 700 ? 'sticky' : 'static');
  } else {
    expect(layout.output.top, details).toBeGreaterThanOrEqual(layout.editor.bottom - 2);
    expect(layout.outputPosition, details).not.toBe('sticky');
  }
  for (const [name, rect] of Object.entries(layout.controlRects)) {
    expect(rect.left, `${details}: ${name} left`).toBeGreaterThanOrEqual(layout.output.left - 2);
    expect(rect.top, `${details}: ${name} top`).toBeGreaterThanOrEqual(layout.output.top - 2);
    expect(rect.right, `${details}: ${name} right`).toBeLessThanOrEqual(layout.output.right + 2);
    expect(rect.bottom, `${details}: ${name} bottom`).toBeLessThanOrEqual(layout.output.bottom + 2);
  }
  expect(layout.renderedRatio, details).toBeCloseTo(layout.naturalRatio, 2);
  expect(layout.objectFit, details).toBe('contain');
  expect(layout.documentOverflow, details).toBe(false);
  expect(layout.containerOverflows, details).toEqual([]);
  expect(layout.overlaps, details).toEqual([]);
  expect(layout.resultButtonCount, details).toBe(2);
  expect(layout.jobIdOverflow, details).toBe(false);
  expect(layout.jobIdWrap, details).toEqual({ overflowWrap: 'anywhere', wordBreak: 'break-all' });
  expect(layout.actionsWrap, details).toBe('wrap');
  expect(layout.buttonOverflow, details).toBe(false);
  expect(layout.buttonWrap, details).toBe(true);
}

async function assertEmptyStudioWorkspace(
  page: Page,
  panelSelector: string,
  generateButtonName: string,
): Promise<void> {
  const panel = page.locator(panelSelector);
  const editor = panel.locator('.studio-editor-pane');
  const output = panel.getByRole('complementary', { name: '任务与结果' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('button', { name: generateButtonName, exact: true })).toBeVisible();
  await expect(output).toBeVisible();
  await expect(output.locator('.generation-result-empty')).toHaveText('完成生成后在这里预览');
  await expect(output.locator('.job-status')).toHaveCount(0);
  await expect(output.locator('.generation-result-image, .generation-result-video, .generation-result-audio'))
    .toHaveCount(0);
  const overflows = await page.evaluate((selector) => {
    const panel = document.querySelector(selector)!;
    const containers = [
      { name: 'document', element: document.documentElement },
      { name: 'main-content', element: document.querySelector('.main-content')! },
      { name: 'studio-page', element: panel.closest('.studio-page')! },
      { name: 'studio-workspace-grid', element: panel.querySelector('.studio-workspace-grid')! },
    ];
    return containers
      .filter(({ element }) => element.scrollWidth > element.clientWidth + 2)
      .map(({ name, element }) => ({
        name,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
  }, panelSelector);
  expect(overflows, `${panelSelector}: horizontal overflow`).toEqual([]);
}

async function assertStickyStudioOutput(page: Page, panelSelector: string): Promise<void> {
  const main = page.locator('.main-content');
  await main.evaluate((element) => {
    element.scrollTo({ top: 0, left: 0 });
  });
  await expect.poll(() => main.evaluate((element) => element.scrollTop)).toBe(0);
  const before = await page.evaluate((selector) => {
    const mainElement = document.querySelector('.main-content')!;
    const output = document.querySelector(`${selector} .studio-output-pane`)!;
    return {
      position: getComputedStyle(output).position,
      scrollRange: mainElement.scrollHeight - mainElement.clientHeight,
    };
  }, panelSelector);
  expect(before.position, `${panelSelector}: sticky computed position`).toBe('sticky');
  expect(before.scrollRange, `${panelSelector}: real vertical scroll range`).toBeGreaterThan(0);

  await main.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const readStickyState = () => page.evaluate((selector) => {
    const mainElement = document.querySelector('.main-content')!;
    const output = document.querySelector(`${selector} .studio-output-pane`)!;
    const mainRect = mainElement.getBoundingClientRect();
    const outputRect = output.getBoundingClientRect();
    const visibleTop = mainRect.top + Number.parseFloat(getComputedStyle(mainElement).paddingTop);
    return {
      scrollTop: mainElement.scrollTop,
      position: getComputedStyle(output).position,
      topDelta: outputRect.top - visibleTop,
      visibleHeight: Math.min(mainRect.bottom, outputRect.bottom) -
        Math.max(mainRect.top, outputRect.top),
    };
  }, panelSelector);
  await expect.poll(() => readStickyState()).toMatchObject({ position: 'sticky' });
  const sticky = await readStickyState();
  expect(sticky.scrollTop, `${panelSelector}: ${JSON.stringify(sticky)}`).toBeGreaterThan(0);
  expect(sticky.visibleHeight, `${panelSelector}: ${JSON.stringify(sticky)}`).toBeGreaterThan(0);
  await expect.poll(async () => Math.abs((await readStickyState()).topDelta))
    .toBeLessThanOrEqual(2);
}

async function readVisibleTextJobId(page: Page): Promise<string> {
  const jobId = page.locator(
    '#text-mode-panel section[aria-label="任务状态"]:visible code',
  );
  await expect(jobId).toHaveText(/^[0-9a-f-]{36}$/);
  return (await jobId.textContent())!;
}

async function readVisibleReferenceJobId(page: Page): Promise<string> {
  const jobId = page.locator(
    '#reference-mode-panel section[aria-label="任务状态"]:visible code',
  );
  await expect(jobId).toHaveText(/^[0-9a-f-]{36}$/);
  return (await jobId.textContent())!;
}

function expectNoLlmPathLeaks(
  messages: ReadonlyArray<{ role: string; content: string }>,
  sensitivePaths: readonly string[],
): void {
  expect(messages.length).toBeGreaterThan(0);
  for (const [messageIndex, message] of messages.entries()) {
    const normalizedContent = message.content.replaceAll('\\', '/');
    for (const sensitivePath of sensitivePaths) {
      const directory = dirname(sensitivePath);
      const context = `message ${messageIndex} (${message.role})`;
      expect(message.content, `${context}: native path`).not.toContain(sensitivePath);
      expect(message.content, `${context}: native dirname`).not.toContain(directory);
      expect(normalizedContent, `${context}: POSIX path`)
        .not.toContain(sensitivePath.replaceAll('\\', '/'));
      expect(normalizedContent, `${context}: POSIX dirname`)
        .not.toContain(directory.replaceAll('\\', '/'));
    }
  }
}

function reachableImageNodeIds(
  graph: Record<string, { inputs: Record<string, unknown> }>,
  entryId: string,
): Set<string> {
  const reachable = new Set<string>();
  const visitInput = (value: unknown): void => {
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'number'
    ) {
      visitNode(value[0]);
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const nested of Object.values(value)) visitInput(nested);
    }
  };
  const visitNode = (id: string): void => {
    if (reachable.has(id) || !graph[id]) return;
    reachable.add(id);
    visitInput(graph[id].inputs);
  };
  visitNode(entryId);
  return reachable;
}

test.describe('SMO.H3 Studio end-to-end', () => {
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  let tempDirectory: string | undefined;
  let launchOptions: LaunchAppOptions;
  let llmMock: Awaited<ReturnType<typeof startLlmMock>>;
  let comfyMock: Awaited<ReturnType<typeof startComfyMock>>;
  let pageErrors: Error[] = [];
  let consoleErrors: string[] = [];
  let rendererLogs: string[] = [];
  let mainProcessRaw: (Buffer | string)[] = [];
  let imageServiceProbeEntry: string | undefined;

  let dataDirectory: string;
  let outputDirectory: string;
  let userDataDir: string;

  test.beforeEach(async () => {
    tempDirectory = await mkdtemp(join(tmpdir(), 'smo-studio-e2e-'));
    const root = tempDirectory;
    const mediaDirectory = join(root, 'media');
    dataDirectory = join(root, 'data');
    outputDirectory = join(root, 'output');
    userDataDir = join(root, 'user');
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

    llmMock = await startLlmMock();
    comfyMock = await startComfyMock({
      outputDirectory,
      ffmpegPath: existsSync(FFMPEG_PATH) ? FFMPEG_PATH : undefined,
    });

    launchOptions = {
      dataDirectory,
      outputDirectory,
      userDataDir,
      comfyBaseUrl: comfyMock.baseUrl,
      // createAvatar verifies preview and removal, which re-selects the image once.
      fileDialogPaths: [media.imagePath, media.imagePath, media.audioPath],
    };
    pageErrors = [];
    consoleErrors = [];
    rendererLogs = [];
    mainProcessRaw = [];

    app = await launchApp(launchOptions);
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow().catch((error: unknown) => {
      console.error(
        mainProcessRaw.map((chunk) => typeof chunk === 'string' ? chunk : chunk.toString()).join(''),
      );
      throw error;
    });
    await expect(page).toHaveTitle('SMO.H3 Studio');
    await page.evaluate(async () => {
      const api = (window as unknown as {
        smo: { app: { getVersion(): Promise<string> } };
      }).smo;
      window.localStorage.setItem(
        'smo-h3-studio:seen-version',
        await api.app.getVersion(),
      );
    });
    await page.reload();
  });

  test.afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      page = undefined;
      await llmMock?.close();
      await comfyMock?.close();
      if (imageServiceProbeEntry) {
        await rm(imageServiceProbeEntry, { force: true });
        imageServiceProbeEntry = undefined;
      }
      if (tempDirectory) {
        await rm(tempDirectory, { recursive: true, force: true });
        tempDirectory = undefined;
      }
    }

    expect.soft(pageErrors).toHaveLength(0);
    expect.soft(consoleErrors).toHaveLength(0);
    const diagnosticLog = [
      ...pageErrors.map((error) => error.message),
      ...rendererLogs,
      mainProcessRaw
        .map((chunk) => (typeof chunk === 'string' ? chunk : chunk.toString()))
        .join(''),
    ].join('\n');
    expect.soft(diagnosticLog).not.toContain(TEST_LLM_API_KEY);
  });

  test('creates and selects an avatar', async () => {
    await createAvatar(page!, 'E2E Avatar Create');
    await expect(page!.locator('.avatar-list article')).toHaveCount(1);
  });

  test('shows new release notes once and remembers dismissal', async () => {
    await page!.evaluate(() => {
      window.localStorage.removeItem('smo-h3-studio:seen-version');
    });
    await page!.reload();
    const dialog = page!.getByRole('dialog', { name: '更新内容' });
    await expect(dialog).toBeVisible();
    const version = await page!.evaluate(async () => {
      const api = (window as unknown as {
        smo: { app: { getVersion(): Promise<string> } };
      }).smo;
      return api.app.getVersion();
    });
    expect(version).toBe(packageManifest.version);
    await expect(dialog).toContainText(`版本 ${version}`);
    await expect(dialog).toContainText('多模型图像工作台');
    await expect(dialog).toContainText('按需下载和官方来源校验');
    await expect(dialog).toContainText('1–20 张顺序批量');
    await expect(dialog).not.toContainText('优化了稳定性与使用体验');
    await expect(dialog).not.toContainText('exFAT 移动硬盘');
    await expect(dialog).not.toContainText('任意时长音频自动分段生成');
    await expect(dialog).not.toContainText('重复打开只唤醒现有托盘程序');
    await expect(dialog).not.toContainText('制作台支持自适应双栏');
    await dialog.getByRole('button', { name: '开始使用' }).click();
    await expect(dialog).toHaveCount(0);

    await page!.reload();
    await expect(page!).toHaveTitle('SMO.H3 Studio');
    await expect(page!.getByRole('dialog', { name: '更新内容' })).toHaveCount(0);
  });

  test('二级制作目录支持键盘导航、切页和收起草稿保留', async () => {
    const avatarName = 'E2E Sidebar Avatar';
    await createAvatar(page!, avatarName);
    await openStudio(page!, avatarName);
    await page!.fill('#original-text', 'Keep the video draft from the sidebar.');

    const parent = page!.locator('#studio-nav-button');
    await expect(parent).toHaveAttribute('aria-expanded', 'true');
    await expect(parent).toHaveAttribute('aria-controls', 'studio-mode-navigation');
    await page!.locator('#studio-image-button').click();
    await expect(page!.locator('#image-main-panel')).toBeVisible();
    await expect(page!.locator('#studio-image-button')).toHaveAttribute('aria-current', 'page');
    await page!.fill('#text-image-prompt', 'Keep the image draft while collapsed.');

    await parent.focus();
    await page!.keyboard.press('Enter');
    await expect(parent).toHaveAttribute('aria-expanded', 'false');
    await expect(parent).toBeFocused();
    await expect(page!.locator('#studio-mode-navigation')).toBeHidden();
    await expect(page!.locator('#text-image-prompt')).toHaveValue(
      'Keep the image draft while collapsed.',
    );

    await page!.keyboard.press('Enter');
    await expect(parent).toHaveAttribute('aria-expanded', 'true');
    await page!.keyboard.press('Tab');
    await expect(page!.locator('#studio-speech-button')).toBeFocused();
    await page!.keyboard.press('Tab');
    await expect(page!.locator('#studio-image-button')).toBeFocused();
    await page!.keyboard.press('Enter');
    await expect(page!.locator('#image-main-panel')).toBeVisible();
    await expect(page!.locator('#studio-image-button')).toBeFocused();

    await page!.click('nav[aria-label="主导航"] button:has-text("设置")');
    await page!.locator('#studio-video-button').click();
    await expect(page!.locator('#text-mode-panel')).toBeVisible();
    await expect(page!.locator('#original-text')).toHaveValue(
      'Keep the video draft from the sidebar.',
    );
    await expect(page!.getByRole('tablist', { name: '主制作模式' })).toHaveCount(0);
    await expect(page!.getByRole('tablist', { name: '制作模式' })).toBeVisible();
  });

  test('keeps studio draft across navigation', async () => {
    const draft = 'Keep this draft across every module.';
    await createAvatar(page!, 'E2E Draft Avatar');
    await openStudio(page!, 'E2E Draft Avatar');
    await page!.fill('#original-text', draft);

    for (const moduleName of ['数字模特', '我的作品', '设置']) {
      await page!.click(`nav[aria-label="主导航"] button:has-text("${moduleName}")`);
      await page!.locator('#studio-video-button').click();
      await expect(page!.locator('#original-text')).toHaveValue(draft);
    }
  });

  test('视频子模式切换与页面导航保留完整草稿', async () => {
    const avatarName = 'E2E Video Draft Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await page!.fill('#original-text', 'Original text video draft.');
    await page!.fill('#text-steps', '11');
    await selectCurrentAvatarReference(page!);
    await page!.fill('#reference-original-text', 'Original reference video draft.');
    await page!.fill('#reference-steps', '12');
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-text')).toBeVisible({ timeout: 30_000 });
    await page!.fill('#reference-polished-text', 'Edited reference video polished draft.');

    await page!.click('#audio-mode-tab');
    await page!.click('#audio-mode-panel button:has-text("选择音频")');
    await expect(page!.locator('.audio-file')).toContainText('voice.mp3');
    await page!.waitForFunction(() => {
      const audio = document.querySelector<HTMLAudioElement>('#audio-mode-panel audio');
      return audio !== null && Number.isFinite(audio.duration) && audio.duration > 0;
    });
    await page!.fill('#audio-prompt', 'Original audio video draft.');
    await page!.fill('#audio-steps', '9');
    await page!.click('#audio-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#audio-polished-text')).toBeVisible({ timeout: 30_000 });
    await page!.fill('#audio-polished-text', 'Edited audio video polished draft.');

    await page!.click('#text-mode-tab');
    await expect(page!.locator('#original-text')).toHaveValue('Original text video draft.');
    await expect(page!.locator('#text-steps')).toHaveValue('11');
    await page!.click('#reference-mode-tab');
    await expect(page!.locator('#reference-polished-text')).toHaveValue(
      'Edited reference video polished draft.',
    );
    await expect(page!.locator('#reference-steps')).toHaveValue('12');
    await page!.click('#reference-original-tab');
    await expect(page!.locator('#reference-original-text')).toHaveValue(
      'Original reference video draft.',
    );
    await page!.click('#reference-polished-tab');

    await page!.click('#audio-mode-tab');
    await expect(page!.locator('.audio-file')).toContainText('voice.mp3');
    await expect(page!.locator('#audio-polished-text')).toHaveValue(
      'Edited audio video polished draft.',
    );
    await expect(page!.locator('#audio-steps')).toHaveValue('9');
    await page!.click('#audio-original-tab');
    await expect(page!.locator('#audio-prompt')).toHaveValue('Original audio video draft.');
    await page!.click('#audio-polished-tab');

    for (const moduleName of ['数字模特', '我的作品', '设置']) {
      await page!.click(`nav[aria-label="主导航"] button:has-text("${moduleName}")`);
      await page!.locator('#studio-video-button').click();
      await expect(page!.locator('#audio-mode-panel')).toBeVisible();
      await expect(page!.locator('.audio-file')).toContainText('voice.mp3');
      await expect(page!.locator('#audio-polished-text')).toHaveValue(
        'Edited audio video polished draft.',
      );
      await expect(page!.locator('#audio-steps')).toHaveValue('9');
    }

    await page!.click('#reference-mode-tab');
    await expect(page!.locator('#reference-polished-text')).toHaveValue(
      'Edited reference video polished draft.',
    );
    await expect(page!.locator('#reference-steps')).toHaveValue('12');
    await page!.click('#text-mode-tab');
    await expect(page!.locator('#text-steps')).toHaveValue('11');
    await expect(page!.locator('#original-text')).toHaveValue('Original text video draft.');

    await page!.click('#audio-mode-tab');
    await page!.click('#audio-original-tab');
    await expect(page!.locator('#audio-prompt')).toHaveValue('Original audio video draft.');
  });

  for (const format of ['wav', 'mp3', 'flac', 'm4a'] as const) {
    test(`用于音频数字人 ${format} 真实音频可预览并提交生成`, async () => {
      const avatarName = `E2E Speech Work ${format}`;
      await createAvatar(page!, avatarName);
      await openStudio(page!, avatarName);
      await page!.fill('#original-text', 'Keep text video draft.');
      await page!.fill('#text-steps', '13');
      await page!.click('#audio-mode-tab');
      await page!.fill('#audio-prompt', 'Keep audio video draft.');
      await page!.fill('#audio-steps', '17');
      await page!.click('#studio-speech-button');
      await page!.fill('#custom-speech-prompt', 'Keep speech draft.');
      await page!.fill('#custom-speech-instruct', 'Calm and warm.');

      const speechDirectory = join(outputDirectory, 'SMO-Speech');
      const speechPath = join(speechDirectory, `mock-speech.${format}`);
      await mkdir(speechDirectory, { recursive: true });
      await convertAudio({
        ffmpegPath: FFMPEG_PATH,
        sourcePath: launchOptions.fileDialogPaths[2],
        destinationPath: speechPath,
        format,
      });
      const workId = `mock-speech-work-${format}`;
      seedSpeechWork({ dataDirectory, id: workId, outputPath: speechPath });
      const submittedBefore = comfyMock.submittedPromptIds.length;

      await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
      const work = page!.locator('.works-list article').filter({ hasText: workId });
      await expect(work).toBeVisible();
      await work.getByRole('button', { name: `用于音频数字人 ${workId}` }).click();

      await expect(page!.locator('#studio-video-button')).toHaveAttribute('aria-current', 'page');
      await expect(page!.locator('#audio-mode-tab')).toHaveAttribute('aria-selected', 'true');
      await expect(page!.locator('#audio-mode-tab')).toBeFocused();
      await expect(page!.locator('#audio-mode-panel')).toBeVisible();
      await expect(page!.locator('.audio-file')).toContainText(`mock-speech.${format}`);
      const selectedAudio = page!.locator('#audio-mode-panel audio[aria-label="所选音频"]');
      await expect(selectedAudio).toHaveAttribute('src', /^smo-media:\/\//);
      await expect
        .poll(() =>
          selectedAudio.evaluate((element) => (element as HTMLAudioElement).duration),
        )
        .toBeGreaterThan(0);
      const seconds = await selectedAudio.evaluate(
        (element) => (element as HTMLAudioElement).duration,
      );
      expect(Number.isFinite(seconds)).toBe(true);
      expect(seconds).toBeGreaterThan(7.5);
      expect(seconds).toBeLessThan(8.5);
      expect(Number(await page!.locator('#audio-duration').inputValue())).toBeCloseTo(seconds, 5);
      await expect(page!.locator('#audio-prompt')).toHaveValue('Keep audio video draft.');
      await expect(page!.locator('#audio-steps')).toHaveValue('17');

      await page!.click('#text-mode-tab');
      await expect(page!.locator('#original-text')).toHaveValue('Keep text video draft.');
      await expect(page!.locator('#text-steps')).toHaveValue('13');
      await page!.click('#studio-speech-button');
      await expect(page!.locator('#custom-speech-prompt')).toHaveValue('Keep speech draft.');
      await expect(page!.locator('#custom-speech-instruct')).toHaveValue('Calm and warm.');
      expect(comfyMock.submittedPromptIds).toHaveLength(submittedBefore);

      await page!.click('#studio-video-button');
      await page!.click('#audio-mode-tab');
      await page!.click('#audio-mode-panel button:has-text("生成视频")');
      const jobLocator = page!.locator(
        '#audio-mode-panel section[aria-label="任务状态"]:visible code',
      );
      await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
      const jobId = (await jobLocator.textContent())!;
      await waitForStableStatus(page!, jobId, 'done');
      await expect(page!.getByLabel('生成视频结果')).toBeVisible();
      expect(comfyMock.submittedPromptIds).toHaveLength(submittedBefore + 1);
      const submitted = comfyMock.submittedPrompts[submittedBefore];
      const promptNode = submitted.prompt['42'] as { inputs: { prompt: string } };
      expect(promptNode.inputs.prompt).toBe('Keep audio video draft.');
      if (format === 'wav') {
        await page!.click('nav[aria-label="主导航"] button:has-text("数字模特")');
        const avatarItem = page!.locator('.avatar-list article').filter({ hasText: avatarName });
        await avatarItem.getByRole('button', { name: `删除 ${avatarName}` }).click();
        await page!.getByRole('button', { name: '确认删除' }).click();
        await expect(avatarItem).toHaveCount(0);

        await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
        const preservedWork = page!.locator('.works-list article').filter({ hasText: jobId });
        await expect(preservedWork.locator('video')).toBeVisible();
        const preserved = await page!.evaluate(async (id) => {
          const works = await (window as unknown as SmoGlobal).smo.works.list();
          return works.find((work) => work.id === id);
        }, jobId);
        expect(preserved).toMatchObject({ avatarId: null, title: avatarName });
        expect(await readdir(join(outputDirectory, 'SMO-H3', jobId))).not.toHaveLength(0);
      }
    });
  }

  test('configures LLM profile and tests the model', async () => {
    await saveLlmProfile(page!, llmMock.baseUrl);
    await page!.click('button:has-text("获取模型")');
    await expect(page!.locator('.model-options')).toContainText('model-a', {
      timeout: 15_000,
    });
    await expect(page!.locator('.model-options')).toContainText('model-b');
    await page!.click('button:has-text("测试模型")');
    await expect(page!.locator('text=测试通过')).toBeVisible({ timeout: 15_000 });
  });

  test('无模特文生完成 T2VA 原文与润色后生成', async () => {
    const originalText = 'A quiet studio shot with no reference image.';
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!);

    await expect(page!.locator('.studio-layout-without-avatar')).toBeVisible();
    await expect(page!.locator('.person-preview')).toHaveCount(0);
    await expect(page!.locator('#video-main-panel .empty-state:visible')).toHaveCount(0);
    await expect(page!.locator('#original-text')).toBeEditable();
    await expect(page!.locator('#text-mode-panel .button-generate')).toBeEnabled();

    await page!.fill('#original-text', originalText);
    await page!.fill('#text-duration', '7');
    await page!.fill('#text-seed', '314');
    await page!.fill('#text-steps', '9');
    await page!.click('#text-mode-panel button:has-text("生成视频")');
    const originalJobId = await readVisibleTextJobId(page!);
    await waitForStableStatus(page!, originalJobId, 'done');
    await expect(page!.getByLabel('生成视频结果')).toBeVisible();

    expect(comfyMock.uploadedImages).toEqual([]);
    expect(comfyMock.submittedPrompts).toHaveLength(1);
    const originalGraph = comfyMock.submittedPrompts[0].prompt as Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;
    expect(originalGraph['136'].class_type).toBe('MiniMaxH3ImageToVideo');
    expect(originalGraph['136'].inputs.prompt).toBe(originalText);
    expect(originalGraph['136'].inputs).not.toHaveProperty('audio_vae');
    expect(originalGraph['136'].inputs).not.toHaveProperty('ref_image_size');
    expect(originalGraph['136'].inputs).not.toHaveProperty('ref_images');
    expect(
      Object.keys(originalGraph['136'].inputs).filter((key) =>
        key.startsWith('ref_images.'),
      ),
    ).toEqual([]);
    expect(originalGraph['226']).toBeUndefined();
    expect(originalGraph['132'].inputs.value).toBe(7);
    expect(originalGraph['269'].inputs.seed).toBe(314);
    expect(originalGraph['124'].inputs.steps).toBe(9);
    expect(originalGraph['180'].inputs.filename_prefix).toBe(
      `SMO-H3/${originalJobId}`,
    );
    const originalMp4 = (await readdir(
      join(outputDirectory, 'SMO-H3', originalJobId),
    )).find((name) => name.endsWith('.mp4'));
    expect(originalMp4).toBeDefined();

    const requestsBefore = llmMock.requests.length;
    await page!.click('#text-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#polished-tab')).toBeEnabled({ timeout: 30_000 });
    await expect(page!.locator('#polished-tab')).toHaveAttribute('aria-selected', 'true');
    const polishedResult = await page!.inputValue('#polished-text');
    expect(polishedResult).toContain('integrated_multimodal_description:');
    const llmRequest = llmMock.requests
      .slice(requestsBefore)
      .find((request) => request.method === 'POST' && request.url === '/v1/chat/completions');
    expect(llmRequest).toBeDefined();
    const llmBody = JSON.parse(llmRequest!.body) as {
      messages: Array<{ role: string; content: string }>;
    };
    const llmUserContent = llmBody.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(llmUserContent).toContain('Input mode: T2VA.');
    expect(llmUserContent).toContain('Reference labels: None.');
    expect(comfyMock.submittedPrompts).toHaveLength(1);

    const editedPrompt = 'Edited T2VA polished prompt for the second generation.';
    await page!.fill('#polished-text', editedPrompt);
    await page!.click('#text-mode-panel button:has-text("生成视频")');
    const polishedJobId = await readVisibleTextJobId(page!);
    await waitForStableStatus(page!, polishedJobId, 'done');

    expect(comfyMock.uploadedImages).toEqual([]);
    expect(comfyMock.submittedPrompts).toHaveLength(2);
    const polishedGraph = comfyMock.submittedPrompts[1].prompt as Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;
    expect(polishedGraph['136'].class_type).toBe('MiniMaxH3ImageToVideo');
    expect(polishedGraph['136'].inputs.prompt).toBe(editedPrompt);
    expect(polishedGraph['136'].inputs).not.toHaveProperty('audio_vae');
    expect(polishedGraph['136'].inputs).not.toHaveProperty('ref_image_size');
    expect(polishedGraph['136'].inputs).not.toHaveProperty('ref_images');
    expect(
      Object.keys(polishedGraph['136'].inputs).filter((key) =>
        key.startsWith('ref_images.'),
      ),
    ).toEqual([]);
    expect(polishedGraph['226']).toBeUndefined();
    expect(polishedGraph['132'].inputs.value).toBe(7);
    expect(polishedGraph['269'].inputs.seed).toBe(314);
    expect(polishedGraph['124'].inputs.steps).toBe(9);
    expect(polishedGraph['180'].inputs.filename_prefix).toBe(
      `SMO-H3/${polishedJobId}`,
    );
    const polishedMp4 = (await readdir(
      join(outputDirectory, 'SMO-H3', polishedJobId),
    )).find((name) => name.endsWith('.mp4'));
    expect(polishedMp4).toBeDefined();

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    for (const [jobId, outputName] of [
      [originalJobId, originalMp4],
      [polishedJobId, polishedMp4],
    ] as const) {
      expect(existsSync(join(outputDirectory, 'SMO-H3', jobId, outputName!))).toBe(true);
      const work = page!.locator('.works-list article').filter({ hasText: jobId });
      await expect(work).toContainText('已完成');
      await expect(work.locator('video')).toBeVisible();
    }
  });

  test('1 图显式当前模特使用 Ref2VA 且只上传一张', async () => {
    const avatarName = 'E2E Text Avatar';
    const originalText = 'The current avatar waves in one explicit reference.';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await page!.fill('#original-text', 'Independent text-mode draft.');
    await page!.fill('#text-steps', '11');
    await page!.click('#reference-mode-tab');
    await expect(page!.locator('#reference-original-text')).toHaveValue('');
    await expect(page!.locator('#original-text')).toHaveValue(
      'Independent text-mode draft.',
    );
    await expect(page!.locator('#reference-mode-panel .reference-image-count'))
      .toHaveText('0 / 9');
    await expect(page!.locator('#reference-mode-panel .reference-image-preview img'))
      .toHaveCount(0);

    await page!.click('#reference-mode-panel button:has-text("使用当前模特")');
    await expect(page!.locator('#reference-mode-panel .reference-image-count'))
      .toHaveText('1 / 9');
    await expect(page!.locator('#reference-mode-panel .reference-image-preview img'))
      .toHaveCount(1);
    const [avatarPhotoName] = await readdir(join(dataDirectory, 'avatars'));
    expect(avatarPhotoName).toMatch(/^[0-9a-f-]{36}\.png$/);
    const managedAvatarPath = join(dataDirectory, 'avatars', avatarPhotoName);
    await expect(page!.locator('#reference-mode-panel .reference-image-filename'))
      .toHaveText(avatarPhotoName);
    expect(comfyMock.uploadedImages).toEqual([]);

    await page!.fill('#reference-original-text', originalText);
    await page!.fill('#reference-duration', '6');
    await page!.fill('#reference-seed', '271');
    await page!.fill('#reference-steps', '10');
    await page!.click('#text-mode-tab');
    await expect(page!.locator('#original-text')).toHaveValue(
      'Independent text-mode draft.',
    );
    await expect(page!.locator('#text-steps')).toHaveValue('11');
    await page!.click('#reference-mode-tab');
    await expect(page!.locator('#reference-original-text')).toHaveValue(originalText);
    await expect(page!.locator('#reference-mode-panel .reference-image-count'))
      .toHaveText('1 / 9');

    const requestsBefore = llmMock.requests.length;
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });
    await expect(page!.locator('#reference-polished-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const polishedText = await page!.inputValue('#reference-polished-text');
    expect(polishedText).toContain('subject_definitions:');

    const llmRequest = llmMock.requests
      .slice(requestsBefore)
      .find((request) => request.method === 'POST' && request.url === '/v1/chat/completions');
    expect(llmRequest).toBeDefined();
    const llmBody = JSON.parse(llmRequest!.body) as {
      messages: Array<{ role: string; content: string }>;
    };
    const llmUserContent = llmBody.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(llmUserContent).toContain('Input mode: REF2VA.');
    expect(llmUserContent).toContain('Reference labels: <Picture 1>.');
    expectNoLlmPathLeaks(llmBody.messages, [
      launchOptions.fileDialogPaths[0],
      managedAvatarPath,
    ]);

    await page!.click('#reference-original-tab');
    await expect(page!.locator('#reference-original-text')).toHaveValue(originalText);
    await page!.click('#reference-polished-tab');
    await expect(page!.locator('#reference-polished-text')).toHaveValue(polishedText);
    const editedPrompt = 'Polished one-reference prompt with no implicit second image.';
    await page!.fill('#reference-polished-text', editedPrompt);

    const previousCount = comfyMock.submittedPromptIds.length;
    await page!.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page!);
    await waitForStableStatus(page!, jobId, 'done');
    await expect(page!.getByLabel('生成视频结果')).toBeVisible();
    expect(comfyMock.submittedPromptIds).toHaveLength(previousCount + 1);
    expect(comfyMock.uploadedImages.map((image) => image.filename)).toEqual([
      `${jobId}-0.png`,
    ]);
    const graph = comfyMock.submittedPrompts[previousCount].prompt as Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;
    expect(graph['136'].class_type).toBe('MiniMaxH3ReferenceToVideo');
    expect(graph['136'].inputs.prompt).toBe(editedPrompt);
    expect(graph['136'].inputs).not.toHaveProperty('ref_images');
    expect(
      Object.keys(graph['136'].inputs).filter((key) => key.startsWith('ref_images.')),
    ).toEqual(['ref_images.ref_image_0']);
    expect(graph['136'].inputs['ref_images.ref_image_0']).toEqual(['226', 0]);
    expect(graph['226']).toEqual({
      class_type: 'LoadImage',
      inputs: { image: `${jobId}-0.png` },
    });
    expect(graph.ref2).toBeUndefined();
    expect(graph['132'].inputs.value).toBe(6);
    expect(graph['269'].inputs.seed).toBe(271);
    expect(graph['124'].inputs.steps).toBe(10);
    expect(graph['180'].inputs.filename_prefix).toBe(`SMO-H3/${jobId}`);
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);
    const outputName = (await readdir(join(outputDirectory, 'SMO-H3', jobId)))
      .find((name) => name.endsWith('.mp4'));
    expect(outputName).toBeDefined();

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page!.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    await expect(work.locator('video')).toBeVisible();
    await waitForVideoReadyByJobId(page!, jobId);
  });

  test('9 张无模特参考图按顺序润色、上传并生成 Ref2VA', async () => {
    const referenceDirectory = join(tempDirectory!, 'video-references-9');
    await mkdir(referenceDirectory, { recursive: true });
    const referencePaths: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const referencePath = join(referenceDirectory, `reference-${index + 1}.png`);
      await sharp({
        create: {
          width: 96 + index,
          height: 128 + index,
          channels: 3,
          background: {
            r: 24 + index * 20,
            g: 180 - index * 12,
            b: 48 + index * 16,
          },
        },
      }).png().toFile(referencePath);
      referencePaths.push(referencePath);
    }
    const originalReferences = await Promise.all(
      referencePaths.map((referencePath) => readFile(referencePath)),
    );

    await app!.close();
    app = undefined;
    page = undefined;
    app = await launchApp({ ...launchOptions, fileDialogPaths: referencePaths });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await expect(page).toHaveTitle('SMO.H3 Studio');
    await saveLlmProfile(page, llmMock.baseUrl);
    await openStudio(page);
    await page.click('#reference-mode-tab');

    for (const index of referencePaths.keys()) {
      const selectButton = page.locator(
        '#reference-mode-panel button:has-text("选择参考图")',
      );
      await expect(selectButton).toBeEnabled();
      await selectButton.click();
      await expect(page.locator('#reference-mode-panel .reference-image-count'))
        .toHaveText(`${index + 1} / 9`);
      await expect(page.locator('#reference-mode-panel .reference-image-preview img'))
        .toHaveCount(index + 1);
      const preview = page.getByRole('img', {
        name: `参考图 ${index + 1}：reference-${index + 1}.png`,
      });
      await expect(preview).toBeVisible();
      await expect.poll(() =>
        preview.evaluate((element) => (element as HTMLImageElement).naturalWidth),
      ).toBe(96 + index);
    }
    await expect(page.locator('#reference-mode-panel .reference-image-filename'))
      .toHaveText(referencePaths.map((_, index) => `reference-${index + 1}.png`));
    await expect(
      page.locator('#reference-mode-panel button:has-text("选择参考图")'),
    ).toBeDisabled();

    const originalText = 'Nine ordered references with no avatar and no path leakage.';
    await page.fill('#reference-original-text', originalText);
    await page.fill('#reference-duration', '11');
    await page.fill('#reference-seed', '999');
    await page.fill('#reference-steps', '12');
    const requestsBefore = llmMock.requests.length;
    await page.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });
    const llmRequest = llmMock.requests
      .slice(requestsBefore)
      .find((request) => request.method === 'POST' && request.url === '/v1/chat/completions');
    expect(llmRequest).toBeDefined();
    const llmBody = JSON.parse(llmRequest!.body) as {
      messages: Array<{ role: string; content: string }>;
    };
    const llmUserContent = llmBody.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(llmUserContent).toContain('Input mode: REF2VA.');
    expect(llmUserContent).toContain(
      `Reference labels: ${Array.from(
        { length: 9 },
        (_, index) => `<Picture ${index + 1}>`,
      ).join(', ')}.`,
    );
    expectNoLlmPathLeaks(llmBody.messages, referencePaths);

    const editedPrompt = 'Polished nine-reference prompt in the selected order.';
    await page.fill('#reference-polished-text', editedPrompt);
    await page.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page);
    await waitForStableStatus(page, jobId, 'done');

    expect(comfyMock.submittedPrompts).toHaveLength(1);
    expect(comfyMock.uploadedImages.map((image) => image.filename)).toEqual(
      Array.from({ length: 9 }, (_, index) => `${jobId}-${index}.png`),
    );
    for (const [index, uploadedImage] of comfyMock.uploadedImages.entries()) {
      const sourceBytes = await readFile(referencePaths[index]);
      expect(sourceBytes.length).toBeGreaterThan(0);
      expect(uploadedImage.data.length).toBeGreaterThan(0);
      expect(uploadedImage.data.equals(sourceBytes)).toBe(true);
    }
    const graph = comfyMock.submittedPrompts[0].prompt as Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;
    expect(graph['136'].class_type).toBe('MiniMaxH3ReferenceToVideo');
    expect(graph['136'].inputs).toMatchObject({
      prompt: editedPrompt,
      ref_image_size: 'match',
      audio_vae: ['184', 0],
    });
    expect(graph['136'].inputs).not.toHaveProperty('ref_images');
    expect(
      Object.keys(graph['136'].inputs).filter((key) => key.startsWith('ref_images.')),
    ).toEqual(
      Array.from({ length: 9 }, (_, index) => `ref_images.ref_image_${index}`),
    );
    for (let index = 0; index < 9; index += 1) {
      const nodeId = index === 0 ? '226' : `ref${index + 1}`;
      expect(graph['136'].inputs[`ref_images.ref_image_${index}`]).toEqual([nodeId, 0]);
      expect(graph[nodeId]).toEqual({
        class_type: 'LoadImage',
        inputs: { image: `${jobId}-${index}.png` },
      });
    }
    expect(graph.ref1).toBeUndefined();
    expect(graph.ref10).toBeUndefined();
    expect(graph['132'].inputs.value).toBe(11);
    expect(graph['269'].inputs.seed).toBe(999);
    expect(graph['124'].inputs.steps).toBe(12);
    expect(graph['180'].inputs.filename_prefix).toBe(`SMO-H3/${jobId}`);
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);
    for (const [index, referencePath] of referencePaths.entries()) {
      expect(await readFile(referencePath)).toEqual(originalReferences[index]);
    }
    const outputName = (await readdir(join(outputDirectory, 'SMO-H3', jobId)))
      .find((name) => name.endsWith('.mp4'));
    expect(outputName).toBeDefined();

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    await expect(work.locator('video')).toBeVisible();
  });

  test('audio digital human', async () => {
    const avatarName = 'E2E Audio Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);
    await page!.click('#audio-mode-tab');
    await page!.click('#audio-mode-panel button:has-text("选择音频")');
    await expect(page!.locator('.audio-file')).toContainText('voice.mp3');
    await expect(page!.locator('audio[src^="smo-media://"]')).toBeVisible();
    await page!.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return audio !== null && Number.isFinite(audio.duration) && audio.duration > 0;
    });

    await page!.fill('#audio-prompt', 'She speaks with a calm expression.');
    await page!.fill('#audio-trim', '1');
    await page!.fill('#audio-duration', '6');
    const requestsBefore = llmMock.requests.length;
    await page!.click('#audio-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#audio-polished-tab')).toBeEnabled({ timeout: 30_000 });
    await expect(page!.locator('#audio-polished-tab')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const editedPrompt = 'Edited audio digital human prompt used for generation.';
    await page!.fill('#audio-polished-text', editedPrompt);

    const llmRequest = llmMock.requests
      .slice(requestsBefore)
      .find((request) => request.method === 'POST' && request.url === '/v1/chat/completions');
    expect(llmRequest).toBeDefined();
    const llmBody = JSON.parse(llmRequest!.body) as {
      messages: Array<{ role: string; content: string }>;
    };
    const llmUserContent = llmBody.messages.find((message) => message.role === 'user')?.content;
    expect(llmUserContent).toContain('Reference labels: <Picture 1>, <Audio 1>.');
    expect(llmUserContent).not.toContain('audioPath');
    expect(llmUserContent).not.toContain(launchOptions.fileDialogPaths[2]);

    const previousCount = comfyMock.submittedPromptIds.length;
    await page!.click('#audio-mode-panel button:has-text("生成视频")');
    const jobLocator = page!.locator(
      '#audio-mode-panel section[aria-label="任务状态"]:visible code',
    );
    await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
    const jobId = (await jobLocator.textContent())!;
    await waitForStableStatus(page!, jobId, 'done');
    expect(comfyMock.submittedPromptIds).toHaveLength(previousCount + 1);
    const submitted = comfyMock.submittedPrompts[previousCount];
    const promptNode = submitted.prompt['42'] as { inputs: { prompt: string } };
    expect(promptNode.inputs.prompt).toBe(editedPrompt);
  });

  test('multi-model image workbench：多模型切换、顺序批次、模板与最近图像通过真实 Electron 串联', async () => {
    const testInfo = test.info();
    const accent = await sharp({
      create: {
        width: 256,
        height: 512,
        channels: 3,
        background: { r: 218, g: 190, b: 64 },
      },
    }).png().toBuffer();
    const png = await sharp({
      create: {
        width: 512,
        height: 512,
        channels: 3,
        background: { r: 32, g: 148, b: 112 },
      },
    }).composite([{ input: accent, top: 0, left: 0 }]).png().toBuffer();
    const modelDirectory = join(tempDirectory!, 'empty-image-models');

    await app!.close();
    app = undefined;
    page = undefined;
    await writeReadyEnvironment({
      dataDirectory,
      installRoot: join(tempDirectory!, 'environment'),
      modelDirectory,
      outputDirectory,
    });
    imageServiceProbeEntry = await createImageServiceProbeEntry();
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: [],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await installMultiModelImageBackendProbe(app, {
      outputDirectory,
      pngBase64: png.toString('base64'),
    });
    await page.reload();
    await expect(page).toHaveTitle('SMO.H3 Studio');

    await page.click('#studio-image-button');
    const imagePanel = page.locator('#image-main-panel');
    await expect(imagePanel).toBeVisible();
    await expect(imagePanel.getByLabel('当前模型')).toBeEnabled();
    await expect(imagePanel.getByLabel('当前模型').locator('option')).toHaveCount(3);

    await imagePanel.getByLabel('当前模型').selectOption('krea2-turbo');
    await expect(page.locator('.image-model-ready')).toContainText('Krea 2 Turbo 已就绪');
    await expect(page.locator('.image-model-metadata')).toContainText('Comfy-Org/Krea-2');
    await expect(imagePanel.getByLabel('采样步数')).toHaveValue('8');
    await imagePanel.getByLabel('生成数量').fill('3');
    await imagePanel.getByLabel('种子方式').selectOption('increment');
    await imagePanel.getByLabel('随机种子').fill('42');

    const parametersBeforeTemplate = await page.evaluate(() => {
      const value = (label: string): string => {
        const element = Array.from(document.querySelectorAll('label'))
          .find((candidate) => candidate.textContent === label)
          ?.control as HTMLInputElement | HTMLSelectElement | null;
        if (!element) throw new Error(`Missing field ${label}`);
        return element.value;
      };
      return {
        model: value('当前模型'),
        count: value('生成数量'),
        seedMode: value('种子方式'),
        seed: value('随机种子'),
        steps: value('采样步数'),
        aspect: value('图像比例'),
        resolution: value('分辨率'),
      };
    });
    await imagePanel.getByLabel('选择模板').selectOption('product');
    await imagePanel.getByRole('button', { name: '应用模板', exact: true }).click();
    const templatePrompt = '简洁背景的产品商业摄影，主体完整，材质清晰，柔和棚拍光，构图留白';
    await expect(imagePanel.getByLabel('图像提示词')).toHaveValue(templatePrompt);
    expect(await page.evaluate(() => {
      const value = (label: string): string => {
        const element = Array.from(document.querySelectorAll('label'))
          .find((candidate) => candidate.textContent === label)
          ?.control as HTMLInputElement | HTMLSelectElement | null;
        if (!element) throw new Error(`Missing field ${label}`);
        return element.value;
      };
      return {
        model: value('当前模型'),
        count: value('生成数量'),
        seedMode: value('种子方式'),
        seed: value('随机种子'),
        steps: value('采样步数'),
        aspect: value('图像比例'),
        resolution: value('分辨率'),
      };
    })).toEqual(parametersBeforeTemplate);
    expect(comfyMock.submittedPrompts).toHaveLength(0);

    await imagePanel.getByRole('button', { name: '生成图像' }).click();
    await expect(imagePanel.getByLabel('当前批次进度')).toContainText('3 / 3');
    await expect(imagePanel.getByLabel('当前批次进度')).toContainText('已完成 3 张');
    expect(comfyMock.submittedPrompts).toHaveLength(3);
    expect(comfyMock.submittedPrompts.map((entry) =>
      (entry.prompt as ComfyGraph)['3'].inputs.seed,
    )).toEqual([42, 43, 44]);
    for (const entry of comfyMock.submittedPrompts) {
      const graph = entry.prompt as ComfyGraph;
      expect(graph['11'].inputs.type).toBe('krea2');
      expect(graph['3'].inputs.steps).toBe(8);
      expect(graph['6'].inputs.text).toBe(templatePrompt);
      expect(graph['14'].inputs.format).toBe('png');
    }

    const probeAfterKrea = await readMultiModelImageProbe(app);
    expect(probeAfterKrea.submissions.map((entry) => entry.activeJobsAtSubmit))
      .toEqual([1, 1, 1]);
    expect(probeAfterKrea.submissions.map((entry) => entry.activeWaitsAtSubmit))
      .toEqual([0, 0, 0]);
    expect(probeAfterKrea.maxActiveWaits).toBe(1);
    expect(probeAfterKrea.completionOrder).toEqual(
      probeAfterKrea.submissions.map((entry) => entry.workId),
    );
    expect(new Set(probeAfterKrea.submissions.map((entry) => entry.promptId)).size)
      .toBe(3);

    const kreaWorks = (await page.evaluate(
      () => (window as unknown as SmoGlobal).smo.works.list(),
    )).filter((work) => work.mode === 'image').sort(
      (left, right) => Number(left.metadata?.batchIndex) - Number(right.metadata?.batchIndex),
    );
    expect(kreaWorks).toHaveLength(3);
    expect(new Set(kreaWorks.map((work) => work.id)).size).toBe(3);
    expect(new Set(kreaWorks.map((work) => work.outputPath)).size).toBe(3);
    expect(kreaWorks.map((work) => work.status)).toEqual(['done', 'done', 'done']);
    expect(kreaWorks.map((work) => work.metadata?.batchIndex)).toEqual([1, 2, 3]);
    expect(kreaWorks.map((work) => work.metadata?.batchTotal)).toEqual([3, 3, 3]);
    expect(kreaWorks.map((work) => work.metadata?.batchBaseSeed)).toEqual([42, 42, 42]);
    expect(kreaWorks.map((work) => work.metadata?.batchSeedMode)).toEqual([
      'increment',
      'increment',
      'increment',
    ]);
    expect(new Set(kreaWorks.map((work) => work.metadata?.batchId)).size).toBe(1);
    expect(kreaWorks[0].metadata?.batchId).toBeTruthy();
    for (const work of kreaWorks) {
      expect(work.metadata?.modelId).toBe('krea2-turbo');
      expect(work.metadata?.workflowVersion).toBe('krea2-turbo.json');
      expect(work.outputPath).toBeTruthy();
      expect(existsSync(work.outputPath!)).toBe(true);
      expect(await sharp(work.outputPath!).metadata()).toMatchObject({ format: 'png' });
    }

    await imagePanel.getByLabel('当前模型').selectOption('anima-turbo');
    await expect(page.locator('.image-model-ready')).toContainText('Anima Turbo 已就绪');
    await expect(page.locator('.image-model-metadata')).toContainText('circlestone-labs/Anima');
    await imagePanel.getByLabel('生成数量').fill('1');
    await imagePanel.getByRole('button', { name: '生成图像' }).click();
    await expect(imagePanel.getByLabel('当前批次进度')).toContainText('1 / 1');
    await expect(imagePanel.getByLabel('当前批次进度')).toContainText('已完成 1 张');
    expect(comfyMock.submittedPrompts).toHaveLength(4);
    const lastGraph = comfyMock.submittedPrompts.at(-1)!.prompt as ComfyGraph;
    expect(lastGraph['71'].inputs.type).toBe('stable_diffusion');
    expect(lastGraph['76'].inputs.steps).toBe(8);
    expect(lastGraph['75'].inputs.text).toBe(
      'worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia',
    );
    expect(lastGraph['77'].inputs.text).toBe(templatePrompt);
    expect(lastGraph['79'].inputs.format).toBe('png');

    const worksAfterAnima = await page.evaluate(
      () => (window as unknown as SmoGlobal).smo.works.list(),
    );
    expect(worksAfterAnima.filter((work) => work.mode === 'image')).toHaveLength(4);
    const animaWork = worksAfterAnima.find(
      (work) => work.metadata?.modelId === 'anima-turbo',
    );
    expect(animaWork).toMatchObject({
      status: 'done',
      metadata: {
        modelId: 'anima-turbo',
        workflowVersion: 'anima-turbo.json',
        batchIndex: 1,
        batchTotal: 1,
      },
    });

    const recentKrea = page.locator('.recent-image-item').filter({
      hasText: kreaWorks[0].id,
    });
    await expect(recentKrea).toBeVisible();
    await recentKrea.getByRole('button', { name: '收藏', exact: true }).click();
    await expect(recentKrea.getByRole('button', { name: '取消收藏', exact: true }))
      .toBeVisible();
    await imagePanel.getByRole('button', { name: '已收藏', exact: true }).click();
    await expect(page.locator('.recent-image-item')).toHaveCount(1);
    await recentKrea.getByRole('button', { name: '复用参数', exact: true }).click();
    await expect(imagePanel.getByLabel('当前模型')).toHaveValue('krea2-turbo');
    await expect(imagePanel.getByLabel('图像提示词')).toHaveValue(templatePrompt);
    await expect(imagePanel.getByLabel('生成数量')).toHaveValue('3');
    await expect(imagePanel.getByLabel('种子方式')).toHaveValue('increment');
    await expect(imagePanel.getByLabel('随机种子')).toHaveValue('42');
    await expect(imagePanel.getByLabel('采样步数')).toHaveValue('8');
    await expect(imagePanel.getByLabel('分辨率')).toHaveValue('reuse');
    expect(comfyMock.submittedPrompts).toHaveLength(4);
    expect(await page.evaluate(
      () => (window as unknown as SmoGlobal).smo.works.list(),
    )).toHaveLength(4);

    await imagePanel.getByRole('button', { name: '打开输出目录', exact: true }).click();
    await expect.poll(async () =>
      (await readMultiModelImageProbe(app!)).revealRequests,
    ).toEqual([null]);
    expect(comfyMock.submittedPrompts).toHaveLength(4);
    await expect.poll(() => recentKrea.locator('img').evaluate(
      (element) => (element as HTMLImageElement).naturalWidth,
    )).toBeGreaterThan(0);

    const outputPath = kreaWorks[0].outputPath!;
    const downloadedPath = testInfo.outputPath(`downloaded-${basename(outputPath)}`);
    await app.evaluate(async ({ dialog }, targetPath) => {
      const probeGlobal = process as unknown as {
        __smoImageDownloadOriginalDialog?: typeof dialog.showSaveDialog;
        __smoImageDownloadDialogCalls?: number;
      };
      probeGlobal.__smoImageDownloadOriginalDialog = dialog.showSaveDialog;
      probeGlobal.__smoImageDownloadDialogCalls = 0;
      dialog.showSaveDialog = async () => {
        probeGlobal.__smoImageDownloadDialogCalls! += 1;
        return { canceled: false, filePath: targetPath };
      };
    }, downloadedPath);
    try {
      await recentKrea.getByRole('button', { name: '下载', exact: true }).click();
      await expect(recentKrea.getByText('下载完成', { exact: true })).toBeVisible();
      await expect.poll(() => existsSync(downloadedPath)).toBe(true);
      const [downloadedPng, workPng] = await Promise.all([
        readFile(downloadedPath),
        readFile(outputPath),
      ]);
      expect(downloadedPng.equals(workPng)).toBe(true);
      await assertNonBlankScreenshot(downloadedPath);
      expect(await app.evaluate(() => {
        const probeGlobal = process as unknown as {
          __smoImageDownloadDialogCalls?: number;
        };
        return probeGlobal.__smoImageDownloadDialogCalls ?? 0;
      })).toBe(1);
      expect(comfyMock.submittedPrompts).toHaveLength(4);
      expect(await page.evaluate(
        () => (window as unknown as SmoGlobal).smo.works.list(),
      )).toHaveLength(4);
    } finally {
      await app.evaluate(({ dialog }) => {
        const probeGlobal = process as unknown as {
          __smoImageDownloadOriginalDialog?: typeof dialog.showSaveDialog;
          __smoImageDownloadDialogCalls?: number;
        };
        if (probeGlobal.__smoImageDownloadOriginalDialog !== undefined) {
          dialog.showSaveDialog = probeGlobal.__smoImageDownloadOriginalDialog;
        }
        delete probeGlobal.__smoImageDownloadOriginalDialog;
        delete probeGlobal.__smoImageDownloadDialogCalls;
      });
    }

    for (const viewport of [
      { width: 1280, height: 820 },
      { width: 960, height: 640 },
    ]) {
      await setViewport(app, page, viewport.width, viewport.height);
      await page.locator('.main-content').evaluate((element) => {
        element.scrollTo({ top: 0, left: 0 });
      });
      await assertMultiModelImageLayout(page, viewport);
      const screenshot = testInfo.outputPath(
        `multi-model-image-${viewport.width}x${viewport.height}.png`,
      );
      await page.screenshot({ path: screenshot });
      await assertNonBlankScreenshot(screenshot);
    }

    const finalProbe = await readMultiModelImageProbe(app);
    expect(finalProbe.installRequests).toEqual([]);
    expect(finalProbe.submissions).toHaveLength(4);
    expect(await readdir(modelDirectory, { recursive: true })).toEqual([]);
  });

  for (const scenario of [
    {
      slug: 'landscape',
      label: '横图',
      width: 1376,
      height: 768,
      aspect: '16:9 (Widescreen)',
    },
    {
      slug: 'portrait',
      label: '竖图',
      width: 768,
      height: 1376,
      aspect: '9:16 (Portrait Widescreen)',
    },
  ] as const) {
  test(`图像生成使用模拟 ComfyUI PNG 并在作品页保持原始比例（${scenario.label}）`, async () => {
    const testInfo = test.info();
    const png = await sharp({
      create: {
        width: scenario.width,
        height: scenario.height,
        channels: 3,
        background: { r: 24, g: 150, b: 112 },
      },
    }).png().toBuffer();

    await app!.close();
    app = undefined;
    page = undefined;
    imageServiceProbeEntry = await createImageServiceProbeEntry();
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: [],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await installImageBackendProbe(app, {
      outputDirectory,
      pngBase64: png.toString('base64'),
    });
    await page.reload();
    await expect(page).toHaveTitle('SMO.H3 Studio');
    await setViewport(app, page, 1280, 820);

    await page.click('#studio-image-button');
    await expect(page.locator('#image-main-panel')).toBeVisible();
    await expect(page.locator('.person-preview:visible')).toHaveCount(0);
    await expect(page.locator('#image-main-panel button:has-text("生成图像")')).toBeEnabled();
    const prompt = `A clean geometric ${scenario.label} image from the simulated backend.`;
    await page.fill('#text-image-prompt', prompt);
    await page.selectOption('#image-aspect', scenario.aspect);
    await page.selectOption('#image-resolution', '1');
    await page.fill('#image-seed', '7');
    await page.fill('#image-steps', '30');
    await page.click('#image-main-panel button:has-text("生成图像")');

    const jobLocator = page.locator(
      '#image-main-panel section[aria-label="任务状态"] code',
    );
    await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
    const jobId = (await jobLocator.textContent())!;
    await waitForStableStatus(page, jobId, 'done');
    const imageResult = page.getByLabel('生成图像结果');
    await expect(imageResult).toBeVisible();
    await expect.poll(() => imageResult.evaluate((element) => ({
      complete: (element as HTMLImageElement).complete,
      width: (element as HTMLImageElement).naturalWidth,
      height: (element as HTMLImageElement).naturalHeight,
    }))).toEqual({
      complete: true,
      width: scenario.width,
      height: scenario.height,
    });
    const outputPath = join(outputDirectory, 'SMO-Image', `${jobId}_00001.png`);
    expect(existsSync(outputPath)).toBe(true);

    const submitted = await app.evaluate(() => {
      const probeGlobal = process as unknown as {
        __smoImageE2eGraph?: Record<string, { inputs: Record<string, unknown> }>;
      };
      return {
        prompt: probeGlobal.__smoImageE2eGraph?.['452']?.inputs,
        latent: probeGlobal.__smoImageE2eGraph?.['456']?.inputs,
        sampler: probeGlobal.__smoImageE2eGraph?.['458']?.inputs,
      };
    });
    expect(submitted.prompt).toMatchObject({
      prompt,
    });
    expect(submitted.latent).toMatchObject({ width: scenario.width, height: scenario.height });
    expect(submitted.sampler).toMatchObject({ seed: 7, steps: 30 });
    expect(await sharp(outputPath).metadata()).toMatchObject({
      width: scenario.width,
      height: scenario.height,
      format: 'png',
    });

    const beforeWindowCycle = await readImageFormAcceptanceState(page);
    expect(beforeWindowCycle).toMatchObject({
      prompt,
      aspect: scenario.aspect,
      resolution: '1',
      seed: '7',
      steps: '30',
      jobId,
      resultReady: true,
    });

    const boundsBeforeMaximize = await readWindowBounds(app);
    await page.getByRole('button', { name: '最大化', exact: true }).click();
    await expect(page.getByRole('button', { name: '还原', exact: true })).toBeVisible();
    await expect.poll(() => readWindowMaximized(page!)).toBe(true);
    expect(await readImageFormAcceptanceState(page)).toEqual(beforeWindowCycle);

    await page.getByRole('button', { name: '还原', exact: true }).click();
    await expect(page.getByRole('button', { name: '最大化', exact: true })).toBeVisible();
    await expect.poll(() => readWindowMaximized(page!)).toBe(false);
    await expect.poll(async () => {
      const restored = await readWindowBounds(app!);
      return {
        x: Math.abs(restored.x - boundsBeforeMaximize.x) <= 2,
        y: Math.abs(restored.y - boundsBeforeMaximize.y) <= 2,
        width: Math.abs(restored.width - boundsBeforeMaximize.width) <= 2,
        height: Math.abs(restored.height - boundsBeforeMaximize.height) <= 2,
      };
    }).toEqual({ x: true, y: true, width: true, height: true });
    expect(await readImageFormAcceptanceState(page)).toEqual(beforeWindowCycle);
    await setViewport(app, page, 1280, 820);
    expect(await readImageFormAcceptanceState(page)).toEqual(beforeWindowCycle);

    for (const viewport of [
      { width: 1280, height: 820 },
      { width: 1920, height: 1080 },
      { width: 960, height: 640 },
      { width: 960, height: 820 },
      { width: 1280, height: 640 },
    ]) {
      await setViewport(app, page, viewport.width, viewport.height);
      expect(await readImageFormAcceptanceState(page)).toEqual(beforeWindowCycle);
      // Measure each viewport from a known unscrolled baseline.
      await page.locator('.main-content').evaluate((element) => {
        element.scrollTo({ top: 0, left: 0 });
      });
      await expect.poll(() => page!.locator('.main-content').evaluate(
        (element) => element.scrollTop,
      )).toBe(0);
      await assertImageWorkspaceLayout(
        page,
        jobId,
        { width: scenario.width, height: scenario.height },
        viewport,
      );
      if (viewport.width === 960) {
        await page.locator('#image-main-panel .studio-output-pane').scrollIntoViewIfNeeded();
      }
      await page.screenshot({
        path: testInfo.outputPath(`image-${scenario.slug}-${viewport.width}x${viewport.height}.png`),
      });
    }

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    const image = work.getByRole('img', { name: `作品图像 ${jobId}` });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element) => ({
      complete: (element as HTMLImageElement).complete,
      width: (element as HTMLImageElement).naturalWidth,
      height: (element as HTMLImageElement).naturalHeight,
    }))).toEqual({
      complete: true,
      width: scenario.width,
      height: scenario.height,
    });
    const display = await image.evaluate((element) => {
      const imageElement = element as HTMLImageElement;
      const rect = imageElement.getBoundingClientRect();
      return {
        naturalRatio: imageElement.naturalWidth / imageElement.naturalHeight,
        renderedRatio: rect.width / rect.height,
        objectFit: getComputedStyle(imageElement).objectFit,
      };
    });
    expect(display.naturalRatio).toBeCloseTo(scenario.width / scenario.height, 5);
    expect(display.renderedRatio).toBeCloseTo(display.naturalRatio, 2);
    expect(display.objectFit).toBe('contain');

    const avatarName = jobId.slice(0, 8);
    const originalBytes = await readFile(outputPath);
    await work.getByRole('button', { name: '导入数字模特', exact: true }).click();
    await expect(page.getByRole('heading', { name: '数字模特', exact: true })).toBeVisible();
    const avatarList = page.locator('.avatar-list');
    const importedAvatar = avatarList.locator('article').filter({ hasText: avatarName });
    await expect(importedAvatar).toHaveCount(1);
    await expect(importedAvatar.getByRole('button', { name: '当前模特' })).toBeDisabled();

    const firstAvatarPhotos = await readdir(join(dataDirectory, 'avatars'));
    expect(firstAvatarPhotos).toHaveLength(1);
    const firstCopyPath = join(dataDirectory, 'avatars', firstAvatarPhotos[0]);
    expect(firstCopyPath).not.toBe(outputPath);
    expect(await readFile(firstCopyPath)).toEqual(originalBytes);
    expect(await readFile(outputPath)).toEqual(originalBytes);

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    await expect(work).toBeVisible();
    await work.getByRole('button', { name: '导入数字模特', exact: true }).click();
    await expect(avatarList.locator('article')).toHaveCount(2);
    await expect(avatarList.getByRole('button', { name: '当前模特' })).toHaveCount(1);
    const secondAvatarPhotos = await readdir(join(dataDirectory, 'avatars'));
    expect(secondAvatarPhotos).toHaveLength(2);
    expect(new Set(secondAvatarPhotos).size).toBe(2);
    for (const photo of secondAvatarPhotos) {
      expect(await readFile(join(dataDirectory, 'avatars', photo))).toEqual(originalBytes);
    }
    expect(await readFile(outputPath)).toEqual(originalBytes);
  });
  }

  test('参考生图 1 张横图按 1MP 端到端验收', async () => {
    const referenceDirectory = join(tempDirectory!, 'references');
    await mkdir(referenceDirectory, { recursive: true });
    const referencePath = join(referenceDirectory, 'reference-1.png');
    await sharp({
      create: {
        width: 1600,
        height: 900,
        channels: 3,
        background: { r: 32, g: 120, b: 196 },
      },
    }).png().toFile(referencePath);
    const originalReference = await readFile(referencePath);
    const outputPng = await sharp({
      create: {
        width: 1376,
        height: 768,
        channels: 3,
        background: { r: 24, g: 150, b: 112 },
      },
    }).png().toBuffer();

    await app!.close();
    app = undefined;
    page = undefined;
    imageServiceProbeEntry = await createImageServiceProbeEntry();
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: [referencePath],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await installImageBackendProbe(app, {
      outputDirectory,
      pngBase64: outputPng.toString('base64'),
    });
    await page.reload();
    await expect(page).toHaveTitle('SMO.H3 Studio');

    const prompt = 'One ordered landscape reference at 1MP.';
    await page.click('#studio-image-button');
    await page.fill('#text-image-prompt', prompt);
    await page.click('#reference-image-tab');
    await page.fill('#reference-image-prompt', prompt);
    await page.getByRole('button', { name: '选择参考图', exact: true }).click();
    const referencePreview = page.getByRole('img', {
      name: '参考图 1：reference-1.png',
    });
    await expect(referencePreview).toBeVisible();
    await expect.poll(() =>
      referencePreview.evaluate((element) => (element as HTMLImageElement).naturalWidth),
    ).toBe(1600);

    await page.click('#text-image-tab');
    await expect(page.locator('#text-image-prompt')).toHaveValue(prompt);
    await page.click('#reference-image-tab');
    await expect(page.locator('#reference-image-prompt')).toHaveValue(prompt);
    await expect(page.locator('#image-main-panel .reference-image-preview img')).toHaveCount(1);
    await expect(referencePreview).toBeVisible();
    await page.selectOption('#image-resolution', '1');
    await expect(page.locator('#image-resolution')).toHaveValue('1');
    await expect(page.locator('#image-main-panel .form-notice')).toContainText(
      '输出 1376 × 768 px',
    );
    await page.fill('#image-seed', '71');
    await page.fill('#image-steps', '28');
    await expect(page.locator('#image-main-panel .button-generate')).toBeEnabled();
    await page.locator('#image-main-panel .button-generate').click();

    const jobLocator = page.locator(
      '#image-main-panel section[aria-label="任务状态"] code',
    );
    await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
    const jobId = (await jobLocator.textContent())!;
    await waitForStableStatus(page, jobId, 'done');
    const outputPath = join(outputDirectory, 'SMO-Image', `${jobId}_00001.png`);
    expect(existsSync(outputPath)).toBe(true);

    const probe = await app.evaluate(() => {
      const probeGlobal = process as unknown as {
        __smoImageE2eGraph?: Record<string, {
          class_type: string;
          inputs: Record<string, unknown>;
        }>;
        __smoImageE2eUploads?: Array<{
          filePath: string;
          kind: string;
        }>;
      };
      return {
        graph: probeGlobal.__smoImageE2eGraph,
        uploads: probeGlobal.__smoImageE2eUploads,
      };
    });
    expect(probe.graph).toBeDefined();
    expect(probe.uploads).toEqual([
      {
        filePath: join(dataDirectory, 'uploads', `${jobId}-0.png`),
        kind: 'image',
      },
    ]);
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);
    expect(await readFile(referencePath)).toEqual(originalReference);

    const graph = probe.graph!;
    expect(graph.ref1).toEqual({
      class_type: 'LoadImage',
      inputs: { image: 'uploaded-1.png' },
    });
    expect(graph.ref2).toBeUndefined();
    expect(graph['452'].inputs).toMatchObject({
      prompt,
      vae: ['454', 0],
      resolution: 1024,
      'images.image_1': ['ref1', 0],
    });
    expect(graph['452'].inputs).not.toHaveProperty('images');
    expect(graph['458'].inputs).toMatchObject({
      latent_image: ['452', 2],
      seed: 71,
      steps: 28,
    });
    expect(graph['461'].inputs).toMatchObject({
      filename_prefix: `SMO-Image/${jobId}`,
      format: 'png',
    });
    expect(reachableImageNodeIds(graph, '461')).not.toContain('456');

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    const outputImage = work.getByRole('img', { name: `作品图像 ${jobId}` });
    await expect(outputImage).toBeVisible();
    await expect.poll(() => outputImage.evaluate((element) => ({
      width: (element as HTMLImageElement).naturalWidth,
      height: (element as HTMLImageElement).naturalHeight,
    }))).toEqual({ width: 1376, height: 768 });
  });

  test('参考生图 4 张首图方形按 4MP 端到端验收', async () => {
    const referenceDirectory = join(tempDirectory!, 'references-4');
    await mkdir(referenceDirectory, { recursive: true });
    const referenceDefinitions = [
      { width: 1200, height: 1200, background: { r: 32, g: 120, b: 196 } },
      { width: 1600, height: 900, background: { r: 196, g: 80, b: 32 } },
      { width: 900, height: 1600, background: { r: 48, g: 160, b: 96 } },
      { width: 1400, height: 1000, background: { r: 160, g: 64, b: 144 } },
    ];
    const referencePaths: string[] = [];
    for (const [index, definition] of referenceDefinitions.entries()) {
      const referencePath = join(referenceDirectory, `reference-${index + 1}.png`);
      await sharp({
        create: { ...definition, channels: 3 },
      }).png().toFile(referencePath);
      referencePaths.push(referencePath);
    }
    const originalReferences = await Promise.all(
      referencePaths.map((referencePath) => readFile(referencePath)),
    );
    const outputInset = await sharp({
      create: {
        width: 1024,
        height: 1024,
        channels: 3,
        background: { r: 224, g: 84, b: 48 },
      },
    }).png().toBuffer();
    const outputPng = await sharp({
      create: {
        width: 2048,
        height: 2048,
        channels: 3,
        background: { r: 24, g: 150, b: 112 },
      },
    })
      .composite([{ input: outputInset, top: 512, left: 512 }])
      .png()
      .toBuffer();

    await app!.close();
    app = undefined;
    page = undefined;
    imageServiceProbeEntry = await createImageServiceProbeEntry();
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: referencePaths,
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await installImageBackendProbe(app, {
      outputDirectory,
      pngBase64: outputPng.toString('base64'),
    });
    await page.reload();
    await expect(page).toHaveTitle('SMO.H3 Studio');

    const prompt = 'Four ordered references with a square first image at 4MP.';
    await page.click('#studio-image-button');
    await page.fill('#text-image-prompt', prompt);
    await page.click('#reference-image-tab');
    await page.fill('#reference-image-prompt', prompt);
    for (const [index, definition] of referenceDefinitions.entries()) {
      const selectButton = page.getByRole('button', {
        name: '选择参考图',
        exact: true,
      });
      await expect(selectButton).toBeEnabled();
      await selectButton.click();
      await expect(page.locator('#image-main-panel .reference-image-count')).toHaveText(
        `${index + 1} / 4`,
      );
      await expect(page.locator('#image-main-panel .reference-image-preview img'))
        .toHaveCount(index + 1);
      const preview = page.getByRole('img', {
        name: `参考图 ${index + 1}：reference-${index + 1}.png`,
      });
      await expect(preview).toBeVisible();
      await expect.poll(() =>
        preview.evaluate((element) => (element as HTMLImageElement).naturalWidth),
      ).toBe(definition.width);
    }
    await expect(page.locator('#image-main-panel .reference-image-filename')).toHaveText(
      referencePaths.map((_, index) => `reference-${index + 1}.png`),
    );
    await expect(
      page.getByRole('button', { name: '选择参考图', exact: true }),
    ).toBeDisabled();

    await page.click('#text-image-tab');
    await expect(page.locator('#text-image-prompt')).toHaveValue(prompt);
    await page.click('#reference-image-tab');
    await expect(page.locator('#reference-image-prompt')).toHaveValue(prompt);
    await expect(page.locator('#image-main-panel .reference-image-count')).toHaveText('4 / 4');
    await expect(page.locator('#image-main-panel .reference-image-preview img')).toHaveCount(4);
    await page.selectOption('#image-resolution', '4');
    await expect(page.locator('#image-resolution')).toHaveValue('4');
    await expect(page.locator('#image-main-panel .form-notice')).toContainText(
      '首图 1200 × 1200 px，输出 2048 × 2048 px',
    );
    await page.fill('#image-seed', '144');
    await page.fill('#image-steps', '32');

    await setViewport(app, page, 960, 640);
    await assertViewLayout(page, 'studio-reference-four-960x640', [
      '#reference-image-prompt',
      '#image-main-panel .reference-image-picker',
      '#image-resolution',
      '#image-steps',
      '#image-main-panel .button-generate',
    ]);

    await expect(page.locator('#image-main-panel .button-generate')).toBeEnabled();
    await page.locator('#image-main-panel .button-generate').click();
    const jobLocator = page.locator(
      '#image-main-panel section[aria-label="任务状态"] code',
    );
    await expect(jobLocator).toHaveText(/^[0-9a-f-]{36}$/);
    const jobId = (await jobLocator.textContent())!;
    await waitForStableStatus(page, jobId, 'done');
    const outputPath = join(outputDirectory, 'SMO-Image', `${jobId}_00001.png`);
    expect(existsSync(outputPath)).toBe(true);
    const outputMetadata = await sharp(outputPath).metadata();
    expect(outputMetadata).toMatchObject({ width: 2048, height: 2048, format: 'png' });
    const outputStats = await sharp(outputPath).stats();
    expect(outputStats.channels.some((channel) => channel.stdev > 0)).toBe(true);

    const probe = await app.evaluate(() => {
      const probeGlobal = process as unknown as {
        __smoImageE2eGraph?: Record<string, {
          class_type: string;
          inputs: Record<string, unknown>;
        }>;
        __smoImageE2eUploads?: Array<{
          filePath: string;
          kind: string;
        }>;
      };
      return {
        graph: probeGlobal.__smoImageE2eGraph,
        uploads: probeGlobal.__smoImageE2eUploads,
      };
    });
    expect(probe.uploads).toEqual(
      referencePaths.map((_, index) => ({
        filePath: join(dataDirectory, 'uploads', `${jobId}-${index}.png`),
        kind: 'image',
      })),
    );
    expect(await readdir(join(dataDirectory, 'uploads'))).toEqual([]);
    for (const [index, referencePath] of referencePaths.entries()) {
      expect(await readFile(referencePath)).toEqual(originalReferences[index]);
    }

    const graph = probe.graph!;
    expect(graph).toBeDefined();
    for (const index of [0, 1, 2, 3]) {
      expect(graph[`ref${index + 1}`]).toEqual({
        class_type: 'LoadImage',
        inputs: { image: `uploaded-${index + 1}.png` },
      });
    }
    expect(graph.ref5).toBeUndefined();
    expect(graph['452'].class_type).toBe('TextEncodeQwenImage21');
    expect(graph['452'].inputs).toMatchObject({
      prompt,
      vae: ['454', 0],
      resolution: 2048,
      'images.image_1': ['ref1', 0],
      'images.image_2': ['ref2', 0],
      'images.image_3': ['ref3', 0],
      'images.image_4': ['ref4', 0],
    });
    expect(graph['452'].inputs).not.toHaveProperty('images');
    expect(
      Object.keys(graph['452'].inputs).filter((key) => key.startsWith('images.')),
    ).toEqual([
      'images.image_1',
      'images.image_2',
      'images.image_3',
      'images.image_4',
    ]);
    expect(graph['454'].class_type).toBe('VAELoader');
    expect(graph['458'].inputs).toMatchObject({
      latent_image: ['452', 2],
      seed: 144,
      steps: 32,
    });
    expect(graph['461'].inputs).toMatchObject({
      filename_prefix: `SMO-Image/${jobId}`,
      format: 'png',
    });
    expect(graph['456'].class_type).toBe('EmptyLatentImage');
    expect(reachableImageNodeIds(graph, '461')).not.toContain('456');

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    const outputImage = work.getByRole('img', { name: `作品图像 ${jobId}` });
    await expect(outputImage).toBeVisible();
    await expect.poll(() => outputImage.evaluate((element) => ({
      width: (element as HTMLImageElement).naturalWidth,
      height: (element as HTMLImageElement).naturalHeight,
    }))).toEqual({ width: 2048, height: 2048 });

    const originalOutput = await readFile(outputPath);
    const avatarName = jobId.slice(0, 8);
    await work.getByRole('button', { name: '导入数字模特', exact: true }).click();
    await expect(page.getByRole('heading', { name: '数字模特', exact: true })).toBeVisible();
    const avatarList = page.locator('.avatar-list');
    const importedAvatar = avatarList.locator('article').filter({ hasText: avatarName });
    await expect(importedAvatar).toHaveCount(1);
    const avatarPhotos = await readdir(join(dataDirectory, 'avatars'));
    expect(avatarPhotos).toHaveLength(1);
    const importedAssetPath = join(dataDirectory, 'avatars', avatarPhotos[0]);
    expect(importedAssetPath).not.toBe(outputPath);
    expect(await readFile(importedAssetPath)).toEqual(originalOutput);
    expect(await readFile(outputPath)).toEqual(originalOutput);

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    await expect(work).toBeVisible();
    await work.getByRole('button', { name: `删除作品 ${jobId}` }).click();
    const dialog = page.getByRole('dialog', { name: '删除作品' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`${jobId}_00001.png`);
    await dialog.getByRole('button', { name: '确认删除' }).click();
    await expect(work).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(existsSync(outputPath)).toBe(false);
    expect(await readFile(importedAssetPath)).toEqual(originalOutput);
    expect(await readdir(join(dataDirectory, 'avatars'))).toEqual(avatarPhotos);
    for (const [index, referencePath] of referencePaths.entries()) {
      expect(await readFile(referencePath)).toEqual(originalReferences[index]);
    }
  });

  test('三脚猫发送真实附件并在重启后恢复旧会话、草稿和附件', async () => {
    const testInfo = test.info();
    const attachmentDirectory = join(tempDirectory!, 'sanmao-attachments');
    const imagePath = join(attachmentDirectory, 'reference.png');
    const textPath = join(attachmentDirectory, 'brief.txt');
    await mkdir(attachmentDirectory, { recursive: true });
    await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 32, g: 120, b: 110 },
      },
    }).png().toFile(imagePath);
    await writeFile(textPath, '重启后仍应可读取的附件内容', 'utf8');

    await app!.close();
    app = undefined;
    page = undefined;
    imageServiceProbeEntry = await createImageServiceProbeEntry();
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: [imagePath, textPath],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    type QueryInput = {
      prompt: string | AsyncIterable<unknown>;
      options: {
        effort?: string;
        maxTurns?: number;
        persistSession?: boolean;
        sessionId?: string;
        resume?: string;
        tools?: unknown;
      };
    };
    await expect.poll(() => app!.evaluate(() =>
      Object.hasOwn(process, '__smoImageE2eServices'),
    )).toBe(true);
    await app.evaluate(() => {
      const probe = process as unknown as {
        __smoImageE2eServices?: {
          sanmao: { queryImpl: (input: QueryInput) => AsyncIterable<unknown> };
        };
        __smoSanmaoQueries?: QueryInput[];
      };
      const services = probe.__smoImageE2eServices;
      if (!services) throw new Error('Sanmao service probe is unavailable');
      probe.__smoSanmaoQueries = [];
      services.sanmao.queryImpl = (input) => {
        probe.__smoSanmaoQueries!.push(input);
        return (async function* () {
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '这是模拟三脚猫回复' },
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '这是模拟三脚猫回复',
          };
        })();
      };
    });
    await page.reload();
    await page.evaluate(async (apiKey) => {
      await (window as unknown as {
        smo: { sanmao: { saveProfile(input: unknown): Promise<void> } };
      }).smo.sanmao.saveProfile({
        baseUrl: 'https://claude.test',
        model: 'claude-a',
        apiKey,
      });
    }, TEST_LLM_API_KEY);

    await page.click('nav[aria-label="主导航"] button:has-text("三脚猫")');
    const messageInput = page.getByLabel('发送给三脚猫的消息');
    await expect(messageInput).toBeVisible();
    await page.getByRole('button', { name: '添加附件' }).click();
    await expect(page.locator('.sanmao-attachment-list')).toContainText('reference.png');
    await page.getByLabel('思考深度').selectOption('high');
    await messageInput.fill('分析这张参考图');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('这是模拟三脚猫回复')).toBeVisible();

    const query = await app.evaluate(async () => {
      const probe = process as unknown as { __smoSanmaoQueries?: QueryInput[] };
      const input = probe.__smoSanmaoQueries?.[0];
      if (!input) throw new Error('No Sanmao query was captured');
      const content: unknown[] = [];
      if (typeof input.prompt === 'string') {
        content.push({ type: 'text', text: input.prompt });
      } else {
        for await (const message of input.prompt) {
          content.push(...(message as { message: { content: unknown[] } }).message.content);
        }
      }
      return { effort: input.options.effort, content };
    });
    expect(query.effort).toBe('high');
    expect(query.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', text: expect.stringContaining('分析这张参考图') }),
      expect.objectContaining({
        type: 'image',
        source: expect.objectContaining({ type: 'base64', media_type: 'image/png' }),
      }),
    ]));
    expect(JSON.stringify(query.content)).not.toContain(attachmentDirectory);

    await messageInput.fill('继续检查这个文件');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.sanmao-message-assistant')).toHaveCount(2);
    const sdkOptions = await app.evaluate(() => {
      const probe = process as unknown as { __smoSanmaoQueries?: QueryInput[] };
      return probe.__smoSanmaoQueries?.map((input) => input.options);
    });
    expect(sdkOptions?.[0]).toMatchObject({
      tools: { type: 'preset', preset: 'claude_code' },
      maxTurns: 50,
      persistSession: true,
    });
    expect(sdkOptions?.[0]?.sessionId).toBeTruthy();
    expect(sdkOptions?.[1]).toMatchObject({
      resume: sdkOptions?.[0]?.sessionId,
      maxTurns: 50,
      persistSession: true,
    });

    await page.getByRole('button', { name: '添加附件' }).click();
    await expect(page.locator('.sanmao-attachment-list')).toContainText('brief.txt');
    await messageInput.fill('重启后保留这段草稿');
    await expect.poll(() => page!.evaluate(async () => {
      const api = (window as unknown as {
        smo: { sanmao: {
          listConversations(): Promise<Array<{ id: string }>>;
          getConversation(id: string): Promise<{
            draft: string;
            draftAttachments: Array<{ name: string }>;
          } | null>;
        } };
      }).smo.sanmao;
      const conversations = await api.listConversations();
      if (conversations.length === 0) return null;
      const current = await api.getConversation(conversations[0].id);
      return current === null ? null : {
        draft: current.draft,
        attachments: current.draftAttachments.map((attachment) => attachment.name),
      };
    })).toEqual({ draft: '重启后保留这段草稿', attachments: ['brief.txt'] });

    await app.close();
    app = undefined;
    page = undefined;
    app = await launchApp({
      ...launchOptions,
      appPath: imageServiceProbeEntry,
      fileDialogPaths: [],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await page.click('nav[aria-label="主导航"] button:has-text("三脚猫")');
    await page.getByRole('button', { name: /^分析这张参考图/ }).click();
    await expect(page.locator('.sanmao-message-assistant')).toHaveCount(2);
    await expect(page.getByLabel('发送给三脚猫的消息')).toHaveValue('重启后保留这段草稿');
    await expect(page.locator('.sanmao-attachment-list')).toContainText('brief.txt');
    const composerLayout = await page.evaluate(() => {
      const log = document.querySelector('.sanmao-message-log')!.getBoundingClientRect();
      const composer = document.querySelector('.sanmao-composer')!.getBoundingClientRect();
      const main = document.querySelector('.main-content')!;
      const mainRect = main.getBoundingClientRect();
      return {
        logBottom: log.bottom,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        composerMarginBottom: Number.parseFloat(
          getComputedStyle(document.querySelector('.sanmao-composer')!).marginBottom,
        ),
        mainContentBottom: mainRect.bottom - Number.parseFloat(getComputedStyle(main).paddingBottom),
        viewportHeight: window.innerHeight,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(composerLayout.composerTop).toBeGreaterThanOrEqual(composerLayout.logBottom);
    expect(composerLayout.composerBottom).toBeLessThanOrEqual(composerLayout.viewportHeight);
    expect(composerLayout.composerBottom + composerLayout.composerMarginBottom)
      .toBeCloseTo(composerLayout.mainContentBottom, 1);
    expect(composerLayout.overflow).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('sanmao-history-restored.png') });

    await page.getByRole('button', { name: '删除会话 分析这张参考图' }).click();
    await page.getByRole('button', { name: '确认删除' }).click();
    await expect(page.getByRole('button', { name: /^分析这张参考图/ })).toHaveCount(0);
  });

  test('works list combines hierarchical mode and status filters', async () => {
    const avatarName = 'E2E Works Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await selectCurrentAvatarReference(page!);
    await page!.fill('#reference-original-text', 'Works list test.');
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });
    await page!.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page!);
    await waitForStableStatus(page!, jobId, 'done');

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page!.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');
    await expect(work).toContainText('文字生视频');

    const workTypes = page!.getByRole('group', { name: '作品类型' });
    const statusFilters = page!.getByRole('group', { name: '作品状态' });
    await workTypes.getByRole('button', { name: '视频', exact: true }).click();
    const videoTypes = page!.getByRole('group', { name: '视频类型' });
    await videoTypes.getByRole('button', { name: '音频数字人', exact: true }).click();
    await expect(page!.locator('.works-list article')).toHaveCount(0);
    await videoTypes.getByRole('button', { name: '文字生视频', exact: true }).click();
    await expect(work).toBeVisible();

    await statusFilters.getByRole('button', { name: '失败', exact: true }).click();
    await expect(page!.locator('.works-list article')).toHaveCount(0);
    await statusFilters.getByRole('button', { name: '已完成', exact: true }).click();
    await expect(work).toBeVisible();
  });

  test('shows real execution stage text and elapsed time during progress', async () => {
    const avatarName = 'E2E Progress Avatar';
    await createAvatar(page!, avatarName);
    await openStudio(page!, avatarName);

    await page!.fill('#original-text', 'Execution stage progress text test.');
    await page!.click('#text-mode-panel button:has-text("生成视频")');

    const jobStatus = page!.locator('#text-mode-panel section[aria-label="任务状态"]');
    await expect(jobStatus).toContainText(
      /本地排队中|正在上传素材|等待 ComfyUI|正在加载模型并执行节点|正在采样生成|正在读取输出并收尾/,
      { timeout: 15_000 },
    );
    await expect(jobStatus).toContainText(/已用时间/, { timeout: 15_000 });

    const jobId = await readVisibleTextJobId(page!);
    await waitForStableStatus(page!, jobId, 'done');

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page!.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toContainText('已完成');
    await expect(work).toContainText('100%');
  });

  test('failed generation is retried successfully', async () => {
    const avatarName = 'E2E Retry Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await selectCurrentAvatarReference(page!);
    await page!.fill('#reference-original-text', 'Failure scenario test.');
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });

    comfyMock.failNext();
    const previousCount = comfyMock.submittedPromptIds.length;
    await page!.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page!);
    await waitForStableStatus(page!, jobId, 'failed');
    expect(comfyMock.submittedPromptIds.length).toBe(previousCount + 1);

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const failedWork = page!.locator('.works-list article').filter({ hasText: jobId });
    await expect(failedWork).toBeVisible();
    const worksBefore = await page!.locator('.works-list article').count();

    await failedWork.getByRole('button', { name: '重试' }).click();

    await expect
      .poll(
        async () => page!.locator('.works-list article').count(),
        { timeout: 30_000 },
      )
      .toBe(worksBefore + 1);

    let retryWork: { id: string; status: string; metadata?: { retryOf?: string } } | undefined;
    await expect
      .poll(
        async () => {
         const works = await page!.evaluate(() => (window as unknown as SmoGlobal).smo.works.list());
          retryWork = (works as Array<{ id: string; status: string; metadata?: { retryOf?: string } }>).find(
            (w) => w.metadata?.retryOf === jobId && w.status === 'done',
          );
          return retryWork;
        },
        { timeout: 60_000 },
      )
      .toBeDefined();

    expect(retryWork!.id).not.toBe(jobId);
    expect(retryWork!.metadata!.retryOf).toBe(jobId);
    expect(retryWork!.status).toBe('done');
    await waitForStableStatus(page!, retryWork!.id, 'done');
    expect(comfyMock.submittedPromptIds.length).toBe(previousCount + 2);
  });

  test('deletes a completed work and removes the output video file', async () => {
    const avatarName = 'E2E Delete Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await selectCurrentAvatarReference(page!);
    await page!.fill('#reference-original-text', 'Deletion removes the record and the video.');
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });
    await page!.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page!);
    await waitForStableStatus(page!, jobId, 'done');

    const workOutputDirectory = join(outputDirectory, 'SMO-H3', jobId);
    const outputName = (await readdir(workOutputDirectory)).find((name) =>
      name.endsWith('.mp4'),
    );
    expect(outputName).toBeDefined();
    const videoPath = join(workOutputDirectory, outputName!);
    expect(existsSync(videoPath)).toBe(true);

    await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page!.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');

    await work.getByRole('button', { name: `删除作品 ${jobId}` }).click();
    const dialog = page!.getByRole('dialog', { name: '删除作品' });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText(avatarName);
    await expect(dialog).toContainText(outputName!);
    await dialog.getByRole('button', { name: '确认删除' }).click();

    await expect(work).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(existsSync(videoPath)).toBe(false);

    const avatarPhotos = await readdir(join(dataDirectory, 'avatars'));
    expect(avatarPhotos.length).toBeGreaterThan(0);
    for (const photo of avatarPhotos) {
      expect(existsSync(join(dataDirectory, 'avatars', photo))).toBe(true);
    }
  });

  test('restart preserves avatar, works and LLM config', async () => {
    const avatarName = 'E2E Restart Avatar';
    await createAvatar(page!, avatarName);
    await saveLlmProfile(page!, llmMock.baseUrl);
    await openStudio(page!, avatarName);

    await selectCurrentAvatarReference(page!);
    await page!.fill('#reference-original-text', 'Restart persistence test.');
    await page!.click('#reference-mode-panel button:has-text("AI 润色")');
    await expect(page!.locator('#reference-polished-tab')).toBeEnabled({ timeout: 30_000 });
    await page!.click('#reference-mode-panel button:has-text("生成视频")');
    const jobId = await readVisibleReferenceJobId(page!);
    await waitForStableStatus(page!, jobId, 'done');

    await app!.close();
    app = undefined;
    page = undefined;

    app = await launchApp({
      dataDirectory,
      outputDirectory,
      userDataDir,
      comfyBaseUrl: comfyMock.baseUrl,
      fileDialogPaths: [],
    });
    attachMainProcessLogs(app, mainProcessRaw);
    app.on('window', (windowPage) =>
      attachRendererLogs(windowPage, pageErrors, consoleErrors, rendererLogs),
    );
    page = await app.firstWindow();
    await expect(page).toHaveTitle('SMO.H3 Studio');

    // no array reset: logs must persist across the restart

    await page.click('nav[aria-label="主导航"] button:has-text("数字模特")');
    await expect(page.locator('.avatar-list')).toContainText(avatarName);

    await page.click('nav[aria-label="主导航"] button:has-text("我的作品")');
    const work = page.locator('.works-list article').filter({ hasText: jobId });
    await expect(work).toBeVisible();
    await expect(work).toContainText('已完成');

    await page.click('nav[aria-label="主导航"] button:has-text("设置")');
    await expect(page.locator('#llm-base-url')).toHaveValue(`${llmMock.baseUrl}/v1`);
    await expect(page.locator('#llm-model')).toHaveValue('model-a');
    await expect(page.locator('#llm-api-key')).toHaveValue('');

    const requestsBefore = llmMock.requests.length;
    await page.click('button:has-text("测试模型")');
    await expect(page.locator('text=测试通过')).toBeVisible({ timeout: 15_000 });

    const testRequest = llmMock.requests
      .slice(requestsBefore)
      .find((request) => request.method === 'POST' && request.url === '/v1/chat/completions');
    expect(testRequest).toBeDefined();
    expect(testRequest!.authorization).toBe(`Bearer ${TEST_LLM_API_KEY}`);
  });

  test('no layout regressions on main views', async () => {
    const testInfo = test.info();
    await expect(page!.locator('.app-shell')).toBeVisible();
    await expect(page!.locator('.window-titlebar')).toBeVisible();
    await expect(
      page!.getByRole('button', { name: '最小化', exact: true }),
    ).toBeVisible();
    await expect(
      page!.getByRole('button', { name: /^(最大化|还原)$/ }),
    ).toBeVisible();
    await expect(
      page!.getByRole('button', { name: '关闭', exact: true }),
    ).toBeVisible();
    await createAvatar(page!, 'E2E Layout Avatar');

    const viewports = [
      { width: 1280, height: 820 },
      { width: 960, height: 640 },
      { width: 1920, height: 1080 },
    ];

    for (const viewport of viewports) {
      await setViewport(app!, page!, viewport.width, viewport.height);
      const captureWideMode = async (name: string): Promise<void> => {
        if (viewport.width === 1920) {
          await page!.screenshot({
            path: testInfo.outputPath(`${name}-${viewport.width}x${viewport.height}.png`),
          });
        }
      };

      // The rounded frame fills the viewport; tolerate the same fractional-DPI
      // rounding (0-2 px) that setViewport observes on a 1.75 scale display.
      const frameRect = await page!.evaluate(() => {
        const element = document.querySelector('.app-frame');
        if (!element) {
          return null;
        }
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      });
      expect(frameRect).not.toBeNull();
      expect(frameRect!.left).toBe(0);
      expect(frameRect!.top).toBe(0);
      expect(
        Math.abs(frameRect!.right - frameRect!.innerWidth),
      ).toBeLessThanOrEqual(2);
      expect(
        Math.abs(frameRect!.bottom - frameRect!.innerHeight),
      ).toBeLessThanOrEqual(2);

      // The 8px east resize hot zone must never cover the main-content
      // scrollbar: the content edge stays at least the hot-zone width inside
      // the frame (same 0-2 px fractional-DPI tolerance as above).
      const contentInset = await page!.evaluate(() => {
        const frame = document.querySelector('.app-frame');
        const main = document.querySelector('.main-content');
        if (!frame || !main) {
          return null;
        }
        return (
          frame.getBoundingClientRect().right - main.getBoundingClientRect().right
        );
      });
      expect(contentInset).not.toBeNull();
      expect(contentInset!).toBeGreaterThanOrEqual(6);

      await page!.locator('#studio-speech-button').click();
      await expect(page!.locator('#speech-main-panel')).toBeVisible();
      await assertViewLayout(page!, 'studio-speech', [
        '#custom-speech-prompt',
        '#custom-speech-instruct',
        '#speech-main-panel .button-generate',
      ]);
      await assertEmptyStudioWorkspace(page!, '#speech-main-panel', '生成语音');
      await captureWideMode('studio-speech');

      await page!.locator('#studio-video-button').click();
      // The studio preserves the previously selected mode, so switch back to
      // text mode explicitly instead of relying on an implicit reset.
      await page!.click('#text-mode-tab');
      await expect(page!.locator('#text-mode-panel')).toBeVisible();
      await expect(page!.locator('.person-preview:visible')).toHaveCount(0);
      await assertViewLayout(page!, 'studio-text', [
        '#reference-mode-tab',
        '#original-text',
        '#polished-tab',
        '#text-mode-panel .button-generate',
      ]);
      await assertEmptyStudioWorkspace(page!, '#text-mode-panel', '生成视频');
      if (viewport.width === 1280 && viewport.height === 820) {
        await assertStickyStudioOutput(page!, '#text-mode-panel');
        await page!.screenshot({
          path: testInfo.outputPath('studio-text-1280x820-sticky.png'),
        });
      }

      await page!.click('#reference-mode-tab');
      await expect(page!.locator('#reference-mode-panel')).toBeVisible();
      await assertViewLayout(page!, 'studio-reference', [
        '#reference-original-text',
        '#reference-mode-panel .button-generate',
      ]);
      await assertEmptyStudioWorkspace(page!, '#reference-mode-panel', '生成视频');
      await captureWideMode('studio-reference');

      await page!.click('#audio-mode-tab');
      await expect(page!.locator('#audio-mode-panel')).toBeVisible();
      await assertStudioAvatarLayout(page!, `studio-audio-${viewport.width}x${viewport.height}`);
      await assertViewLayout(page!, 'studio-audio', [
        '#audio-mode-tab',
        '#audio-mode-panel .button-generate',
      ]);
      await assertEmptyStudioWorkspace(page!, '#audio-mode-panel', '生成视频');
      await captureWideMode('studio-audio');

      await page!.click('#studio-image-button');
      await expect(page!.locator('#image-main-panel')).toBeVisible();
      await expect(page!.locator('.person-preview:visible')).toHaveCount(0);
      await assertViewLayout(page!, 'studio-image', [
        '#text-image-prompt',
        '#image-aspect',
        '#image-resolution',
        '#image-seed',
        '#image-steps',
        '#image-main-panel .button-generate',
      ], [
        { selector: 'label[for="text-image-prompt"]', text: '图像提示词' },
        { selector: 'label[for="image-aspect"]', text: '图像比例' },
        { selector: 'label[for="image-resolution"]', text: '分辨率' },
        { selector: 'label[for="image-seed"]', text: '随机种子' },
        { selector: 'label[for="image-steps"]', text: '采样步数' },
        { selector: '#image-main-panel .button-generate', text: '生成图像' },
      ]);
      await assertEmptyStudioWorkspace(page!, '#image-main-panel', '生成图像');
      await assertCurrentOptionText(
        page!,
        'studio-image aspect',
        '#image-aspect',
        '1:1 方形（Square）',
      );
      await assertCurrentOptionText(
        page!,
        'studio-image resolution',
        '#image-resolution',
        '1024 × 1024 px',
      );
      await captureWideMode('studio-image');
      await page!.click('#studio-video-button');

      await page!.click('nav[aria-label="主导航"] button:has-text("数字模特")');
      await expect(page!.locator('.avatar-list')).toBeVisible();
      await assertViewLayout(page!, 'avatars', [
        '#avatar-name',
        '.avatar-form .button-primary',
        '.avatar-list',
      ]);

      await page!.click('nav[aria-label="主导航"] button:has-text("我的作品")');
      await expect(page!.locator('.works-filters')).toBeVisible();
      await assertViewLayout(page!, 'works', [
        '.works-filters',
        '.page-header .button-secondary',
      ]);

      await page!.click('nav[aria-label="主导航"] button:has-text("设置")');
      await expect(page!.locator('#llm-base-url')).toBeVisible();
      await assertViewLayout(page!, 'settings', [
        '#llm-base-url',
        '#llm-model',
        '.settings-actions .button-primary',
      ]);

      await page!.locator('#studio-video-button').click();
      // We left the studio in audio mode; the mode must be preserved.
      await expect(page!.locator('#audio-mode-panel')).toBeVisible();
      await page!.click('#text-mode-tab');
      await expect(page!.locator('#text-mode-panel')).toBeVisible();
      await page!.screenshot({
        path: testInfo.outputPath(`studio-${viewport.width}x${viewport.height}.png`),
      });
    }
  });

  test('visited Sanmao stays hidden on other pages without overlapping controls', async () => {
    const testInfo = test.info();
    await setViewport(app!, page!, 1280, 820);
    await page!.click('nav[aria-label="主导航"] button:has-text("三脚猫")');
    await expect(page!.locator('.sanmao-page')).toBeVisible();
    await assertViewLayout(page!, 'sanmao', [
      '.sanmao-attachment-button',
      'select[aria-label="当前模型"]',
      'select[aria-label="思考深度"]',
      '.sanmao-send-button',
    ]);
    await page!.screenshot({ path: testInfo.outputPath('sanmao-1280.png') });

    const destinations = [
      {
        name: 'studio',
        trigger: '#studio-video-button',
        active: '#video-main-panel',
      },
      {
        name: 'avatars',
        trigger: 'nav[aria-label="主导航"] button:has-text("数字模特")',
        active: '.avatar-form',
      },
      {
        name: 'works',
        trigger: 'nav[aria-label="主导航"] button:has-text("我的作品")',
        active: '.works-filters',
      },
      {
        name: 'settings',
        trigger: 'nav[aria-label="主导航"] button:has-text("设置")',
        active: '#llm-base-url',
      },
    ];

    for (const destination of destinations) {
      await page!.click(destination.trigger);
      await expect(page!.locator(destination.active)).toBeVisible();
      await expect(
        page!.locator('.sanmao-page-host'),
        `${destination.name}: visited Sanmao host must be hidden`,
      ).toBeHidden();
      await expect(
        page!.locator('.sanmao-page'),
        `${destination.name}: visited Sanmao content must not overlap the active page`,
      ).toBeHidden();
      await page!.screenshot({
        path: testInfo.outputPath(`after-sanmao-${destination.name}.png`),
      });
    }
  });

  test('settings layout handles narrow viewport at 200% zoom', async () => {
    await expect(page!.locator('.app-shell')).toBeVisible();
    await createAvatar(page!, 'E2E Zoom Avatar');
    await setZoomedViewport(app!, page!, 400, 320);

    await page!.click('nav[aria-label="主导航"] button:has-text("设置")');
    await expect(page!.locator('#llm-base-url')).toBeVisible();

    const violations = await page!.evaluate(() => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const results: Array<{
        type: string;
        index?: number;
        width?: number;
        right?: number;
        message: string;
      }> = [];
      if (document.documentElement.scrollWidth > viewport.width) {
        results.push({
          type: 'document-overflow',
          message: `scrollWidth ${document.documentElement.scrollWidth} > innerWidth ${viewport.width}`,
        });
      }
      document.querySelectorAll('.settings-section:not([hidden])').forEach((element, index) => {
        const rect = element.getBoundingClientRect();
        if (rect.width < 100) {
          results.push({ type: 'too-narrow', index, width: rect.width, message: `section ${index} width ${rect.width}` });
        }
        if (rect.right > viewport.width + 0.5) {
          results.push({
            type: 'overflow-right',
            index,
            right: rect.right,
            message: `section ${index} right ${rect.right} > viewport ${viewport.width}`,
          });
        }
      });
      return results;
    });
    expect(violations).toEqual([]);

    await page!.locator('#studio-video-button').click();
    await expect(page!.locator('#text-mode-panel')).toBeVisible();
    await expect(page!.locator('.person-preview:visible')).toHaveCount(0);
    await assertViewLayout(page!, 'studio-200-zoom', [
      '#reference-mode-tab',
      '#original-text',
      '#text-mode-panel .button-generate',
    ]);

    await page!.click('#studio-image-button');
    await expect(page!.locator('#image-main-panel')).toBeVisible();
    await assertViewLayout(page!, 'studio-image-200-zoom', [
      '#text-image-prompt',
      '#image-aspect',
      '#image-resolution',
      '#image-seed',
      '#image-steps',
      '#image-main-panel .button-generate',
    ], [
      { selector: 'label[for="text-image-prompt"]', text: '图像提示词' },
      { selector: 'label[for="image-aspect"]', text: '图像比例' },
      { selector: 'label[for="image-resolution"]', text: '分辨率' },
      { selector: 'label[for="image-seed"]', text: '随机种子' },
      { selector: 'label[for="image-steps"]', text: '采样步数' },
      { selector: '#image-main-panel .button-generate', text: '生成图像' },
    ]);
    await assertCurrentOptionText(
      page!,
      'studio-image-200-zoom aspect',
      '#image-aspect',
      '1:1 方形（Square）',
    );
    await assertCurrentOptionText(
      page!,
      'studio-image-200-zoom resolution',
      '#image-resolution',
      '1024 × 1024 px',
    );
  });

  test('设置概览在宽屏分栏、960px 下堆叠且无横向溢出', async () => {
    const testInfo = test.info();
    await page!.click('nav[aria-label="主导航"] button:has-text("设置")');
    const overview = page!.getByRole('region', { name: '设置概览' });
    const environment = page!.getByRole('region', { name: '生成环境' });
    const aiServices = page!.getByRole('region', { name: 'AI 服务' });
    await expect(overview).toBeVisible();
    await expect(environment).toBeVisible();
    await expect(aiServices).toBeVisible();

    await setViewport(app!, page!, 1280, 820);
    const wide = await page!.evaluate(() => {
      const overviewRect = document.querySelector('.settings-overview')!.getBoundingClientRect();
      const workspaceRect = document.querySelector('.settings-workspace')!.getBoundingClientRect();
      const environmentRect = document.querySelector('.settings-environment')!.getBoundingClientRect();
      const aiRect = document.querySelector('.settings-ai-services')!.getBoundingClientRect();
      return {
        overviewWidth: overviewRect.width,
        workspaceWidth: workspaceRect.width,
        environmentRight: environmentRect.right,
        aiLeft: aiRect.left,
        columns: getComputedStyle(document.querySelector('.settings-workspace')!).gridTemplateColumns,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(wide.overviewWidth).toBeCloseTo(wide.workspaceWidth, 1);
    expect(wide.aiLeft).toBeGreaterThan(wide.environmentRight);
    expect(wide.columns.split(' ')).toHaveLength(2);
    expect(wide.overflow).toBe(false);
    await page!.screenshot({ path: testInfo.outputPath('settings-1280.png') });

    await setZoomedViewport(app!, page!, 940, 720, 960);
    await expect.poll(() => page!.evaluate(() => ({
      withinBreakpoint: window.innerWidth <= 960 && matchMedia('(max-width: 960px)').matches,
      columns: getComputedStyle(document.querySelector('.settings-workspace')!)
        .gridTemplateColumns.split(' ').length,
    }))).toMatchObject({ withinBreakpoint: true, columns: 1 });
    const narrow = await page!.evaluate(() => {
      const environmentRect = document.querySelector('.settings-environment')!.getBoundingClientRect();
      const aiRect = document.querySelector('.settings-ai-services')!.getBoundingClientRect();
      return {
        environmentBottom: environmentRect.bottom,
        aiTop: aiRect.top,
        columns: getComputedStyle(document.querySelector('.settings-workspace')!).gridTemplateColumns,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(narrow.aiTop).toBeGreaterThanOrEqual(narrow.environmentBottom);
    expect(narrow.columns.split(' ')).toHaveLength(1);
    expect(narrow.overflow).toBe(false);
    await page!.getByText('高级工作流设置', { exact: true }).click();
    await expect(page!.getByLabel('模型目录')).toBeVisible();
    await page!.screenshot({ path: testInfo.outputPath('settings-960.png') });
  });

  test('window maximize round trip toggles the rounded frame', async () => {
    await expect(page!.locator('.app-shell')).toBeVisible();

    const readMaximized = () =>
      page!.evaluate(() =>
        (
          window as unknown as {
            smo: { window: { isMaximized(): Promise<boolean> } };
          }
        ).smo.window.isMaximized(),
      );
    const readChromeState = () =>
      page!.evaluate(() => ({
        maximizedDataset: document.body.dataset.windowMaximized ?? null,
        radius: getComputedStyle(document.querySelector('.app-frame')!)
          .borderTopLeftRadius,
      }));

    // Initial state: restored window with rounded corners.
    await expect.poll(readMaximized).toBe(false);
    expect((await readChromeState()).radius).toBe('12px');

    // Maximize through the titlebar button.
    await page!.getByRole('button', { name: '最大化', exact: true }).click();
    await expect.poll(readMaximized).toBe(true);
    await expect(
      page!.getByRole('button', { name: '还原', exact: true }),
    ).toBeVisible();
    await expect.poll(readChromeState).toEqual({
      maximizedDataset: 'true',
      radius: '0px',
    });
    await expect(page!.locator('.app-shell')).toBeVisible();

    // Restore through the titlebar button.
    await page!.getByRole('button', { name: '还原', exact: true }).click();
    await expect.poll(readMaximized).toBe(false);
    await expect(
      page!.getByRole('button', { name: '最大化', exact: true }),
    ).toBeVisible();
    await expect.poll(readChromeState).toEqual({
      maximizedDataset: 'false',
      radius: '12px',
    });
    await expect(page!.locator('.app-shell')).toBeVisible();
  });

  test('window resize handle grows the transparent window', async () => {
    await expect(page!.locator('.app-shell')).toBeVisible();
    await setViewport(app!, page!, 1280, 820);

    const handle = page!.locator('.window-resize-se');
    await expect(handle).toBeVisible();
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();

    const readBounds = () => readWindowBounds(app!);

    const startBounds = await readBounds();
    const centerX = box!.x + box!.width / 2;
    const centerY = box!.y + box!.height / 2;

    // Drag the south-east hot zone at least 30 px along both axes.
    await page!.mouse.move(centerX, centerY);
    await page!.mouse.down();
    await page!.mouse.move(centerX + 15, centerY + 15, { steps: 3 });
    await page!.mouse.move(centerX + 45, centerY + 45, { steps: 6 });
    await page!.mouse.up();

    // The resize IPC is rAF-throttled; poll until the main process applies it.
    let resizedBounds = startBounds;
    await expect
      .poll(
        async () => {
          resizedBounds = await readBounds();
          return Math.min(
            resizedBounds.width - startBounds.width,
            resizedBounds.height - startBounds.height,
          );
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(20);

    // Directional assertion only (fractional-DPI displays round to device
    // pixels): se grows width/height while the top-left corner stays put.
    expect(resizedBounds.width - startBounds.width).toBeGreaterThanOrEqual(20);
    expect(resizedBounds.height - startBounds.height).toBeGreaterThanOrEqual(20);
    expect(Math.abs(resizedBounds.x - startBounds.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(resizedBounds.y - startBounds.y)).toBeLessThanOrEqual(2);

    // The session ended on pointerup: further hovers must not resize.
    await page!.mouse.move(centerX + 80, centerY + 80, { steps: 5 });
    await page!.waitForTimeout(250);
    expect(await readBounds()).toEqual(resizedBounds);
    await expect(page!.locator('.app-shell')).toBeVisible();
  });

  test('window resize via the ne corner never hits the close button', async () => {
    await expect(page!.locator('.app-shell')).toBeVisible();
    await setViewport(app!, page!, 1280, 820);

    // The ne hot zone overlaps the titlebar's close button area; the drag
    // must resize the window without ever triggering close.
    const handle = page!.locator('.window-resize-ne');
    await expect(handle).toBeVisible();
    const box = await handle.boundingBox();
    expect(box).not.toBeNull();

    const readBounds = () => readWindowBounds(app!);
    const startBounds = await readBounds();
    const centerX = box!.x + box!.width / 2;
    const centerY = box!.y + box!.height / 2;

    // Drag diagonally up-right at least 30 px along both axes.
    await page!.mouse.move(centerX, centerY);
    await page!.mouse.down();
    await page!.mouse.move(centerX + 15, centerY - 15, { steps: 3 });
    await page!.mouse.move(centerX + 45, centerY - 45, { steps: 6 });
    await page!.mouse.up();

    let resizedBounds = startBounds;
    await expect
      .poll(
        async () => {
          resizedBounds = await readBounds();
          return Math.min(
            resizedBounds.width - startBounds.width,
            resizedBounds.height - startBounds.height,
          );
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(20);

    // ne grows width/height, moves the top edge up and anchors the
    // bottom-left corner (the edge opposite the dragged corner stays put).
    expect(resizedBounds.width - startBounds.width).toBeGreaterThanOrEqual(20);
    expect(resizedBounds.height - startBounds.height).toBeGreaterThanOrEqual(20);
    expect(resizedBounds.y).toBeLessThan(startBounds.y);
    expect(Math.abs(resizedBounds.x - startBounds.x)).toBeLessThanOrEqual(2);
    expect(
      Math.abs(
        resizedBounds.y + resizedBounds.height -
          (startBounds.y + startBounds.height),
      ),
    ).toBeLessThanOrEqual(2);

    // The app survived the corner drag: window alive, close button unused.
    const windowCount = await app!.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    );
    expect(windowCount).toBe(1);
    await expect(page!).toHaveTitle('SMO.H3 Studio');
    await expect(page!.locator('.app-shell')).toBeVisible();

    // Session ended: hovering further does not resize.
    await page!.mouse.move(centerX + 80, centerY - 80, { steps: 5 });
    await page!.waitForTimeout(250);
    expect(await readBounds()).toEqual(resizedBounds);
  });
});
