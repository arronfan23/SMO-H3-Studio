// @vitest-environment node

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Store } from '../../src/main/store';
import { WorkService, type WorkServiceOptions } from '../../src/main/works';
import type { LongAudioWorkMetadata } from '../../src/shared/types';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const execFileMock = vi.mocked(execFile);

interface ExecFileOptions {
  env?: NodeJS.ProcessEnv;
}

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

function mockExecFile(
  handler: (file: string, args: string[], options: ExecFileOptions) => void | Promise<void>,
): void {
  execFileMock.mockImplementation(
    ((file: string, args: string[], options: ExecFileOptions, callback: ExecFileCallback) => {
      Promise.resolve()
        .then(() => handler(file, args, options))
        .then(
          () => callback(null, '', ''),
          (error: unknown) => callback(error as Error, '', ''),
        );
      return undefined;
    }) as unknown as typeof execFile,
  );
}

function parseDeletePaths(options: ExecFileOptions): string[] {
  return JSON.parse(options.env?.SMO_WORK_DELETE_PATHS ?? '[]') as string[];
}

beforeEach(() => {
  execFileMock.mockReset();
  // Keep the suite off real PowerShell processes; the handle-deletion sample
  // test opts back into the real implementation explicitly.
  mockExecFile(async (_file, _args, options) => {
    await Promise.all(parseDeletePaths(options).map((filePath) => rm(filePath, { force: true })));
    const treeRoot = options.env?.SMO_WORK_DELETE_ROOT;
    if (treeRoot === undefined) {
      return;
    }
    const treeFiles = JSON.parse(
      options.env?.SMO_WORK_DELETE_TREE_FILES ?? '[]',
    ) as string[];
    const treeDirectories = JSON.parse(
      options.env?.SMO_WORK_DELETE_TREE_DIRECTORIES ?? '[]',
    ) as string[];
    await Promise.all(treeFiles.map((filePath) => rm(join(treeRoot, filePath), { force: true })));
    for (const directoryPath of treeDirectories) {
      await rmdir(join(treeRoot, directoryPath));
    }
    if (options.env?.SMO_WORK_DELETE_ROOT_DIRECTORY === '1') {
      await rmdir(treeRoot);
    }
  });
});

interface Harness {
  directory: string;
  outputDirectory: string;
  store: Store;
  service: WorkService;
  avatarId: string;
  openFolder: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>;
}

function createLongAudioMetadata(
  segmentPaths: string[],
  outputPath: string | null,
): LongAudioWorkMetadata {
  return {
    version: 1,
    planHash: 'plan-hash',
    plan: {
      trimStartMs: 0,
      sourceDurationMs: segmentPaths.length * 12_000,
      finalDurationMs: segmentPaths.length * 12_000 + 2_000,
      segmentCount: segmentPaths.length,
      segments: segmentPaths.map((_, index) => ({
        index,
        startMs: index * 12_000,
        durationMs: 12_000,
        tailMs: index === segmentPaths.length - 1 ? 2_000 : 0,
      })),
    },
    segments: segmentPaths.map((segmentPath, index) => ({
      index,
      start: index * 12_000,
      duration: 12_000,
      tail: index === segmentPaths.length - 1 ? 2_000 : 0,
      status: 'done',
      promptId: `prompt-${index}`,
      outputPath: segmentPath,
      error: null,
    })),
    currentSegment: null,
    phase: 'done',
    assembly: { status: 'done', outputPath, error: null },
  };
}

async function createManagedLongAudioAssets(outputDirectory: string, workId: string) {
  const workDirectory = join(outputDirectory, 'SMO-H3', workId);
  const segmentDirectory = join(workDirectory, 'segments');
  const finalPath = join(workDirectory, 'final.mp4');
  const temporaryPath = join(
    workDirectory,
    '.final.mp4.1234.assembly-id.tmp.mp4',
  );
  const segmentPath = join(segmentDirectory, '000.mp4');
  await mkdir(segmentDirectory, { recursive: true });
  await Promise.all(
    [finalPath, temporaryPath, segmentPath].map(async (filePath) =>
      writeFile(filePath, 'media'),
    ),
  );
  return { workDirectory, segmentDirectory, finalPath, temporaryPath, segmentPath };
}

const harnesses: Harness[] = [];

async function createHarness(
  removeFile?: WorkServiceOptions['removeFile'],
): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'smo-works-'));
  const outputDirectory = join(directory, 'output');
  await mkdir(outputDirectory, { recursive: true });
  const store = new Store(join(directory, 'studio.sqlite'));
  const openFolder = vi.fn(async (_path: string): Promise<void> => undefined);
  const avatar = store.createAvatar({
    name: 'Presenter',
    photoPath: join(directory, 'photo.png'),
  });
  const service = new WorkService({
    outputDirectory,
    store,
    openFolder,
    ...(removeFile === undefined ? {} : { removeFile }),
  });
  const harness: Harness = {
    directory,
    outputDirectory,
    store,
    service,
    avatarId: avatar.id,
    openFolder,
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  const pending = harnesses.splice(0);
  for (const harness of pending) {
    harness.store.close();
    await rm(harness.directory, { recursive: true, force: true });
  }
});

describe('WorkService favorites and safe reveal', () => {
  test('persists favorites across restart and preserves every existing metadata field', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'SMO-Image', 'favorite.png');
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, 'image');
    const work = harness.store.addWork({
      id: 'favorite',
      avatarId: null,
      mode: 'image',
      outputPath,
      status: 'done',
      metadata: {
        modelId: 'anima-turbo',
        workflowVersion: 'anima-turbo.json',
        batchId: 'batch-1',
        batchTotal: 3,
        request: {
          mode: 'image',
          modelId: 'anima-turbo',
          prompt: '保留完整快照',
          width: 1344,
          height: 768,
          seed: 42,
          steps: 31,
        },
        custom: { keep: true },
      },
    });

    const favorite = harness.service.setFavorite(work.id, true);

    expect(favorite).toEqual({
      ...work,
      metadata: { ...work.metadata, favorite: true },
    });
    expect(favorite.outputPath).toBe(outputPath);
    expect(harness.openFolder).not.toHaveBeenCalled();

    harness.store.close();
    harness.store = new Store(join(harness.directory, 'studio.sqlite'));
    expect(harness.store.getWork(work.id)).toEqual(favorite);

    const reopenedService = new WorkService({
      outputDirectory: harness.outputDirectory,
      store: harness.store,
      openFolder: harness.openFolder,
    });
    const unfavorite = reopenedService.setFavorite(work.id, false);
    expect(unfavorite.metadata).toEqual({ ...work.metadata, favorite: false });
    expect(harness.store.getWork(work.id)).toEqual(unfavorite);
  });

  test('rejects favoriting an unknown work without touching output files', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'untouched.png');
    await writeFile(outputPath, 'image');

    expect(() => harness.service.setFavorite('missing', true)).toThrow(/work not found/i);
    expect(existsSync(outputPath)).toBe(true);
  });

  test('reveals only the app-services output directory when no id is supplied', async () => {
    const harness = await createHarness();

    await harness.service.revealWork();

    expect(harness.openFolder).toHaveBeenCalledWith(await realpath(harness.outputDirectory));
  });

  test('reveals the registered work output parent after canonical path validation', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'SMO-Image', 'nested', 'work.png');
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, 'image');
    const work = harness.store.addWork({
      id: 'nested-work',
      avatarId: null,
      mode: 'image',
      outputPath,
      status: 'done',
    });

    await harness.service.revealWork(work.id);

    expect(harness.openFolder).toHaveBeenCalledWith(dirname(await realpath(outputPath)));
  });

  test('rejects unknown works and missing outputs', async () => {
    const harness = await createHarness();
    const work = harness.store.addWork({
      id: 'missing-output',
      avatarId: null,
      mode: 'image',
      outputPath: join(harness.outputDirectory, 'missing.png'),
      status: 'done',
    });
    const noOutput = harness.store.addWork({
      id: 'no-output',
      avatarId: null,
      mode: 'image',
      outputPath: null,
      status: 'failed',
    });

    await expect(harness.service.revealWork('unknown')).rejects.toThrow(/work not found/i);
    await expect(harness.service.revealWork(work.id)).rejects.toThrow(/does not exist|not found/i);
    await expect(harness.service.revealWork(noOutput.id)).rejects.toThrow(/output|输出/i);
    expect(harness.openFolder).not.toHaveBeenCalled();
  });

  test('rejects a registered path outside the output directory', async () => {
    const harness = await createHarness();
    const outside = join(harness.directory, 'outside.png');
    await writeFile(outside, 'image');
    const work = harness.store.addWork({
      id: 'outside-work',
      avatarId: null,
      mode: 'image',
      outputPath: outside,
      status: 'done',
    });

    await expect(harness.service.revealWork(work.id)).rejects.toThrow(/output directory/i);
    expect(harness.openFolder).not.toHaveBeenCalled();
  });
});

describe('WorkService.downloadWork', () => {
  async function addImageWork(
    harness: Harness,
    id: string,
    outputPath: string,
    status: 'done' | 'running' = 'done',
  ) {
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, Buffer.from([0, 1, 2, 3, 127, 128, 255]));
    return harness.store.addWork({
      id,
      avatarId: null,
      mode: 'image',
      outputPath,
      status,
    });
  }

  test('copies a real completed output to the user-selected path', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'SMO-Image', 'source.png');
    const work = await addImageWork(harness, 'download-work', outputPath);
    const savedPath = join(harness.directory, 'exports', 'saved.png');
    await mkdir(dirname(savedPath), { recursive: true });
    const showSaveDialog = vi.fn(async (_options: { defaultPath?: string }) => ({
      canceled: false,
      filePath: savedPath,
    }));
    const service = new WorkService({
      outputDirectory: harness.outputDirectory,
      store: harness.store,
      showSaveDialog,
    });

    await expect(service.downloadWork(work.id)).resolves.toBe(savedPath);

    expect(await readFile(savedPath)).toEqual(await readFile(outputPath));
    expect(showSaveDialog).toHaveBeenCalledWith({
      defaultPath: await realpath(outputPath),
    });
  });

  test('returns null without copying when the save dialog is cancelled', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'SMO-Image', 'cancel.png');
    const work = await addImageWork(harness, 'cancel-work', outputPath);
    const showSaveDialog = vi.fn(async () => ({ canceled: true, filePath: '' }));
    const service = new WorkService({
      outputDirectory: harness.outputDirectory,
      store: harness.store,
      showSaveDialog,
    });

    await expect(service.downloadWork(work.id)).resolves.toBeNull();
    expect(showSaveDialog).toHaveBeenCalledTimes(1);
  });

  test('rejects unknown, outside, and non-done works before showing a dialog', async () => {
    const harness = await createHarness();
    const outsidePath = join(harness.directory, 'outside.png');
    const outside = await addImageWork(harness, 'outside-download', outsidePath);
    const runningPath = join(harness.outputDirectory, 'SMO-Image', 'running.png');
    const running = await addImageWork(
      harness,
      'running-download',
      runningPath,
      'running',
    );
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: 'unused.png' }));
    const service = new WorkService({
      outputDirectory: harness.outputDirectory,
      store: harness.store,
      showSaveDialog,
    });

    await expect(service.downloadWork('unknown')).rejects.toThrow(/work not found/i);
    await expect(service.downloadWork(outside.id)).rejects.toThrow(/output directory/i);
    await expect(service.downloadWork(running.id)).rejects.toThrow(/completed|done/i);
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  test('rejects selecting the source file as the destination without changing it', async () => {
    const harness = await createHarness();
    const outputPath = join(harness.outputDirectory, 'SMO-Image', 'same.png');
    const work = await addImageWork(harness, 'same-download', outputPath);
    const original = await readFile(outputPath);
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: outputPath,
    }));
    const service = new WorkService({
      outputDirectory: harness.outputDirectory,
      store: harness.store,
      showSaveDialog,
    });

    await expect(service.downloadWork(work.id)).rejects.toThrow(/same|source|destination/i);
    expect(await readFile(outputPath)).toEqual(original);
  });
});

describe('WorkService.deleteWork', () => {
  test.each([
    { mode: 'speech' as const, extension: 'wav' },
    { mode: 'speech' as const, extension: 'mp3' },
    { mode: 'speech' as const, extension: 'flac' },
    { mode: 'speech' as const, extension: 'm4a' },
    { mode: 'image' as const, extension: 'png' },
    { mode: 'image' as const, extension: 'jpg' },
    { mode: 'image' as const, extension: 'jpeg' },
    { mode: 'image' as const, extension: 'webp' },
  ])('deletes a $mode 作品 with .$extension media without touching source files', async ({
    mode,
    extension,
  }) => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = `${mode}-${extension}`;
    const outputPath = join(outputDirectory, `${workId}.${extension}`);
    const associatedAsset = join(outputDirectory, `${workId}_cover.png`);
    const referenceMedia = join(directory, `reference.${extension}`);
    const avatarPhoto = join(directory, 'photo.png');
    await Promise.all(
      [outputPath, associatedAsset, referenceMedia, avatarPhoto].map(async (filePath) =>
        writeFile(filePath, 'media'),
      ),
    );
    store.addWork({
      id: workId,
      avatarId: null,
      mode,
      outputPath,
      status: 'done',
    });

    await service.deleteWork(workId);

    expect(existsSync(outputPath)).toBe(false);
    expect(existsSync(associatedAsset)).toBe(false);
    expect(existsSync(referenceMedia)).toBe(true);
    expect(existsSync(avatarPhoto)).toBe(true);
    expect(store.getWork(workId)).toBeNull();
  });

  test('deletes a done work record and all associated assets, keeping unrelated files', async () => {
    const { directory, outputDirectory, store, service, avatarId } = await createHarness();
    const workId = 'done-work';
    const videoPath = join(outputDirectory, `${workId}.mp4`);
    const siblingVideo = join(outputDirectory, 'sibling.mp4');
    const sourcePhoto = join(directory, 'photo.png');
    const uploadedAsset = join(outputDirectory, 'upload.png');
    const otherWorkImage = join(outputDirectory, 'other-work.png');
    const otherWorkAudio = join(outputDirectory, 'other-work_asset.mp3');
    const similarlyNamedFile = join(outputDirectory, `${workId}-notes.png`);
    const nonAssetFile = join(outputDirectory, `${workId}_notes.txt`);
    const nestedDirectory = join(outputDirectory, `${workId}_nested`);
    const nestedAsset = join(nestedDirectory, `${workId}.png`);
    const associatedAssets = [
      join(outputDirectory, `${workId}.png`),
      ...['jpg', 'jpeg', 'webp', 'mp4', 'webm', 'gif', 'wav', 'mp3', 'flac', 'ogg', 'm4a'].map(
        (extension) => join(outputDirectory, `${workId}_asset.${extension}`),
      ),
    ];
    await writeFile(videoPath, 'video');
    await mkdir(nestedDirectory);
    await Promise.all(
      [
        siblingVideo,
        sourcePhoto,
        uploadedAsset,
        otherWorkImage,
        otherWorkAudio,
        similarlyNamedFile,
        nonAssetFile,
        nestedAsset,
        ...associatedAssets,
      ].map(async (filePath) => writeFile(filePath, 'asset')),
    );
    const done = store.addWork({
      id: workId,
      avatarId,
      mode: 'text',
      outputPath: videoPath,
      status: 'done',
    });

    await service.deleteWork(done.id);

    expect(existsSync(videoPath)).toBe(false);
    for (const assetPath of associatedAssets) {
      expect(existsSync(assetPath)).toBe(false);
    }
    expect(existsSync(sourcePhoto)).toBe(true);
    expect(existsSync(siblingVideo)).toBe(true);
    expect(existsSync(uploadedAsset)).toBe(true);
    expect(existsSync(otherWorkImage)).toBe(true);
    expect(existsSync(otherWorkAudio)).toBe(true);
    expect(existsSync(similarlyNamedFile)).toBe(true);
    expect(existsSync(nonAssetFile)).toBe(true);
    expect(existsSync(nestedAsset)).toBe(true);
    expect(store.getWork(done.id)).toBeNull();
  });

  test('deletes a long-audio final output and only its own managed segment directory', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = 'long-work';
    const retryId = 'retry-work';
    const workDirectory = join(outputDirectory, 'SMO-H3', workId);
    const segmentDirectory = join(workDirectory, 'segments');
    const retrySegmentDirectory = join(outputDirectory, 'SMO-H3', retryId, 'segments');
    const outputPath = join(workDirectory, 'final.mp4');
    const segmentPaths = [
      join(segmentDirectory, '000.mp4'),
      join(segmentDirectory, '001.mp4'),
    ];
    const retrySegmentPath = join(retrySegmentDirectory, '000.mp4');
    const sourceAudio = join(directory, 'source.wav');
    const avatarPhoto = join(directory, 'photo.png');
    await mkdir(segmentDirectory, { recursive: true });
    await mkdir(retrySegmentDirectory, { recursive: true });
    await Promise.all(
      [outputPath, ...segmentPaths, retrySegmentPath, sourceAudio, avatarPhoto].map(
        async (filePath) => writeFile(filePath, 'media'),
      ),
    );
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'done',
      metadata: { longAudio: createLongAudioMetadata(segmentPaths, outputPath) },
    });
    store.addWork({
      id: retryId,
      avatarId: null,
      mode: 'audio',
      outputPath: join(outputDirectory, 'SMO-H3', retryId, 'final.mp4'),
      status: 'running',
      metadata: { retryOf: workId },
    });

    await service.deleteWork(workId);

    expect(existsSync(outputPath)).toBe(false);
    expect(existsSync(segmentDirectory)).toBe(false);
    expect(existsSync(retrySegmentPath)).toBe(true);
    expect(existsSync(sourceAudio)).toBe(true);
    expect(existsSync(avatarPhoto)).toBe(true);
    expect(store.getWork(workId)).toBeNull();
    expect(store.getWork(retryId)).not.toBeNull();
  });

  test.each([
    { scenario: 'failed', error: 'FFmpeg video assembly failed' },
    { scenario: 'cancelled', error: 'Generation cancelled' },
  ])('deletes managed final and temporary files for a $scenario null-output work', async ({
    scenario,
    error,
  }) => {
    const { outputDirectory, store, service } = await createHarness();
    const workId = `${scenario}-long-audio`;
    const assets = await createManagedLongAudioAssets(outputDirectory, workId);
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'audio',
      outputPath: null,
      status: 'failed',
      error,
    });

    await service.deleteWork(workId);

    expect(existsSync(assets.finalPath)).toBe(false);
    expect(existsSync(assets.temporaryPath)).toBe(false);
    expect(existsSync(assets.segmentPath)).toBe(false);
    expect(existsSync(assets.segmentDirectory)).toBe(false);
    expect(existsSync(assets.workDirectory)).toBe(false);
    expect(store.getWork(workId)).toBeNull();
  });

  test('keeps copied retry assets independent when deleting a failed original work', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const original = await createManagedLongAudioAssets(outputDirectory, 'original-work');
    const retry = await createManagedLongAudioAssets(outputDirectory, 'retry-work');
    const sourceAudio = join(directory, 'source.wav');
    const avatarPhoto = join(directory, 'photo.png');
    await writeFile(sourceAudio, 'source');
    await writeFile(avatarPhoto, 'photo');
    store.addWork({
      id: 'original-work',
      avatarId: null,
      mode: 'audio',
      outputPath: null,
      status: 'failed',
    });
    store.addWork({
      id: 'retry-work',
      avatarId: null,
      mode: 'audio',
      outputPath: retry.finalPath,
      status: 'running',
      metadata: { retryOf: 'original-work' },
    });

    await service.deleteWork('original-work');

    expect(existsSync(original.workDirectory)).toBe(false);
    expect(existsSync(retry.finalPath)).toBe(true);
    expect(existsSync(retry.temporaryPath)).toBe(true);
    expect(existsSync(retry.segmentPath)).toBe(true);
    expect(existsSync(sourceAudio)).toBe(true);
    expect(existsSync(avatarPhoto)).toBe(true);
    expect(store.getWork('original-work')).toBeNull();
    expect(store.getWork('retry-work')).not.toBeNull();
  });

  test('ignores escaping long-audio metadata paths when deleting managed output', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = 'metadata-escape';
    const outputPath = join(outputDirectory, 'SMO-H3', workId, 'final.mp4');
    const outsideAsset = join(directory, 'outside.mp4');
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, 'final');
    await writeFile(outsideAsset, 'must survive');
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'done',
      metadata: {
        longAudio: createLongAudioMetadata([outsideAsset], outsideAsset),
      },
    });

    await service.deleteWork(workId);

    expect(existsSync(outputPath)).toBe(false);
    expect(existsSync(outsideAsset)).toBe(true);
    expect(store.getWork(workId)).toBeNull();
  });

  test('refuses a linked managed segment directory before deleting the final output', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = 'linked-segments';
    const workDirectory = join(outputDirectory, 'SMO-H3', workId);
    const segmentDirectory = join(workDirectory, 'segments');
    const outputPath = join(workDirectory, 'final.mp4');
    const outsideDirectory = join(directory, 'outside-segments');
    const outsideAsset = join(outsideDirectory, '000.mp4');
    await mkdir(workDirectory, { recursive: true });
    await mkdir(outsideDirectory);
    await writeFile(outputPath, 'final');
    await writeFile(outsideAsset, 'must survive');
    await symlink(
      outsideDirectory,
      segmentDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'done',
      metadata: { longAudio: createLongAudioMetadata([outsideAsset], outputPath) },
    });

    await expect(service.deleteWork(workId)).rejects.toThrow(
      /segment|symbolic link|output directory/i,
    );

    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(outsideAsset)).toBe(true);
    expect(store.getWork(workId)).not.toBeNull();
  });

  test('rejects a traversal work ID before touching retry-work assets or either record', async () => {
    const { outputDirectory, store, service } = await createHarness();
    const maliciousId = '../SMO-H3/retry-work';
    const outputPath = join(outputDirectory, 'SMO-H3', 'retry-work', 'final.mp4');
    const segmentDirectory = join(outputDirectory, 'SMO-H3', 'retry-work', 'segments');
    const segmentPath = join(segmentDirectory, '000.mp4');
    await mkdir(segmentDirectory, { recursive: true });
    await writeFile(outputPath, 'final');
    await writeFile(segmentPath, 'segment');
    store.addWork({
      id: maliciousId,
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'done',
      metadata: { longAudio: createLongAudioMetadata([segmentPath], outputPath) },
    });
    store.addWork({
      id: 'retry-work',
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'running',
    });

    await expect(service.deleteWork(maliciousId)).rejects.toThrow(/invalid work id/i);

    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(segmentPath)).toBe(true);
    expect(store.getWork(maliciousId)).not.toBeNull();
    expect(store.getWork('retry-work')).not.toBeNull();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  test.each([
    { label: 'an absolute path', id: 'C:\\outside\\retry-work' },
    { label: 'a forward slash', id: 'bad/name' },
    { label: 'a backslash', id: 'bad\\name' },
    { label: 'current directory', id: '.' },
    { label: 'parent directory', id: '..' },
    { label: 'a reserved device', id: 'CON' },
    { label: 'a reserved device with extension', id: 'nul.mp4' },
    { label: 'a reserved COM device', id: 'COM1' },
    { label: 'a reserved LPT device', id: 'LPT9' },
    { label: 'a reserved console device', id: 'CONIN$' },
    { label: 'a drive separator', id: 'bad:name' },
    { label: 'a wildcard', id: 'bad?name' },
    { label: 'a trailing dot', id: 'trailing.' },
    { label: 'a trailing space', id: 'trailing ' },
    { label: 'a control character', id: 'bad\u0001name' },
  ])('rejects $label as a work ID without touching files or records', async ({ id }) => {
    const { outputDirectory, store, service } = await createHarness();
    const outputPath = join(outputDirectory, 'legacy-output.mp4');
    await writeFile(outputPath, 'must survive');
    store.addWork({
      id,
      avatarId: null,
      mode: 'audio',
      outputPath,
      status: 'done',
    });

    await expect(service.deleteWork(id)).rejects.toThrow(/invalid work id/i);

    expect(existsSync(outputPath)).toBe(true);
    expect(store.getWork(id)).not.toBeNull();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  test('rejects an empty work ID before lookup or file operations', async () => {
    const { outputDirectory, service } = await createHarness();
    const outputPath = join(outputDirectory, 'must-survive.mp4');
    await writeFile(outputPath, 'must survive');

    await expect(service.deleteWork('')).rejects.toThrow(/invalid work id/i);

    expect(existsSync(outputPath)).toBe(true);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  test('keeps normal legacy single-segment work IDs compatible', async () => {
    const { outputDirectory, store, service } = await createHarness();
    for (const workId of [
      'legacy-work_2024.01',
      'Legacy Work 01',
      '.legacy-work',
      '作品-2024.01',
      'COM0',
    ]) {
      const outputPath = join(outputDirectory, `${workId}.mp4`);
      await writeFile(outputPath, 'video');
      store.addWork({
        id: workId,
        avatarId: null,
        mode: 'text',
        outputPath,
        status: 'done',
      });

      await service.deleteWork(workId);

      expect(existsSync(outputPath)).toBe(false);
      expect(store.getWork(workId)).toBeNull();
    }
  });

  test('deletes a failed work record with a null output path when no output matches', async () => {
    const { store, service, avatarId } = await createHarness();
    const failed = store.addWork({
      id: 'failed-work',
      avatarId,
      mode: 'audio',
      outputPath: null,
      status: 'failed',
    });

    await service.deleteWork(failed.id);

    expect(store.getWork(failed.id)).toBeNull();
  });

  test.each([
    {
      mode: 'text' as const,
      subdirectory: 'SMO-H3',
      extension: 'mp4',
      associatedExtension: 'png',
      disallowedExtension: 'mp3',
    },
    {
      mode: 'audio' as const,
      subdirectory: 'SMO-H3',
      extension: 'webm',
      associatedExtension: 'jpg',
      disallowedExtension: 'wav',
    },
    {
      mode: 'image' as const,
      subdirectory: 'SMO-Image',
      extension: 'png',
      associatedExtension: 'webp',
      disallowedExtension: 'mp4',
    },
    {
      mode: 'speech' as const,
      subdirectory: 'SMO-Speech',
      extension: 'wav',
      associatedExtension: 'm4a',
      disallowedExtension: 'png',
    },
  ])(
    'deletes real $mode output for a failed work with a null output path only in $subdirectory',
    async ({ mode, subdirectory, extension, associatedExtension, disallowedExtension }) => {
      const { directory, outputDirectory, store, service, avatarId } = await createHarness();
      const workId = `failed-${mode}`;
      const modeDirectory = join(outputDirectory, subdirectory);
      const otherModeDirectory = join(
        outputDirectory,
        subdirectory === 'SMO-H3' ? 'SMO-Image' : 'SMO-H3',
      );
      const nestedDirectory = join(modeDirectory, `${workId}_nested`);
      const outputPath = join(modeDirectory, `${workId}.${extension}`);
      const associatedAsset = join(
        modeDirectory,
        `${workId}_asset.${associatedExtension}`,
      );
      const disallowedAsset = join(
        modeDirectory,
        `${workId}_asset.${disallowedExtension}`,
      );
      const otherWorkOutput = join(modeDirectory, `other-${mode}.${extension}`);
      const similarlyNamedFile = join(modeDirectory, `${workId}-other.${extension}`);
      const rootCandidate = join(outputDirectory, `${workId}.${extension}`);
      const otherModeCandidate = join(otherModeDirectory, `${workId}.${extension}`);
      const nestedCandidate = join(nestedDirectory, `${workId}.${extension}`);
      const referenceMedia = join(directory, `${workId}.${extension}`);
      await Promise.all([
        mkdir(modeDirectory, { recursive: true }),
        mkdir(otherModeDirectory, { recursive: true }),
        mkdir(nestedDirectory, { recursive: true }),
      ]);
      await Promise.all(
        [
          outputPath,
          associatedAsset,
          disallowedAsset,
          otherWorkOutput,
          similarlyNamedFile,
          rootCandidate,
          otherModeCandidate,
          nestedCandidate,
          referenceMedia,
        ].map(async (filePath) => writeFile(filePath, 'media')),
      );
      store.addWork({
        id: workId,
        avatarId,
        mode,
        outputPath: null,
        status: 'failed',
      });

      await service.deleteWork(workId);

      expect(existsSync(outputPath)).toBe(false);
      expect(existsSync(associatedAsset)).toBe(false);
      expect(existsSync(disallowedAsset)).toBe(true);
      expect(existsSync(otherWorkOutput)).toBe(true);
      expect(existsSync(similarlyNamedFile)).toBe(true);
      expect(existsSync(rootCandidate)).toBe(true);
      expect(existsSync(otherModeCandidate)).toBe(true);
      expect(existsSync(nestedCandidate)).toBe(true);
      expect(existsSync(referenceMedia)).toBe(true);
      expect(store.getWork(workId)).toBeNull();
    },
  );

  test('refuses failed null-output image candidates outside the real output root', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = 'failed-outside-image';
    const outsideDirectory = join(directory, 'outside-image');
    const outsideImage = join(outsideDirectory, `${workId}_00001.png`);
    await mkdir(outsideDirectory);
    await writeFile(outsideImage, 'image');
    await symlink(
      outsideDirectory,
      join(outputDirectory, 'SMO-Image'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'image',
      outputPath: null,
      status: 'failed',
    });

    await expect(service.deleteWork(workId)).rejects.toThrow(/output directory/i);

    expect(existsSync(outsideImage)).toBe(true);
    expect(store.getWork(workId)).not.toBeNull();
  });

  test('refuses a symbolic failed null-output speech candidate without deleting other assets', async () => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = 'failed-linked-speech';
    const speechDirectory = join(outputDirectory, 'SMO-Speech');
    const outputPath = join(speechDirectory, `${workId}.wav`);
    const linkedAsset = join(speechDirectory, `${workId}_linked.mp3`);
    const outsideDirectory = join(directory, 'outside-speech');
    const outsideAsset = join(outsideDirectory, 'source.mp3');
    await mkdir(speechDirectory);
    await mkdir(outsideDirectory);
    await writeFile(outputPath, 'audio');
    await writeFile(outsideAsset, 'source');
    await symlink(
      outsideDirectory,
      linkedAsset,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    store.addWork({
      id: workId,
      avatarId: null,
      mode: 'speech',
      outputPath: null,
      status: 'failed',
    });

    await expect(service.deleteWork(workId)).rejects.toThrow(/symbolic link|regular file/i);

    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(linkedAsset)).toBe(true);
    expect(existsSync(outsideAsset)).toBe(true);
    expect(store.getWork(workId)).not.toBeNull();
  });

  test('deletes the record when the output file no longer exists', async () => {
    const { outputDirectory, store, service, avatarId } = await createHarness();
    const workId = 'missing-output';
    const associatedImage = join(outputDirectory, `${workId}.png`);
    await writeFile(associatedImage, 'image');
    const done = store.addWork({
      id: workId,
      avatarId,
      mode: 'text',
      outputPath: join(outputDirectory, `${workId}.mp4`),
      status: 'done',
    });

    await service.deleteWork(done.id);

    expect(existsSync(associatedImage)).toBe(false);
    expect(store.getWork(done.id)).toBeNull();
  });

  test('deletes the record when the output directory no longer exists', async () => {
    const { outputDirectory, store, service, avatarId } = await createHarness();
    const done = store.addWork({
      id: 'missing-directory',
      avatarId,
      mode: 'text',
      outputPath: join(outputDirectory, 'missing-directory.mp4'),
      status: 'done',
    });
    await rm(outputDirectory, { recursive: true, force: true });

    await service.deleteWork(done.id);

    expect(store.getWork(done.id)).toBeNull();
  });

  test('validates all associated assets before deleting any files', async () => {
    const { outputDirectory, store, service, avatarId } = await createHarness();
    const workId = 'invalid-asset';
    const videoPath = join(outputDirectory, `${workId}.mp4`);
    const associatedImage = join(outputDirectory, `${workId}.png`);
    const invalidAsset = join(outputDirectory, `${workId}_asset.png`);
    await writeFile(videoPath, 'video');
    await writeFile(associatedImage, 'image');
    await mkdir(invalidAsset);
    const done = store.addWork({
      id: workId,
      avatarId,
      mode: 'text',
      outputPath: videoPath,
      status: 'done',
    });

    await expect(service.deleteWork(done.id)).rejects.toThrow(/regular file/i);
    expect(existsSync(videoPath)).toBe(true);
    expect(existsSync(associatedImage)).toBe(true);
    expect(existsSync(invalidAsset)).toBe(true);
    expect(store.getWork(done.id)).not.toBeNull();
  });

  test('refuses an associated symbolic link without deleting the work or other assets', async () => {
    const { directory, outputDirectory, store, service, avatarId } = await createHarness();
    const workId = 'linked-asset';
    const videoPath = join(outputDirectory, `${workId}.mp4`);
    const associatedImage = join(outputDirectory, `${workId}.png`);
    const outsideDirectory = join(directory, 'outside');
    const outsideAsset = join(outsideDirectory, 'source.png');
    const linkedAsset = join(outputDirectory, `${workId}_asset.png`);
    await writeFile(videoPath, 'video');
    await writeFile(associatedImage, 'image');
    await mkdir(outsideDirectory);
    await writeFile(outsideAsset, 'source');
    await symlink(outsideDirectory, linkedAsset, process.platform === 'win32' ? 'junction' : 'dir');
    const done = store.addWork({
      id: workId,
      avatarId,
      mode: 'text',
      outputPath: videoPath,
      status: 'done',
    });

    await expect(service.deleteWork(done.id)).rejects.toThrow(/symbolic link|regular file/i);
    expect(existsSync(videoPath)).toBe(true);
    expect(existsSync(associatedImage)).toBe(true);
    expect(existsSync(linkedAsset)).toBe(true);
    expect(existsSync(outsideAsset)).toBe(true);
    expect(store.getWork(done.id)).not.toBeNull();
  });

  test.each([
    { mode: 'speech' as const, extension: 'wav' },
    { mode: 'image' as const, extension: 'png' },
  ])('refuses a symbolic $mode 作品 output without deleting its target', async ({
    mode,
    extension,
  }) => {
    const { directory, outputDirectory, store, service } = await createHarness();
    const workId = `linked-${mode}`;
    const outsideDirectory = join(directory, `${mode}-outside`);
    const outsideTarget = join(outsideDirectory, `source.${extension}`);
    const outputPath = join(outputDirectory, `${workId}.${extension}`);
    await mkdir(outsideDirectory);
    await writeFile(outsideTarget, 'source');
    await symlink(
      outsideDirectory,
      outputPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    store.addWork({ id: workId, avatarId: null, mode, outputPath, status: 'done' });

    await expect(service.deleteWork(workId)).rejects.toThrow(
      /symbolic link|regular (?:audio|image) file/i,
    );

    expect(existsSync(outputPath)).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);
    expect(store.getWork(workId)).not.toBeNull();
  });

  test.each(['pending', 'running'] as const)(
    'refuses to delete a %s work and keeps the record and video',
    async (status) => {
      const { outputDirectory, store, service, avatarId } = await createHarness();
      const videoPath = join(outputDirectory, `${status}.mp4`);
      await writeFile(videoPath, 'video');
      const work = store.addWork({
        id: `${status}-work`,
        avatarId,
        mode: 'text',
        outputPath: videoPath,
        status,
      });

      await expect(service.deleteWork(work.id)).rejects.toThrow(/completed or failed/i);
      expect(existsSync(videoPath)).toBe(true);
      expect(store.getWork(work.id)).not.toBeNull();
    },
  );

  test('refuses to delete an output outside the output directory', async () => {
    const { directory, store, service, avatarId } = await createHarness();
    const outsideVideo = join(directory, 'outside.mp4');
    await writeFile(outsideVideo, 'video');
    const outsideWork = store.addWork({
      id: 'outside-work',
      avatarId,
      mode: 'text',
      outputPath: outsideVideo,
      status: 'done',
    });

    await expect(service.deleteWork(outsideWork.id)).rejects.toThrow(/output directory/i);
    expect(existsSync(outsideVideo)).toBe(true);
    expect(store.getWork(outsideWork.id)).not.toBeNull();
  });

  test.each([
    { mode: 'speech' as const, extension: 'mp3' },
    { mode: 'image' as const, extension: 'webp' },
  ])('refuses a $mode 作品 output outside the output directory', async ({
    mode,
    extension,
  }) => {
    const { directory, store, service } = await createHarness();
    const workId = `outside-${mode}`;
    const outputPath = join(directory, `${workId}.${extension}`);
    await writeFile(outputPath, 'media');
    store.addWork({ id: workId, avatarId: null, mode, outputPath, status: 'done' });

    await expect(service.deleteWork(workId)).rejects.toThrow(/output directory/i);

    expect(existsSync(outputPath)).toBe(true);
    expect(store.getWork(workId)).not.toBeNull();
  });

  test('refuses to delete an output that escapes through a parent traversal', async () => {
    const { directory, outputDirectory, store, service, avatarId } = await createHarness();
    const outsideVideo = join(directory, 'escaped.mp4');
    await writeFile(outsideVideo, 'video');
    const escaping = store.addWork({
      id: 'escaping-work',
      avatarId,
      mode: 'text',
      outputPath: join(outputDirectory, '..', 'escaped.mp4'),
      status: 'done',
    });

    await expect(service.deleteWork(escaping.id)).rejects.toThrow(/output directory/i);
    expect(existsSync(outsideVideo)).toBe(true);
    expect(store.getWork(escaping.id)).not.toBeNull();
  });

  test('refuses to delete an output path that points to a directory', async () => {
    const { outputDirectory, store, service, avatarId } = await createHarness();
    const folder = join(outputDirectory, 'clip.mp4');
    await mkdir(folder);
    const folderWork = store.addWork({
      id: 'folder-work',
      avatarId,
      mode: 'text',
      outputPath: folder,
      status: 'done',
    });

    await expect(service.deleteWork(folderWork.id)).rejects.toThrow(/regular video file/i);
    expect(existsSync(folder)).toBe(true);
    expect(store.getWork(folderWork.id)).not.toBeNull();
  });

  test('refuses to delete an output that is not an mp4 or webm video', async () => {
    const { outputDirectory, store, service, avatarId } = await createHarness();
    const textFile = join(outputDirectory, 'notes.txt');
    await writeFile(textFile, 'notes');
    const textWork = store.addWork({
      id: 'text-work',
      avatarId,
      mode: 'text',
      outputPath: textFile,
      status: 'done',
    });

    await expect(service.deleteWork(textWork.id)).rejects.toThrow(/mp4 or webm/i);
    expect(existsSync(textFile)).toBe(true);
    expect(store.getWork(textWork.id)).not.toBeNull();
  });

  test.each([
    { mode: 'speech' as const, filename: 'speech.mp4', message: /audio/i },
    { mode: 'image' as const, filename: 'image.mp3', message: /image/i },
  ])('refuses media with the wrong extension for a $mode 作品', async ({
    mode,
    filename,
    message,
  }) => {
    const { outputDirectory, store, service } = await createHarness();
    const outputPath = join(outputDirectory, filename);
    await writeFile(outputPath, 'wrong media type');
    store.addWork({ id: mode, avatarId: null, mode, outputPath, status: 'done' });

    await expect(service.deleteWork(mode)).rejects.toThrow(message);

    expect(existsSync(outputPath)).toBe(true);
    expect(store.getWork(mode)).not.toBeNull();
  });

  test('keeps the record and video when the file removal fails', async () => {
    const failure = new Error('disk refused to delete');
    const { outputDirectory, store, service, avatarId } = await createHarness(async () => {
      throw failure;
    });
    const videoPath = join(outputDirectory, 'done.mp4');
    await writeFile(videoPath, 'video');
    const done = store.addWork({
      id: 'done-work',
      avatarId,
      mode: 'text',
      outputPath: videoPath,
      status: 'done',
    });

    await expect(service.deleteWork(done.id)).rejects.toBe(failure);
    expect(existsSync(videoPath)).toBe(true);
    expect(store.getWork(done.id)).not.toBeNull();
  });

  test('keeps the record and remaining assets when a subsidiary removal fails, then retry finishes cleanup', async () => {
    const failure = new Error('asset still locked');
    let removalCalls = 0;
    let failOnCall: number | null = 2;
    const removeFile: NonNullable<WorkServiceOptions['removeFile']> = async (
      filePath,
      options,
    ) => {
      removalCalls += 1;
      if (failOnCall !== null && removalCalls === failOnCall) {
        throw failure;
      }
      await rm(filePath, options);
    };
    const { outputDirectory, store, service, avatarId } = await createHarness(removeFile);
    const workId = 'partial-cleanup';
    const videoPath = join(outputDirectory, `${workId}.mp4`);
    const imageAsset = join(outputDirectory, `${workId}.png`);
    const audioAsset = join(outputDirectory, `${workId}_voice.mp3`);
    await writeFile(videoPath, 'video');
    await writeFile(imageAsset, 'image');
    await writeFile(audioAsset, 'audio');
    const done = store.addWork({
      id: workId,
      avatarId,
      mode: 'text',
      outputPath: videoPath,
      status: 'done',
    });

    await expect(service.deleteWork(done.id)).rejects.toBe(failure);
    // The main video was already removed; the failed subsidiary and everything
    // after it must stay untouched, and the record must survive.
    expect(existsSync(videoPath)).toBe(false);
    expect(existsSync(imageAsset) || existsSync(audioAsset)).toBe(true);
    expect(store.getWork(done.id)).not.toBeNull();

    failOnCall = null;
    await service.deleteWork(done.id);

    expect(existsSync(imageAsset)).toBe(false);
    expect(existsSync(audioAsset)).toBe(false);
    expect(store.getWork(done.id)).toBeNull();
  });

  test('refuses an output whose parent directory is a junction escaping the output directory', async () => {
    const { directory, outputDirectory, store, service, avatarId } = await createHarness();
    const outsideDirectory = join(directory, 'outside-target');
    await mkdir(outsideDirectory);
    const outsideVideo = join(outsideDirectory, 'junction-work.mp4');
    await writeFile(outsideVideo, 'video');
    const junctionDirectory = join(outputDirectory, 'via-junction');
    await symlink(
      outsideDirectory,
      junctionDirectory,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const work = store.addWork({
      id: 'junction-work',
      avatarId,
      mode: 'text',
      outputPath: join(junctionDirectory, 'junction-work.mp4'),
      status: 'done',
    });

    await expect(service.deleteWork(work.id)).rejects.toThrow(/output directory/i);
    expect(existsSync(outsideVideo)).toBe(true);
    expect(store.getWork(work.id)).not.toBeNull();
  });

  test.skipIf(process.platform !== 'win32')(
    'passes every validated asset to a single PowerShell handle-delete process via the environment',
    async () => {
      const { outputDirectory, store, service, avatarId } = await createHarness();
      const workId = 'handle-wire';
      const videoPath = join(outputDirectory, `${workId}.mp4`);
      const assetPath = join(outputDirectory, `${workId}_cover.png`);
      await writeFile(videoPath, 'video');
      await writeFile(assetPath, 'image');
      const done = store.addWork({
        id: workId,
        avatarId,
        mode: 'text',
        outputPath: videoPath,
        status: 'done',
      });
      const invocations: Array<{ file: string; args: string[]; options: ExecFileOptions }> = [];
      mockExecFile((file, args, options) => {
        invocations.push({ file, args, options });
      });

      await service.deleteWork(done.id);

      expect(invocations).toHaveLength(1);
      const [{ file, args, options }] = invocations;
      expect(file).toBe('powershell.exe');
      expect(args).toContain('-NoProfile');
      const script = args[args.indexOf('-Command') + 1];
      expect(script).toMatch(/SetFileInformationByHandle/);
      expect(script).toMatch(/GetFinalPathNameByHandle/);
      // Paths must travel through the environment, never inside the command.
      expect(script).not.toContain(videoPath);
      expect(script).not.toContain(options.env?.SMO_WORK_DELETE_ROOT ?? '');
      expect(parseDeletePaths(options).sort()).toEqual([videoPath, assetPath].sort());
      expect(typeof options.env?.SMO_WORK_DELETE_ROOT).toBe('string');
      expect(options.env?.SMO_WORK_DELETE_TREE_FILES).toBe('[]');
      expect(options.env?.SMO_WORK_DELETE_TREE_DIRECTORIES).toBe('[]');
      expect(options.env?.SMO_WORK_DELETE_ROOT_DIRECTORY).toBe('0');
      expect(store.getWork(done.id)).toBeNull();
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'refuses to delete when the parent directory is swapped for an outside junction after validation',
    async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
      const realExecFile = actual.execFile as unknown as (
        file: string,
        args: string[],
        options: ExecFileOptions,
        callback: ExecFileCallback,
      ) => unknown;
      const { directory, outputDirectory, store, service, avatarId } = await createHarness();
      const workId = 'swap-work';
      const subDirectory = join(outputDirectory, 'sub');
      await mkdir(subDirectory);
      const videoPath = join(subDirectory, `${workId}.mp4`);
      await writeFile(videoPath, 'video');
      const outsideDirectory = join(directory, 'outside-swap');
      await mkdir(outsideDirectory);
      const outsideVideo = join(outsideDirectory, `${workId}.mp4`);
      await writeFile(outsideVideo, 'must survive');
      const done = store.addWork({
        id: workId,
        avatarId,
        mode: 'text',
        outputPath: videoPath,
        status: 'done',
      });
      execFileMock.mockImplementation(
        ((file: string, args: string[], options: ExecFileOptions, callback: ExecFileCallback) => {
          void (async () => {
            // Validation has already passed at this point; swap the parent for
            // a junction moments before the real process opens the file.
            await rename(subDirectory, `${subDirectory}-real`);
            await symlink(outsideDirectory, subDirectory, 'junction');
            realExecFile(file, args, options, callback);
          })().catch((error: unknown) => callback(error as Error, '', ''));
          return undefined;
        }) as unknown as typeof execFile,
      );

      await expect(service.deleteWork(done.id)).rejects.toThrow(/escapes|outside|root/i);
      expect(existsSync(outsideVideo)).toBe(true);
      expect(store.getWork(done.id)).not.toBeNull();
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'refuses long-audio tree deletion after the managed parent is swapped for an outside junction',
    async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
      const realExecFile = actual.execFile as unknown as (
        file: string,
        args: string[],
        options: ExecFileOptions,
        callback: ExecFileCallback,
      ) => unknown;
      const { directory, outputDirectory, store, service } = await createHarness();
      const workId = 'tree-swap-work';
      const h3Directory = join(outputDirectory, 'SMO-H3');
      const assets = await createManagedLongAudioAssets(outputDirectory, workId);
      const outsideDirectory = join(directory, 'outside-tree-swap');
      const outsideWorkDirectory = join(outsideDirectory, workId);
      const outsideSegmentDirectory = join(outsideWorkDirectory, 'segments');
      const outsideFinal = join(outsideWorkDirectory, 'final.mp4');
      const outsideSegment = join(outsideSegmentDirectory, '000.mp4');
      await mkdir(outsideSegmentDirectory, { recursive: true });
      await writeFile(outsideFinal, 'must survive');
      await writeFile(outsideSegment, 'must survive');
      store.addWork({
        id: workId,
        avatarId: null,
        mode: 'audio',
        outputPath: assets.finalPath,
        status: 'done',
        metadata: {
          longAudio: createLongAudioMetadata([assets.segmentPath], assets.finalPath),
        },
      });
      let invocation = 0;
      execFileMock.mockImplementation(
        ((file: string, args: string[], options: ExecFileOptions, callback: ExecFileCallback) => {
          invocation += 1;
          if (invocation > 1) {
            realExecFile(file, args, options, callback);
            return undefined;
          }
          void (async () => {
            await Promise.all(
              parseDeletePaths(options).map((filePath) => rm(filePath, { force: true })),
            );
            await rename(h3Directory, `${h3Directory}-original`);
            await symlink(outsideDirectory, h3Directory, 'junction');
            callback(null, '', '');
          })().catch((error: unknown) => callback(error as Error, '', ''));
          return undefined;
        }) as unknown as typeof execFile,
      );

      await expect(service.deleteWork(workId)).rejects.toThrow(
        /escapes|outside|root|junction|managed/i,
      );

      expect(existsSync(outsideFinal)).toBe(true);
      expect(existsSync(outsideSegment)).toBe(true);
      expect(store.getWork(workId)).not.toBeNull();
      expect(invocation).toBeGreaterThan(1);
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'keeps the work record and files when handle deletion fails',
    async () => {
      const { outputDirectory, store, service, avatarId } = await createHarness();
      const videoPath = join(outputDirectory, 'handle-failure.mp4');
      await writeFile(videoPath, 'video');
      const done = store.addWork({
        id: 'handle-failure',
        avatarId,
        mode: 'text',
        outputPath: videoPath,
        status: 'done',
      });
      mockExecFile(() => {
        throw new Error('SetFileInformationByHandle denied');
      });

      await expect(service.deleteWork(done.id)).rejects.toThrow(/denied/i);
      expect(existsSync(videoPath)).toBe(true);
      expect(store.getWork(done.id)).not.toBeNull();
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'deletes files through open handles, including paths with spaces and CJK characters',
    async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
      execFileMock.mockImplementation(actual.execFile);
      const { outputDirectory, store, service, avatarId } = await createHarness();
      const workId = 'handle-sample';
      const nested = join(outputDirectory, '子 目录 素材');
      await mkdir(nested);
      const videoPath = join(nested, `${workId}.mp4`);
      const assetPath = join(nested, `${workId}_封面 图.png`);
      await writeFile(videoPath, 'video');
      await writeFile(assetPath, 'image');
      const done = store.addWork({
        id: workId,
        avatarId,
        mode: 'text',
        outputPath: videoPath,
        status: 'done',
      });

      await service.deleteWork(done.id);

      expect(existsSync(videoPath)).toBe(false);
      expect(existsSync(assetPath)).toBe(false);
      expect(store.getWork(done.id)).toBeNull();
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'deletes a managed long-audio tree and nested empty directories through handles',
    async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
      execFileMock.mockImplementation(actual.execFile);
      const { outputDirectory, store, service } = await createHarness();
      const workId = 'handle-tree-sample';
      const assets = await createManagedLongAudioAssets(outputDirectory, workId);
      const emptyDirectory = join(assets.segmentDirectory, 'empty-child');
      await mkdir(emptyDirectory);
      store.addWork({
        id: workId,
        avatarId: null,
        mode: 'audio',
        outputPath: null,
        status: 'failed',
      });

      await service.deleteWork(workId);

      expect(existsSync(assets.workDirectory)).toBe(false);
      expect(store.getWork(workId)).toBeNull();
    },
  );

  test('rejects deleting an unknown work', async () => {
    const { service } = await createHarness();

    await expect(service.deleteWork('missing')).rejects.toThrow(/not found/i);
  });
});
