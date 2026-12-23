// @vitest-environment node

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createPackage } from '@electron/asar';
import sharp from 'sharp';
import { afterEach, expect, test } from 'vitest';
import {
  PACKAGE_TEST_API_KEY,
  scanSensitiveAsar,
  scanSensitiveFiles,
} from '../fixtures/sensitive-files';

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'smo-sensitive-scan-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

test('asar scan reports archived sensitive payloads and only exempts the exact brand icon', async () => {
  const directory = await createTemporaryDirectory();
  const source = join(directory, 'source');
  const archive = join(directory, 'fixture.asar');
  const png = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 32, g: 148, b: 112 },
    },
  }).png().toBuffer();
  const entries: Array<{ path: string; contents: Buffer | string }> = [
    { path: 'dist/renderer/brand/icon.png', contents: png },
    { path: 'dist/renderer/brand/unknown.png', contents: png },
    { path: 'dist/renderer/assets/user-image.png', contents: png },
    { path: 'test-results/failure.json', contents: '{"failed":1}' },
    {
      path: 'dist/main/bundle.js.map',
      contents: JSON.stringify({ sourcesContent: [PACKAGE_TEST_API_KEY] }),
    },
    { path: 'dist/main/studio.sqlite', contents: 'database' },
    { path: 'dist/main/debug.log', contents: 'log' },
    { path: 'dist/main/model.safetensors', contents: 'weights' },
    { path: 'dist/main/clip.mp4', contents: 'video' },
  ];
  for (const entry of entries) {
    const filePath = join(source, entry.path);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, entry.contents);
  }
  await createPackage(source, archive);

  const violations = await scanSensitiveAsar(archive);

  expect(violations).toEqual(expect.arrayContaining([
    `${archive}::dist/renderer/brand/unknown.png`,
    `${archive}::dist/renderer/assets/user-image.png`,
    `${archive}::test-results`,
    `${archive}::dist/main/bundle.js.map (contains test API key)`,
    `${archive}::dist/main/studio.sqlite`,
    `${archive}::dist/main/debug.log`,
    `${archive}::dist/main/model.safetensors`,
    `${archive}::dist/main/clip.mp4`,
  ]));
  expect(violations).not.toContain(`${archive}::dist/renderer/brand/icon.png`);
});

test('external scan allows only the three reviewed brand files', async () => {
  const root = await createTemporaryDirectory();
  const allowed = [
    'resources/brand/icon.ico',
    'resources/brand/icon.png',
    'resources/brand/logo-original.jpg',
  ];
  for (const relativePath of [...allowed, 'resources/brand/unknown.png']) {
    const filePath = join(root, relativePath);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, 'reviewed fixture bytes');
  }

  expect(await scanSensitiveFiles(root)).toEqual([
    join(root, 'resources', 'brand', 'unknown.png'),
  ]);
});
