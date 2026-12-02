import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
    '.media-asset-picker-preview',
    '.media-asset-picker-item-copy strong',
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

async function writeWav(path: string): Promise<void> {
  const sampleRate = 8_000;
  const sampleCount = 8_000;
  const dataSize = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin(index / 20) * 8_000);
    wav.writeInt16LE(sample, 44 + index * 2);
  }
  await writeFile(path, wav);
}

test.describe('media asset picker', () => {
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  let comfy: Awaited<ReturnType<typeof startComfyMock>> | undefined;
  let tempDirectory: string | undefined;
  let imagePath: string;
  let audioPath: string;
  let pageErrors: Error[];

  test.beforeEach(async () => {
    pageErrors = [];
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
    imagePath = join(mediaDirectory, 'narrow-picker.png');
    audioPath = join(mediaDirectory, 'narrow-picker.wav');
    await Promise.all([
      sharp({
        create: {
          width: 640,
          height: 360,
          channels: 3,
          background: { r: 44, g: 122, b: 95 },
        },
      }).png().toFile(imagePath),
      writeWav(audioPath),
    ]);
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
        SMO_TEST_FILE_DIALOG: JSON.stringify([imagePath]),
      },
    });
    page = await app.firstWindow();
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
  });

  test.afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      page = undefined;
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
    await page!.locator('#media-asset-image-button').click();
    await page!.getByLabel('选择要导入的图像素材').setInputFiles(imagePath);
    await expect(page!.locator('.media-asset-item')).toHaveCount(1);
    await page!.locator('#media-asset-avatars-button').click();
    await expect(page!.getByRole('heading', { name: '新建模特' })).toBeVisible();

    for (const width of [480, 360, 320]) {
      await setContentSize(app!, page!, width, 640);
      if (width === 480) {
        await page!.getByRole('button', { name: '从素材库选择' }).click();
      }
      const dialog = page!.getByRole('dialog', { name: '选择图像素材' });
      await expect(dialog).toBeVisible();
      const preview = dialog.locator('.media-asset-picker-preview-image img');
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBeGreaterThan(0);
      await expectPickerWithinViewport(page!);
    }
  });

  test('traps Tab after blank clicks and closes on document Escape', async () => {
    await page!.locator('#media-asset-avatars-button').click();
    await page!.getByLabel('模特名称').fill('空白点击前的名称');
    await page!.getByRole('button', { name: '从素材库选择' }).click();
    const dialog = page!.getByRole('dialog', { name: '选择图像素材' });
    await expect(dialog.getByText('暂无图像素材')).toBeVisible();

    await dialog.click({ position: { x: 4, y: 4 } });
    const focus = await page!.evaluate(() => ({
      inDialog: document.querySelector('[role="dialog"]')?.contains(document.activeElement),
      isBody: document.activeElement === document.body,
    }));
    expect.soft(focus.inDialog).toBe(true);
    expect.soft(focus.isBody).toBe(false);
    await page!.keyboard.press('Shift+Tab');
    const cancel = dialog.getByRole('button', { name: '取消' });
    await expect(cancel).toBeFocused();

    await dialog.click({ position: { x: 4, y: 4 } });
    await page!.keyboard.press('Tab');
    const close = dialog.getByRole('button', { name: '关闭素材选择器' });
    await expect(close).toBeFocused();

    const underlyingSave = page!.getByRole('button', { name: '保存模特' });
    await underlyingSave.focus();
    await page!.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await underlyingSave.focus();
    await page!.keyboard.press('Shift+Tab');
    await expect(cancel).toBeFocused();
    await page!.keyboard.press('Escape');

    await expect(dialog).toHaveCount(0);
    await expect(page!.getByLabel('模特名称')).toHaveValue('空白点击前的名称');
  });

  test('preserves the complete avatar draft through an empty-library import round trip', async () => {
    await page!.locator('#media-asset-avatars-button').click();
    await page!.getByLabel('模特名称').fill('导入往返模特');
    await page!.getByRole('button', { name: '选择照片' }).click();
    await expect(page!.getByRole('img', { name: '待保存模特照片预览' })).toBeVisible();

    await page!.getByRole('button', { name: '从素材库选择' }).click();
    const picker = page!.getByRole('dialog', { name: '选择图像素材' });
    await picker.getByRole('button', { name: '先去导入素材' }).click();
    await expect(page!.getByRole('heading', { name: '图像素材', exact: true })).toBeVisible();
    await page!.getByLabel('选择要导入的图像素材').setInputFiles(imagePath);
    await expect(page!.locator('.media-asset-item')).toHaveCount(1);

    await page!.locator('#media-asset-avatars-button').click();
    await expect(page!.getByLabel('模特名称')).toHaveValue('导入往返模特');
    await expect(page!.getByRole('img', { name: '待保存模特照片预览' })).toBeVisible();
    await expect(page!.getByText('narrow-picker.png', { exact: true })).toBeVisible();

    await page!.getByRole('button', { name: '从素材库选择' }).click();
    const refilledPicker = page!.getByRole('dialog', { name: '选择图像素材' });
    await refilledPicker.getByRole('button', { name: /^选择 / }).click();
    await page!.getByRole('button', { name: '保存模特' }).click();
    await expect(page!.locator('.avatar-list .avatar-item')).toHaveCount(1);
    await expect(page!.locator('.avatar-list')).toContainText('导入往返模特');
  });

  test('keeps a long-named native audio player usable at 320 by 480', async () => {
    const longName = '长'.repeat(120);
    await page!.locator('#media-asset-audio-button').click();
    await page!.getByLabel('选择要导入的音频素材').setInputFiles(audioPath);
    await expect(page!.locator('.media-asset-item')).toHaveCount(1);
    await page!.getByRole('button', { name: /^重命名 / }).click();
    const renameDialog = page!.getByRole('dialog', { name: '重命名素材' });
    await renameDialog.getByLabel('素材名称').fill(longName);
    await renameDialog.getByRole('button', { name: '保存名称' }).click();
    await expect(page!.getByRole('heading', { name: longName })).toBeVisible();

    await page!.locator('#studio-speech-button').click();
    await setContentSize(app!, page!, 320, 480);
    const speechPanel = page!.locator('#speech-main-panel');
    await speechPanel.getByRole('button', { name: '从素材库选择' }).click();
    const dialog = page!.getByRole('dialog', { name: '选择音频素材' });
    const player = dialog.getByLabel(`试听 ${longName}`);
    await expect(player).toBeVisible();
    await expect(player).toHaveAttribute('controls');
    await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.readyState))
      .toBeGreaterThanOrEqual(1);
    await expect(dialog.locator('.media-asset-picker-item-copy strong')).toHaveText(longName);
    await expectPickerWithinViewport(page!);
  });
});
