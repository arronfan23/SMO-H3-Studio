import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import packageManifest from '../../package.json' with { type: 'json' };
import type { SmoApi } from '../../src/shared/ipc';
import type { GenerationRequest, MediaAsset } from '../../src/shared/types';
import { Store } from '../../src/main/store';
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

interface LaunchAssetAppOptions {
  dataDirectory: string;
  outputDirectory: string;
  userDataDirectory: string;
  comfyBaseUrl: string;
  fileDialogPaths: string[];
}

async function launchAssetApp(
  options: LaunchAssetAppOptions,
): Promise<ElectronApplication> {
  return electron.launch({
    args: [
      APP_PATH,
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--user-data-dir',
      options.userDataDirectory,
    ],
    env: {
      ...process.env,
      npm_package_version: packageManifest.version,
      SMO_DATA_DIRECTORY: options.dataDirectory,
      SMO_OUTPUT_DIRECTORY: options.outputDirectory,
      SMO_COMFYUI_BASE_URL: options.comfyBaseUrl,
      SMO_TEST_FILE_DIALOG: JSON.stringify(options.fileDialogPaths),
    },
  });
}

async function openAssetAppPage(
  app: ElectronApplication,
  pageErrors: Error[],
): Promise<Page> {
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
  return page;
}

async function listAssets(page: Page): Promise<MediaAsset[]> {
  return page.evaluate(async () => {
    const api = (window as unknown as { smo: SmoApi }).smo;
    return api.assets.list();
  });
}

function requestUsingAsset(asset: MediaAsset): GenerationRequest {
  if (asset.kind === 'image') {
    return {
      mode: 'image',
      prompt: 'Reuse the managed image',
      width: 512,
      height: 512,
      seed: 1,
      steps: 1,
      referenceImagePaths: [asset.path],
    };
  }
  return {
    mode: 'speech',
    speechMode: 'clone',
    prompt: 'Reuse the managed audio',
    language: 'Chinese',
    outputFormat: 'wav',
    referenceAudioPath: asset.path,
  };
}

async function expectDeleteBlocked(
  page: Page,
  assetName: string,
  errorPattern: RegExp,
): Promise<void> {
  await page.getByRole('button', { name: `删除 ${assetName}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除素材' });
  await expect(dialog).toContainText(assetName);
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await expect(dialog.getByRole('alert')).toContainText(errorPattern);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
}

async function expectAssetPageWithoutHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => {
    const panel = Array.from(
      document.querySelectorAll<HTMLElement>('.media-assets-page'),
    ).find((candidate) => candidate.getClientRects().length > 0);
    if (!panel) throw new Error('No visible media asset page found');
    return {
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      panelClientWidth: panel.clientWidth,
      panelScrollWidth: panel.scrollWidth,
    };
  });
  expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.bodyWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.panelScrollWidth).toBeLessThanOrEqual(metrics.panelClientWidth + 1);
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

    app = await launchAssetApp({
      dataDirectory,
      outputDirectory,
      userDataDirectory,
      comfyBaseUrl: comfy.baseUrl,
      fileDialogPaths: [imagePath],
    });
    page = await openAssetAppPage(app, pageErrors);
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
    const originalBytes = await readFile(imagePath);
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

    const dataDirectory = join(tempDirectory!, 'data');
    const [asset] = await listAssets(page!);
    const avatars = await page!.evaluate(async () => {
      const api = (window as unknown as { smo: SmoApi }).smo;
      return api.avatars.list();
    });
    const expectNoAvatarCopies = async (): Promise<void> => {
      const copies = await readdir(join(dataDirectory, 'avatars'))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
      expect(copies).toEqual([]);
    };
    expect(avatars).toHaveLength(1);
    expect(avatars[0].photoPath).toBe(asset.path);
    await expectNoAvatarCopies();

    await page!.locator('#media-asset-image-button').click();
    await expectDeleteBlocked(
      page!,
      'narrow-picker',
      /referenced by avatar.*导入往返模特/i,
    );
    expect(await readFile(asset.path)).toEqual(originalBytes);

    await page!.locator('#media-asset-avatars-button').click();
    const avatarItem = page!.locator('.avatar-list .avatar-item')
      .filter({ hasText: '导入往返模特' });
    await avatarItem.getByRole('button', { name: '删除 导入往返模特' }).click();
    const deleteAvatar = page!.getByRole('dialog', { name: '删除模特' });
    await deleteAvatar.getByRole('button', { name: '确认删除' }).click();
    await expect(avatarItem).toHaveCount(0);
    expect(await readFile(asset.path)).toEqual(originalBytes);
    await expectNoAvatarCopies();

    await page!.locator('#media-asset-image-button').click();
    await page!.getByRole('button', { name: '删除 narrow-picker', exact: true }).click();
    const deleteAsset = page!.getByRole('dialog', { name: '删除素材' });
    await deleteAsset.getByRole('button', { name: '确认删除' }).click();
    await expect(deleteAsset).toHaveCount(0);
    await expect(page!.locator('#media-assets-image-panel .media-asset-item')).toHaveCount(0);
    await expect(readFile(asset.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(imagePath)).toEqual(originalBytes);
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

  test('keeps real managed assets consistent through restart and safe deletion', async () => {
    test.setTimeout(180_000);
    const dataDirectory = join(tempDirectory!, 'data');
    const outputDirectory = join(tempDirectory!, 'output');
    const userDataDirectory = join(tempDirectory!, 'user');
    const completedImagePath = join(tempDirectory!, 'media', 'completed-source.png');
    await sharp({
      create: {
        width: 480,
        height: 270,
        channels: 3,
        background: { r: 184, g: 92, b: 56 },
      },
    }).png().toFile(completedImagePath);
    const [activeSourceBytes, completedSourceBytes, audioSourceBytes] = await Promise.all([
      readFile(imagePath),
      readFile(completedImagePath),
      readFile(audioPath),
    ]);

    const renameAsset = async (currentName: string, nextName: string): Promise<void> => {
      await page!.getByRole('button', { name: `重命名 ${currentName}`, exact: true }).click();
      const dialog = page!.getByRole('dialog', { name: '重命名素材' });
      await dialog.getByLabel('素材名称').fill(nextName);
      await dialog.getByRole('button', { name: '保存名称' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page!.getByRole('heading', { name: nextName, exact: true })).toBeVisible();
    };

    await page!.locator('#media-asset-image-button').click();
    await page!.getByLabel('选择要导入的图像素材').setInputFiles([
      imagePath,
      completedImagePath,
    ]);
    let imageItems = page!.locator('#media-assets-image-panel .media-asset-item');
    await expect(imageItems).toHaveCount(2);

    await page!.getByRole('button', { name: '放大预览 narrow-picker', exact: true }).click();
    const previewDialog = page!.getByRole('dialog', { name: '预览 narrow-picker' });
    const largePreview = previewDialog.getByRole('img', { name: '大图预览 narrow-picker' });
    await expect.poll(() => largePreview.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(640);
    await previewDialog.getByRole('button', { name: '关闭预览' }).click();

    await renameAsset('narrow-picker', '活动引用图');
    await renameAsset('completed-source', '已完成引用图');
    const imageSearch = page!.getByRole('textbox', { name: '搜索图像素材' });
    await imageSearch.fill('活动引用');
    await expect(imageItems).toHaveCount(1);
    await expect(page!.getByRole('heading', { name: '活动引用图', exact: true })).toBeVisible();
    await imageSearch.fill('不存在的素材');
    await expect(page!.getByText('没有匹配的图像素材', { exact: true })).toBeVisible();
    await page!.getByRole('button', { name: '清除搜索' }).click();
    await expect(imageItems).toHaveCount(2);

    await page!.locator('#media-asset-audio-button').click();
    await page!.getByLabel('选择要导入的音频素材').setInputFiles(audioPath);
    let audioItems = page!.locator('#media-assets-audio-panel .media-asset-item');
    await expect(audioItems).toHaveCount(1);
    const initialAudio = page!.getByLabel('试听 narrow-picker', { exact: true });
    await expect.poll(() => initialAudio.evaluate((audio: HTMLAudioElement) => audio.readyState))
      .toBeGreaterThanOrEqual(1);
    expect(await initialAudio.evaluate((audio: HTMLAudioElement) => audio.duration)).toBe(1);
    await renameAsset('narrow-picker', '失败重试音频');

    const assetsBeforeRestart = await listAssets(page!);
    expect(assetsBeforeRestart).toHaveLength(3);
    const activeImage = assetsBeforeRestart.find((asset) => asset.name === '活动引用图')!;
    const completedImage = assetsBeforeRestart.find((asset) => asset.name === '已完成引用图')!;
    const failedAudio = assetsBeforeRestart.find((asset) => asset.name === '失败重试音频')!;
    expect(activeImage.path).toBe(join(
      dataDirectory,
      'assets',
      'images',
      `${activeImage.id}.png`,
    ));
    expect(failedAudio.path).toBe(join(
      dataDirectory,
      'assets',
      'audio',
      `${failedAudio.id}.wav`,
    ));
    expect(await readFile(activeImage.path)).toEqual(activeSourceBytes);
    expect(await readFile(completedImage.path)).toEqual(completedSourceBytes);
    expect(await readFile(failedAudio.path)).toEqual(audioSourceBytes);

    await page!.locator('#media-asset-avatars-button').click();
    await page!.getByRole('button', { name: '从素材库选择' }).click();
    const imagePicker = page!.getByRole('dialog', { name: '选择图像素材' });
    await imagePicker.getByRole('textbox', { name: '搜索图像素材' }).fill('活动引用图');
    await expect(imagePicker.locator('.media-asset-picker-item')).toHaveCount(1);
    await imagePicker.getByRole('button', { name: '选择 活动引用图', exact: true }).click();
    await expect(page!.locator('.selected-file')).toHaveText(`${activeImage.id}.png`);
    const avatarPreview = page!.getByRole('img', { name: '待保存模特照片预览' });
    await expect.poll(() => avatarPreview.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(640);

    await page!.locator('#studio-speech-button').click();
    const speechPanel = page!.locator('#speech-main-panel');
    await speechPanel.getByRole('button', { name: '从素材库选择' }).click();
    const audioPicker = page!.getByRole('dialog', { name: '选择音频素材' });
    await audioPicker.getByRole('button', { name: '选择 失败重试音频', exact: true }).click();
    await expect(speechPanel.locator('.audio-file strong')).toHaveText(`${failedAudio.id}.wav`);
    const selectedAudio = speechPanel.getByLabel('参考音频', { exact: true });
    await expect.poll(() => selectedAudio.evaluate((audio: HTMLAudioElement) => audio.readyState))
      .toBeGreaterThanOrEqual(1);

    await page!.locator('#media-asset-audio-button').click();

    await app!.close();
    app = undefined;
    page = undefined;
    app = await launchAssetApp({
      dataDirectory,
      outputDirectory,
      userDataDirectory,
      comfyBaseUrl: comfy!.baseUrl,
      fileDialogPaths: [imagePath],
    });
    page = await openAssetAppPage(app, pageErrors);
    imageItems = page.locator('#media-assets-image-panel .media-asset-item');
    audioItems = page.locator('#media-assets-audio-panel .media-asset-item');

    expect(await listAssets(page)).toEqual(assetsBeforeRestart);
    await page.locator('#media-asset-image-button').click();
    await expect(imageItems).toHaveCount(2);
    await expect(page.getByRole('heading', { name: '活动引用图', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '已完成引用图', exact: true })).toBeVisible();
    const restoredImage = page.getByRole('img', { name: '活动引用图', exact: true });
    await expect(restoredImage).toHaveAttribute('src', /^smo-media:\/\//);
    await expect.poll(() => restoredImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(640);

    await page.locator('#media-asset-audio-button').click();
    await expect(audioItems).toHaveCount(1);
    const restoredAudio = page.getByLabel('试听 失败重试音频', { exact: true });
    await expect(restoredAudio).toHaveAttribute('src', /^smo-media:\/\//);
    await expect.poll(() => restoredAudio.evaluate((audio: HTMLAudioElement) => audio.readyState))
      .toBeGreaterThanOrEqual(1);
    expect(await restoredAudio.evaluate((audio: HTMLAudioElement) => audio.duration)).toBe(1);

    for (const { width, height } of [
      { width: 960, height: 640 },
      { width: 1280, height: 820 },
      { width: 1920, height: 1080 },
    ]) {
      await setContentSize(app, page, width, height);
      for (const kind of ['image', 'audio'] as const) {
        await page.locator(`#media-asset-${kind}-button`).click();
        await expectAssetPageWithoutHorizontalOverflow(page);
        const screenshotPath = test.info().outputPath(
          `assets-${kind}-${width}x${height}.png`,
        );
        await page.screenshot({ path: screenshotPath });
        expect((await stat(screenshotPath)).size).toBeGreaterThan(1000);
      }
    }

    const completedOutputPath = join(outputDirectory, 'completed-work-output.png');
    await writeFile(completedOutputPath, completedSourceBytes);
    const store = new Store(join(dataDirectory, 'studio.sqlite'));
    try {
      store.addWork({
        id: 'asset-active-work',
        avatarId: null,
        mode: 'image',
        outputPath: null,
        status: 'running',
        metadata: { request: requestUsingAsset(activeImage) },
      });
      store.addWork({
        id: 'asset-failed-work',
        avatarId: null,
        mode: 'speech',
        outputPath: null,
        status: 'failed',
        metadata: { request: requestUsingAsset(failedAudio) },
        error: 'Seeded failed work for retry protection',
      });
      store.addWork({
        id: 'asset-done-work',
        avatarId: null,
        mode: 'image',
        outputPath: completedOutputPath,
        status: 'done',
        completedAt: new Date().toISOString(),
        metadata: { request: requestUsingAsset(completedImage) },
      });
    } finally {
      store.close();
    }

    await page.locator('#media-asset-image-button').click();
    await expectDeleteBlocked(
      page,
      '活动引用图',
      /active running work "asset-active-work"/,
    );
    expect(await readFile(activeImage.path)).toEqual(activeSourceBytes);

    await page.locator('#media-asset-audio-button').click();
    await expectDeleteBlocked(
      page,
      '失败重试音频',
      /failed work "asset-failed-work".*required for retry/,
    );
    expect(await readFile(failedAudio.path)).toEqual(audioSourceBytes);

    await page.locator('#media-asset-image-button').click();
    await page.getByRole('button', { name: '删除 已完成引用图', exact: true }).click();
    const deleteCompleted = page.getByRole('dialog', { name: '删除素材' });
    await deleteCompleted.getByRole('button', { name: '确认删除' }).click();
    await expect(deleteCompleted).toHaveCount(0);
    await expect(imageItems).toHaveCount(1);
    await expect(readFile(completedImage.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await listAssets(page)).map((asset) => asset.id).sort()).toEqual(
      [activeImage.id, failedAudio.id].sort(),
    );

    expect(await readFile(imagePath)).toEqual(activeSourceBytes);
    expect(await readFile(completedImagePath)).toEqual(completedSourceBytes);
    expect(await readFile(audioPath)).toEqual(audioSourceBytes);
    expect(await readFile(completedOutputPath)).toEqual(completedSourceBytes);
    const completedWork = await page.evaluate(async () => {
      const api = (window as unknown as { smo: SmoApi }).smo;
      const works = await api.works.list();
      return works.find((work) => work.id === 'asset-done-work');
    });
    expect(completedWork).toMatchObject({
      id: 'asset-done-work',
      status: 'done',
      outputPath: completedOutputPath,
    });
  });
});
