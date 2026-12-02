// @vitest-environment node

import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { MediaRegistry } from '../../src/main/media';

describe('MediaRegistry managed image authorization', () => {
  let directory: string;
  let outputDirectory: string;
  let registry: MediaRegistry;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'smo-managed-images-'));
    outputDirectory = join(directory, 'output');
    await mkdir(join(outputDirectory, 'SMO-Image'), { recursive: true });
    registry = new MediaRegistry({
      avatarsDirectory: join(directory, 'avatars'),
      outputDirectory,
    });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test('managed 输出图像与 isSelectedFile 一样无需显式选择', async () => {
    const source = join(outputDirectory, 'SMO-Image', 'generated.png');
    await writeFile(source, 'generated-image');

    await expect(registry.isSelectedFile(source)).resolves.toBe(true);
    await expect(registry.isSelectedImage(source)).resolves.toBe(true);
  });

  test('managed roots 不授权根外图片，显式选择后才可用', async () => {
    const source = join(directory, 'outside.png');
    await writeFile(source, 'outside-image');

    await expect(registry.isSelectedImage(source)).resolves.toBe(false);
    await registry.authorizeSelectedImage(source);
    await expect(registry.isSelectedImage(source)).resolves.toBe(true);
  });

  test('managed asset roots authorize image/audio immediately and after recreation', async () => {
    const imagesDirectory = join(directory, 'assets', 'images');
    const audioDirectory = join(directory, 'assets', 'audio');
    await mkdir(imagesDirectory, { recursive: true });
    await mkdir(audioDirectory, { recursive: true });
    const image = join(imagesDirectory, 'image.png');
    const audio = join(audioDirectory, 'audio.mp3');
    await writeFile(image, 'managed-image');
    await writeFile(audio, 'managed-audio');
    const options = {
      avatarsDirectory: join(directory, 'avatars'),
      outputDirectory,
      assetsImagesDirectory: imagesDirectory,
      assetsAudioDirectory: audioDirectory,
    };
    const first = new MediaRegistry(options);

    await expect(first.isSelectedImage(image)).resolves.toBe(true);
    await expect(first.isSelectedFile(audio)).resolves.toBe(true);
    const imageUrl = await first.createMediaUrl(image);
    const audioUrl = await first.createMediaUrl(audio);
    expect(first.resolveMediaUrl(imageUrl)).toBe(image);
    expect(first.resolveMediaUrl(audioUrl)).toBe(audio);

    const restarted = new MediaRegistry(options);
    await expect(restarted.isSelectedImage(image)).resolves.toBe(true);
    await expect(restarted.isSelectedFile(audio)).resolves.toBe(true);
    const restartedUrl = await restarted.createMediaUrl(image);
    expect(restarted.resolveMediaUrl(restartedUrl)).toBe(image);
  });

  test('rejects an asset root replaced by a junction instead of authorizing outside files', async () => {
    const imagesDirectory = join(directory, 'assets', 'images');
    const movedDirectory = join(directory, 'assets', 'images-real');
    const outsideDirectory = join(directory, 'outside-images');
    await mkdir(imagesDirectory, { recursive: true });
    await mkdir(outsideDirectory, { recursive: true });
    const outsideImage = join(outsideDirectory, 'escape.png');
    await writeFile(outsideImage, 'outside-image');
    const assetRegistry = new MediaRegistry({
      avatarsDirectory: join(directory, 'avatars'),
      outputDirectory,
      assetsImagesDirectory: imagesDirectory,
    });
    await rename(imagesDirectory, movedDirectory);
    await symlink(outsideDirectory, imagesDirectory, 'junction');
    const alias = join(imagesDirectory, 'escape.png');

    await expect(assetRegistry.isSelectedImage(alias)).resolves.toBe(false);
    await expect(assetRegistry.isSelectedFile(alias)).resolves.toBe(false);
    await expect(assetRegistry.createMediaUrl(alias)).rejects.toThrow(/not allowed/i);
  });
});
