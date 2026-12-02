// @vitest-environment node

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MediaAssetService } from '../../src/main/media-assets';
import { MediaRegistry } from '../../src/main/media';
import { Store } from '../../src/main/store';
import type {
  GenerationRequest,
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
  WorkStatus,
} from '../../src/shared/types';

const directories: string[] = [];
const stores: Store[] = [];

interface HarnessOptions {
  deleteFile?: (filePath: string, managedRoot: string) => Promise<void>;
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smo-media-assets-'));
  directories.push(directory);
  const databasePath = join(directory, 'studio.sqlite');
  const store = new Store(databasePath);
  stores.push(store);
  const mediaRegistry = new MediaRegistry({
    avatarsDirectory: join(directory, 'avatars'),
    outputDirectory: join(directory, 'output'),
    assetsImagesDirectory: join(directory, 'assets', 'images'),
    assetsAudioDirectory: join(directory, 'assets', 'audio'),
  });
  const service = new MediaAssetService({
    dataDirectory: directory,
    store,
    mediaRegistry,
    ...(options.deleteFile === undefined ? {} : { deleteFile: options.deleteFile }),
  });

  const addSource = async (
    name: string,
    contents: string | Buffer,
    authorization: MediaAssetKind | 'none' = 'image',
  ): Promise<string> => {
    const sourcePath = join(directory, 'sources', name);
    await mkdir(dirname(sourcePath), { recursive: true });
    await writeFile(sourcePath, contents);
    if (authorization === 'image') {
      await mediaRegistry.authorizeSelectedImage(sourcePath);
    } else if (authorization === 'audio') {
      await mediaRegistry.authorizeSelectedFile(sourcePath);
    }
    return sourcePath;
  };

  return {
    addSource,
    databasePath,
    directory,
    mediaRegistry,
    service,
    store,
  };
}

function restartService(harness: {
  databasePath: string;
  directory: string;
  store: Store;
}): { service: MediaAssetService; store: Store; mediaRegistry: MediaRegistry } {
  harness.store.close();
  const store = new Store(harness.databasePath);
  stores.push(store);
  const mediaRegistry = new MediaRegistry({
    avatarsDirectory: join(harness.directory, 'avatars'),
    outputDirectory: join(harness.directory, 'output'),
    assetsImagesDirectory: join(harness.directory, 'assets', 'images'),
    assetsAudioDirectory: join(harness.directory, 'assets', 'audio'),
  });
  return {
    store,
    mediaRegistry,
    service: new MediaAssetService({
      dataDirectory: harness.directory,
      store,
      mediaRegistry,
    }),
  };
}

function requestUsing(asset: MediaAsset): GenerationRequest {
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
    outputFormat: 'mp3',
    referenceAudioPath: asset.path,
  };
}

function addReferencingWork(
  store: Store,
  asset: MediaAsset,
  status: WorkStatus,
  id = `work-${status}`,
): void {
  store.addWork({
    id,
    avatarId: null,
    mode: asset.kind === 'image' ? 'image' : 'speech',
    outputPath: null,
    status,
    metadata: { request: requestUsing(asset) },
  });
}

async function importImage(
  harness: Awaited<ReturnType<typeof createHarness>>,
  name = 'poster.png',
  contents = 'real image bytes',
): Promise<{ asset: MediaAsset; sourcePath: string }> {
  const sourcePath = await harness.addSource(name, contents);
  const result = await harness.service.importMediaAsset('image', sourcePath);
  return { asset: result.asset, sourcePath };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // A restart test already closed the previous database handle.
    }
  }
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('managed media import', () => {
  test('copies an authorized image with real metadata and preserves the source', async () => {
    const harness = await createHarness();
    const contents = Buffer.from([0, 1, 2, 3, 254, 255]);
    const sourcePath = await harness.addSource('poster.PNG', contents);

    const { asset, duplicate } = await harness.service.importMediaAsset(
      'image',
      sourcePath,
    );

    expect(duplicate).toBe(false);
    expect(asset).toMatchObject({
      kind: 'image',
      name: 'poster',
      originalName: 'poster.PNG',
      extension: '.png',
      sizeBytes: contents.length,
      sha256: createHash('sha256').update(contents).digest('hex'),
    });
    expect(asset.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(asset.path).toBe(
      join(harness.directory, 'assets', 'images', `${asset.id}.png`),
    );
    expect(new Date(asset.createdAt).toISOString()).toBe(asset.createdAt);
    expect(asset.updatedAt).toBe(asset.createdAt);
    await expect(readFile(asset.path)).resolves.toEqual(contents);
    await expect(readFile(sourcePath)).resolves.toEqual(contents);
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
  });

  test('stores authorized audio under assets/audio with a normalized extension', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource(
      'narration.MP3',
      'real audio bytes',
      'audio',
    );

    const { asset } = await harness.service.importMediaAsset('audio', sourcePath);

    expect(asset).toMatchObject({
      kind: 'audio',
      name: 'narration',
      originalName: 'narration.MP3',
      extension: '.mp3',
      sizeBytes: Buffer.byteLength('real audio bytes'),
    });
    expect(asset.path).toBe(
      join(harness.directory, 'assets', 'audio', `${asset.id}.mp3`),
    );
    await expect(readFile(asset.path)).resolves.toEqual(
      Buffer.from('real audio bytes'),
    );
  });

  test('deduplicates equal content within a kind across different source names', async () => {
    const harness = await createHarness();
    const firstPath = await harness.addSource('first.png', 'same bytes');
    const secondPath = await harness.addSource('second.png', 'same bytes');

    const first = await harness.service.importMediaAsset('image', firstPath);
    const second = await harness.service.importMediaAsset('image', secondPath);

    expect(first.duplicate).toBe(false);
    expect(second).toEqual({ asset: first.asset, duplicate: true });
    expect(harness.store.listMediaAssets('image')).toEqual([first.asset]);
    await expect(
      readdir(join(harness.directory, 'assets', 'images')),
    ).resolves.toEqual([`${first.asset.id}.png`]);
    await expect(readFile(secondPath)).resolves.toEqual(Buffer.from('same bytes'));
  });

  test('allows identical bytes as separate image and audio assets', async () => {
    const harness = await createHarness();
    const imagePath = await harness.addSource('same.png', 'same bytes');
    const audioPath = await harness.addSource('same.mp3', 'same bytes', 'audio');

    const image = await harness.service.importMediaAsset('image', imagePath);
    const audio = await harness.service.importMediaAsset('audio', audioPath);

    expect(audio.duplicate).toBe(false);
    expect(audio.asset.id).not.toBe(image.asset.id);
    expect(harness.store.listMediaAssets()).toHaveLength(2);
  });

  test('uses distinct UUID destinations for equal names with different content', async () => {
    const harness = await createHarness();
    const firstPath = await harness.addSource('first/same.png', 'first contents');
    const secondPath = await harness.addSource('second/same.png', 'second contents');

    const first = await harness.service.importMediaAsset('image', firstPath);
    const second = await harness.service.importMediaAsset('image', secondPath);

    expect(second.asset.name).toBe(first.asset.name);
    expect(second.asset.id).not.toBe(first.asset.id);
    expect(second.asset.path).not.toBe(first.asset.path);
    await expect(readFile(first.asset.path)).resolves.toEqual(
      Buffer.from('first contents'),
    );
    await expect(readFile(second.asset.path)).resolves.toEqual(
      Buffer.from('second contents'),
    );
  });

  test('returns independent results when a batch contains a bad file', async () => {
    const harness = await createHarness();
    const goodPath = await harness.addSource('good.png', 'good');
    const badPath = await harness.addSource('bad.png', 'bad', 'none');

    const results = await harness.service.importMediaAssets({
      kind: 'image',
      filePaths: [badPath, goodPath],
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      asset: null,
      sourcePath: badPath,
      duplicate: false,
    });
    expect(results[0]?.error).toMatch(/authorized|selected/i);
    expect(results[1]).toMatchObject({
      sourcePath: goodPath,
      error: null,
      duplicate: false,
    });
    expect(results[1]?.asset?.kind).toBe('image');
    expect(harness.store.listMediaAssets()).toHaveLength(1);
  });

  test('renames only display metadata and persists the update time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-12-02T08:00:00.000Z');
    const harness = await createHarness();
    const { asset } = await importImage(harness);
    vi.setSystemTime('2026-12-02T09:00:00.000Z');

    const renamed = await harness.service.renameMediaAsset(
      asset.id,
      '  Launch cover  ',
    );

    expect(renamed).toEqual({
      ...asset,
      name: 'Launch cover',
      updatedAt: '2026-12-02T09:00:00.000Z',
    });
    expect(harness.store.findMediaAsset(asset.id)).toEqual(renamed);
  });

  test('recovers records and managed bytes after closing and reopening SQLite', async () => {
    const harness = await createHarness();
    const { asset, sourcePath } = await importImage(harness);

    const restarted = restartService(harness);

    expect(restarted.service.listMediaAssets()).toEqual([asset]);
    expect(restarted.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(readFile(asset.path)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
    await expect(readFile(sourcePath)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
  });

  test('authorizes a managed import for selection checks and media URLs immediately', async () => {
    const harness = await createHarness();
    const { asset } = await importImage(harness);

    await expect(harness.mediaRegistry.isSelectedFile(asset.path)).resolves.toBe(true);
    await expect(harness.mediaRegistry.isSelectedImage(asset.path)).resolves.toBe(true);
    const url = await harness.mediaRegistry.createMediaUrl(asset.path);
    expect(harness.mediaRegistry.resolveMediaUrl(url)).toBe(asset.path);
  });

  test('authorizes a restored asset with a new MediaRegistry after restart', async () => {
    const harness = await createHarness();
    const { asset } = await importImage(harness);

    const restarted = restartService(harness);

    await expect(restarted.mediaRegistry.isSelectedFile(asset.path)).resolves.toBe(true);
    await expect(restarted.mediaRegistry.isSelectedImage(asset.path)).resolves.toBe(true);
    const url = await restarted.mediaRegistry.createMediaUrl(asset.path);
    expect(restarted.mediaRegistry.resolveMediaUrl(url)).toBe(asset.path);
  });

  test('rejects an otherwise valid file that MediaRegistry did not authorize', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('private.png', 'private', 'none');

    await expect(
      harness.service.importMediaAsset('image', sourcePath),
    ).rejects.toThrow(/authorized|selected/i);
    expect(harness.store.listMediaAssets()).toEqual([]);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('private'));
  });

  test.each([
    { kind: 'image' as const, name: 'movie.mp4' },
    { kind: 'audio' as const, name: 'picture.png' },
    { kind: 'image' as const, name: 'notes.txt' },
  ])('rejects $name as $kind without creating a managed copy', async ({ kind, name }) => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource(name, 'wrong kind', 'none');

    await expect(
      harness.service.importMediaAsset(kind, sourcePath),
    ).rejects.toThrow(/unsupported|extension/i);
    expect(harness.store.listMediaAssets()).toEqual([]);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('wrong kind'));
  });

  test.each([
    { scenario: 'relative', path: 'relative.png' },
    { scenario: 'missing', path: 'missing.png' },
  ])('rejects a $scenario source path', async ({ path }) => {
    const harness = await createHarness();

    await expect(
      harness.service.importMediaAsset('image', path),
    ).rejects.toThrow(/absolute|exist|regular|file/i);
    expect(harness.store.listMediaAssets()).toEqual([]);
  });

  test('rejects a directory even when its name has an image extension', async () => {
    const harness = await createHarness();
    const sourcePath = join(harness.directory, 'sources', 'directory.png');
    await mkdir(sourcePath, { recursive: true });

    await expect(
      harness.service.importMediaAsset('image', sourcePath),
    ).rejects.toThrow(/regular|file/i);
  });

  test('rejects an authorized source reached through a directory junction', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('real/source.png', 'linked bytes');
    const linkedDirectory = join(harness.directory, 'sources', 'linked');
    await symlink(dirname(sourcePath), linkedDirectory, 'junction');
    const linkedPath = join(linkedDirectory, 'source.png');
    await harness.mediaRegistry.authorizeSelectedImage(linkedPath);

    await expect(
      harness.service.importMediaAsset('image', linkedPath),
    ).rejects.toThrow(/link|canonical|regular/i);
    expect(harness.store.listMediaAssets()).toEqual([]);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('linked bytes'));
  });

  test('cleans temporary and destination files when the database insert fails', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('cleanup.png', 'cleanup bytes');
    vi.spyOn(harness.store, 'createMediaAsset').mockImplementation(() => {
      throw new Error('forced database failure');
    });

    await expect(
      harness.service.importMediaAsset('image', sourcePath),
    ).rejects.toThrow('forced database failure');

    await expect(
      readdir(join(harness.directory, 'assets', 'images')),
    ).resolves.toEqual([]);
    expect(harness.store.listMediaAssets()).toEqual([]);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('cleanup bytes'));
  });

  test('refuses duplicate cleanup through a junction without deleting outside bytes', async () => {
    const harness = await createHarness();
    const first = await importImage(harness, 'first.png', 'duplicate bytes');
    const secondPath = await harness.addSource('second.png', 'duplicate bytes');
    const imagesDirectory = join(harness.directory, 'assets', 'images');
    const movedDirectory = join(harness.directory, 'assets', 'images-moved');
    const outsideDirectory = join(harness.directory, 'outside-duplicate');
    const listMediaAssets = harness.store.listMediaAssets.bind(harness.store);
    let outsideFile = '';
    let swapped = false;
    vi.spyOn(harness.store, 'listMediaAssets').mockImplementation((kind) => {
      const assets = listMediaAssets(kind);
      if (!swapped && assets.some((asset) => asset.id === first.asset.id)) {
        swapped = true;
        renameSync(imagesDirectory, movedDirectory);
        const temporaryName = readdirSync(movedDirectory).find(
          (name) => name.startsWith('.') && name.endsWith('.tmp'),
        );
        expect(temporaryName).toBeDefined();
        mkdirSync(outsideDirectory, { recursive: true });
        outsideFile = join(outsideDirectory, temporaryName!);
        writeFileSync(outsideFile, 'outside duplicate bytes');
        symlinkSync(outsideDirectory, imagesDirectory, 'junction');
      }
      return assets;
    });

    const outcome = await harness.service
      .importMediaAsset('image', secondPath)
      .catch((error: unknown) => error);

    await expect(readFile(outsideFile)).resolves.toEqual(
      Buffer.from('outside duplicate bytes'),
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(String(outcome)).toMatch(/link|junction|managed|cleanup/i);
    await expect(readFile(secondPath)).resolves.toEqual(
      Buffer.from('duplicate bytes'),
    );
  });

  test('refuses failure cleanup through a junction without deleting outside bytes', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('failure-junction.png', 'managed bytes');
    const imagesDirectory = join(harness.directory, 'assets', 'images');
    const movedDirectory = join(harness.directory, 'assets', 'images-moved');
    const outsideDirectory = join(harness.directory, 'outside-failure');
    let outsideFile = '';
    vi.spyOn(harness.store, 'createMediaAsset').mockImplementation((input) => {
      renameSync(imagesDirectory, movedDirectory);
      mkdirSync(outsideDirectory, { recursive: true });
      outsideFile = join(outsideDirectory, basename(input.path));
      writeFileSync(outsideFile, 'outside failure bytes');
      symlinkSync(outsideDirectory, imagesDirectory, 'junction');
      throw new Error('forced database failure with junction');
    });

    const outcome = await harness.service
      .importMediaAsset('image', sourcePath)
      .catch((error: unknown) => error);

    await expect(readFile(outsideFile)).resolves.toEqual(
      Buffer.from('outside failure bytes'),
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(String(outcome)).toMatch(/link|junction|managed|cleanup/i);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('managed bytes'));
  });
});

describe('managed media deletion', () => {
  test('rejects an avatar reference and keeps the database row and bytes', async () => {
    const harness = await createHarness();
    const { asset } = await importImage(harness);
    const avatar = harness.store.createAvatar({
      name: 'Referenced avatar',
      photoPath: asset.path,
    });

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      new RegExp(`avatar.*${avatar.id}`, 'i'),
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(readFile(asset.path)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
  });

  test.each(['pending', 'running'] as const)(
    'rejects a %s work reference and keeps the managed copy',
    async (status) => {
      const harness = await createHarness();
      const { asset } = await importImage(harness);
      addReferencingWork(harness.store, asset, status);

      await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
        /active|pending|running/i,
      );
      expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
      await expect(readFile(asset.path)).resolves.toEqual(
        Buffer.from('real image bytes'),
      );
    },
  );

  test('rejects a failed work retry reference and keeps the managed copy', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('retry.mp3', 'retry audio', 'audio');
    const { asset } = await harness.service.importMediaAsset('audio', sourcePath);
    addReferencingWork(harness.store, asset, 'failed');

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      /failed.*retr|retr.*failed/i,
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(readFile(asset.path)).resolves.toEqual(Buffer.from('retry audio'));
  });

  test('allows deletion referenced only by a completed work request', async () => {
    const harness = await createHarness();
    const { asset, sourcePath } = await importImage(harness);
    addReferencingWork(harness.store, asset, 'done');

    await harness.service.deleteMediaAsset(asset.id);

    expect(harness.store.findMediaAsset(asset.id)).toBeNull();
    expect(harness.store.getWork('work-done')?.status).toBe('done');
    await expect(readFile(asset.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(sourcePath)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
  });

  test('deletes only the managed copy and its database record', async () => {
    const harness = await createHarness();
    const { asset, sourcePath } = await importImage(harness);

    await harness.service.deleteMediaAsset(asset.id);

    expect(harness.store.listMediaAssets()).toEqual([]);
    await expect(readFile(asset.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(sourcePath)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
  });

  test('refuses an outside database path without deleting the original file', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('outside.png', 'outside bytes', 'none');
    const asset = harness.store.createMediaAsset({
      id: 'outside-asset',
      kind: 'image',
      name: 'outside',
      originalName: 'outside.png',
      path: sourcePath,
      extension: '.png',
      sizeBytes: 13,
      sha256: 'a'.repeat(64),
    });

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      /managed|inside|containment/i,
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(readFile(sourcePath)).resolves.toEqual(Buffer.from('outside bytes'));
  });

  test('refuses a Windows device name stored in asset metadata', async () => {
    const harness = await createHarness();
    const asset = harness.store.createMediaAsset({
      id: 'CON',
      kind: 'image',
      name: 'device',
      originalName: 'CON.png',
      path: join(harness.directory, 'assets', 'images', 'CON.png'),
      extension: '.png',
      sizeBytes: 0,
      sha256: 'b'.repeat(64),
    });

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      /device|invalid/i,
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
  });

  test('refuses a managed directory replaced by a junction', async () => {
    const harness = await createHarness();
    const { asset } = await importImage(harness);
    const imagesDirectory = join(harness.directory, 'assets', 'images');
    const movedDirectory = join(harness.directory, 'assets', 'images-real');
    await rename(imagesDirectory, movedDirectory);
    await symlink(movedDirectory, imagesDirectory, 'junction');

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      /link|junction|real directory/i,
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(
      readFile(join(movedDirectory, `${asset.id}.png`)),
    ).resolves.toEqual(Buffer.from('real image bytes'));
  });

  test('surfaces a delete failure and retains both the record and file', async () => {
    const harness = await createHarness({
      deleteFile: async () => {
        throw new Error('forced safe delete failure');
      },
    });
    const { asset } = await importImage(harness);

    await expect(harness.service.deleteMediaAsset(asset.id)).rejects.toThrow(
      'forced safe delete failure',
    );
    expect(harness.store.findMediaAsset(asset.id)).toEqual(asset);
    await expect(readFile(asset.path)).resolves.toEqual(
      Buffer.from('real image bytes'),
    );
    expect(() =>
      harness.store.createAvatar({
        name: 'Allowed after failed deletion',
        photoPath: asset.path,
      }),
    ).not.toThrow();
  });

  test.each(['avatar', 'work'] as const)(
    'rejects an interleaved new %s reference while safe deletion waits',
    async (referenceKind) => {
      let referenceError: unknown = null;
      const harness = await createHarness({
        deleteFile: async (filePath) => {
          try {
            if (referenceKind === 'avatar') {
              harness.store.createAvatar({
                name: 'Interleaved avatar',
                photoPath: asset.path,
              });
            } else {
              addReferencingWork(harness.store, asset, 'pending', 'interleaved-work');
            }
          } catch (error) {
            referenceError = error;
          }
          await rm(filePath);
        },
      });
      const { asset } = await importImage(harness);

      await expect(harness.service.deleteMediaAsset(asset.id)).resolves.toBeUndefined();

      expect(referenceError).toBeInstanceOf(Error);
      expect(String(referenceError)).toMatch(/pending.*delet|delet.*pending/i);
      expect(harness.store.listAvatars()).toEqual([]);
      expect(harness.store.getWork('interleaved-work')).toBeNull();
      expect(harness.store.findMediaAsset(asset.id)).toBeNull();
      await expect(readFile(asset.path)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
});

describe('media import result contract', () => {
  test('keeps the source path and duplicate flag on every result', async () => {
    const harness = await createHarness();
    const sourcePath = await harness.addSource('contract.png', 'contract');

    const results: MediaAssetImportResult[] =
      await harness.service.importMediaAssets({
      kind: 'image',
      filePaths: [sourcePath, sourcePath],
      });

    expect(results.map((result) => result.sourcePath)).toEqual([
      sourcePath,
      sourcePath,
    ]);
    expect(results.map((result) => result.duplicate)).toEqual([false, true]);
    expect(results.map((result) => result.error)).toEqual([null, null]);
    expect(results[1]?.asset).toEqual(results[0]?.asset);
  });
});
