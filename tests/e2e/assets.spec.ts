import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import packageManifest from '../../package.json' with { type: 'json' };
import { startComfyMock } from '../fixtures/mock-comfy';
import { writeReadyEnvironment } from '../fixtures/ready-environment';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_PATH = join(__dirname, '../../dist/main/index.js');

async function setContentSize(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const [actualWidth, actualHeight] = await app.evaluate(
    ({ BrowserWindow }, { width: nextWidth, height: nextHeight }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error('No BrowserWindow found');
      window.setMinimumSize(320, 480);
      window.setContentSize(nextWidth, nextHeight);
      return window.getContentSize();
    },
    { width, height },
  );
  expect(Math.abs(actualWidth - width)).toBeLessThanOrEqual(2);
  expect(Math.abs(actualHeight - height)).toBeLessThanOrEqual(2);
  await expect.poll(() =>
    page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
  ).toEqual({ width: actualWidth, height: actualHeight });
}

async function expectPickerWithinViewport(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const modal = document.querySelector<HTMLElement>('.media-asset-picker-modal');
    if (!modal) throw new Error('Asset picker modal not found');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      modalScrollWidth: modal.scrollWidth,
      modalClientWidth: modal.clientWidth,
    };
  });
  expect(overflow.documentWidth).toBeLessThanOrEqual(overflow.viewport.width + 1);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewport.width + 1);
  expect(overflow.modalScrollWidth).toBeLessThanOrEqual(overflow.modalClientWidth + 1);

  const selectors = [
    '.media-asset-picker-modal',
    '.media-asset-picker-search input',
    '.media-asset-picker-preview-image',
    '.media-asset-picker-select',
    '.media-asset-picker-header .button',
    '.media-asset-picker-actions .button',
  ];
  for (const selector of selectors) {
    const element = page.locator(selector);
    await expect(element).toBeVisible();
    await element.scrollIntoViewIfNeeded();
    const rect = await element.boundingBox();
    expect(rect, selector).not.toBeNull();
    if (!rect) continue;
    expect(rect.x, selector).toBeGreaterThanOrEqual(-1);
    expect(rect.y, selector).toBeGreaterThanOrEqual(-1);
    expect(rect.x + rect.width, selector).toBeLessThanOrEqual(overflow.viewport.width + 1);
    expect(rect.y + rect.height, selector).toBeLessThanOrEqual(overflow.viewport.height + 1);
  }
}

test.describe('media asset picker', () => {
  let app: ElectronApplication | undefined;
  let comfy: Awaited<ReturnType<typeof startComfyMock>> | undefined;
  let tempDirectory: string | undefined;
  let pageErrors: Error[];

  test.beforeEach(() => {
    pageErrors = [];
  });

  test.afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      await comfy?.close();
      comfy = undefined;
      if (tempDirectory) {
        await rm(tempDirectory, { recursive: true, force: true });
        tempDirectory = undefined;
      }
    }
    expect.soft(pageErrors).toEqual([]);
  });

  test('keeps image picker controls inside narrow real Electron windows', async () => {
    tempDirectory = await mkdtemp(join(tmpdir(), 'smo-assets-e2e-'));
    const dataDirectory = join(tempDirectory, 'data');
    const outputDirectory = join(tempDirectory, 'output');
    const userDataDirectory = join(tempDirectory, 'user');
    const mediaDirectory = join(tempDirectory, 'media');
    await Promise.all([
      mkdir(dataDirectory, { recursive: true }),
      mkdir(outputDirectory, { recursive: true }),
      mkdir(userDataDirectory, { recursive: true }),
      mkdir(mediaDirectory, { recursive: true }),
    ]);
    await writeReadyEnvironment({
      dataDirectory,
      installRoot: join(tempDirectory, 'environment'),
      outputDirectory,
    });
    const imagePath = join(mediaDirectory, 'narrow-picker.png');
    await sharp({
      create: {
        width: 640,
        height: 360,
        channels: 3,
        background: { r: 44, g: 122, b: 95 },
      },
    }).png().toFile(imagePath);
    comfy = await startComfyMock({ outputDirectory });

    app = await electron.launch({
      args: [
        APP_PATH,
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
        npm_package_version: packageManifest.version,
        SMO_DATA_DIRECTORY: dataDirectory,
        SMO_OUTPUT_DIRECTORY: outputDirectory,
        SMO_COMFYUI_BASE_URL: comfy.baseUrl,
        SMO_TEST_FILE_DIALOG: '[]',
      },
    });
    const page = await app.firstWindow();
    page.on('pageerror', (error) => pageErrors.push(error));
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

    await page.locator('#media-asset-image-button').click();
    await page.getByLabel('选择要导入的图像素材').setInputFiles(imagePath);
    await expect(page.locator('.media-asset-item')).toHaveCount(1);
    await page.locator('#media-asset-avatars-button').click();
    await expect(page.getByRole('heading', { name: '新建模特' })).toBeVisible();

    for (const width of [480, 360, 320]) {
      await setContentSize(app, page, width, 640);
      if (width === 480) {
        await page.getByRole('button', { name: '从素材库选择' }).click();
      }
      const dialog = page.getByRole('dialog', { name: '选择图像素材' });
      await expect(dialog).toBeVisible();
      const preview = dialog.locator('.media-asset-picker-preview-image img');
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
      await expectPickerWithinViewport(page);
    }
  });
});
