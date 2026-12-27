// @vitest-environment node

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Store } from '../../src/main/store';
import type {
  MediaAsset,
  MediaAssetKind,
  NewWork,
  VideoMode,
  WorkStatus,
} from '../../src/shared/types';

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const temporaryDirectories: string[] = [];

function withStore<T>(run: (store: Store) => T, databasePath = ':memory:'): T {
  const store = new Store(databasePath);

  try {
    return run(store);
  } finally {
    store.close();
  }
}

function makeTemporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'smo-h3-store-'));
  temporaryDirectories.push(directory);

  return join(directory, 'library.db');
}

function createLegacyDatabase(databasePath: string): string {
  const database = new DatabaseSync(databasePath);
  const createdAt = '2026-10-25T08:00:00.000Z';
  let worksSchema = '';

  try {
    database.exec(`
      CREATE TABLE avatars (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        photoPath TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE TABLE works (
        id TEXT PRIMARY KEY NOT NULL,
        avatarId TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('text', 'audio')),
        outputPath TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
        createdAt TEXT NOT NULL,
        title TEXT,
        completedAt TEXT,
        promptId TEXT,
        metadata TEXT,
        error TEXT,
        FOREIGN KEY (avatarId) REFERENCES avatars(id) ON DELETE RESTRICT
      );
    `);
    database
      .prepare('INSERT INTO avatars (id, name, photoPath, createdAt) VALUES (?, ?, ?, ?)')
      .run('avatar-legacy', 'Legacy avatar', 'avatars/legacy.jpg', createdAt);
    database
      .prepare(
        `INSERT INTO works
         (id, avatarId, mode, outputPath, status, createdAt, title, completedAt, promptId, metadata, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-text',
        'avatar-legacy',
        'text',
        'works/legacy.mp4',
        'done',
        createdAt,
        '旧作品标题',
        '2026-10-25T08:05:00.000Z',
        'prompt-legacy',
        JSON.stringify({ workflowVersion: 'legacy-text.json', note: '保留' }),
        'Legacy error',
      );
    worksSchema = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'")
      .get()?.sql as string;
  } finally {
    database.close();
  }

  return worksSchema;
}

function makeWork(avatarId: string, id = 'work-1'): NewWork {
  return {
    id,
    avatarId,
    mode: 'text',
    outputPath: `works/${id}.mp4`,
    status: 'done',
  };
}

function makeMediaAsset(
  id = 'asset-image',
  kind: MediaAssetKind = 'image',
): Omit<MediaAsset, 'createdAt' | 'updatedAt'> {
  const extension = kind === 'image' ? '.png' : '.mp3';
  return {
    id,
    kind,
    name: id,
    originalName: `${id}${extension}`,
    path: join(tmpdir(), 'smo-managed-assets', kind, `${id}${extension}`),
    extension,
    sizeBytes: 128,
    sha256: createHash('sha256').update(id).digest('hex'),
  };
}

function expectIsoTimestamp(value: string): void {
  expect(new Date(value).toISOString()).toBe(value);
}

afterEach(() => {
  vi.useRealTimers();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('avatar library', () => {
  test('creates and lists an avatar with a UUID and ISO creation time', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });

      expect(avatar).toMatchObject({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      expect(avatar.id).toMatch(UUID_V4_PATTERN);
      expectIsoTimestamp(avatar.createdAt);
      expect(store.listAvatars()).toEqual([avatar]);
    });
  });

  test('lists avatars by creation time in descending order', () => {
    vi.useFakeTimers();

    withStore((store) => {
      vi.setSystemTime('2026-10-25T08:00:00.000Z');
      const older = store.createAvatar({ name: 'Older', photoPath: 'avatars/older.jpg' });
      vi.setSystemTime('2026-10-25T09:00:00.000Z');
      const newer = store.createAvatar({ name: 'Newer', photoPath: 'avatars/newer.jpg' });

      expect(store.listAvatars()).toEqual([newer, older]);
    });
  });

  test('generates a unique UUID for each avatar', () => {
    withStore((store) => {
      const first = store.createAvatar({ name: 'First', photoPath: 'avatars/first.jpg' });
      const second = store.createAvatar({ name: 'Second', photoPath: 'avatars/second.jpg' });

      expect(first.id).toMatch(UUID_V4_PATTERN);
      expect(second.id).toMatch(UUID_V4_PATTERN);
      expect(second.id).not.toBe(first.id);
    });
  });

  test.each([
    {
      scenario: 'an empty name',
      input: { name: '', photoPath: 'avatars/lin.jpg' },
    },
    {
      scenario: 'a whitespace-only name',
      input: { name: '   ', photoPath: 'avatars/lin.jpg' },
    },
    {
      scenario: 'an empty photo path',
      input: { name: 'Lin', photoPath: '' },
    },
    {
      scenario: 'a whitespace-only photo path',
      input: { name: 'Lin', photoPath: ' \t ' },
    },
  ])('rejects $scenario', ({ input }) => {
    withStore((store) => {
      expect(() => store.createAvatar(input)).toThrow(/must not be empty/i);
      expect(store.listAvatars()).toEqual([]);
    });
  });

  test('renames an avatar without changing its identity or photo', () => {
    withStore((store) => {
      const avatar = store.createAvatar({
        name: 'Before',
        photoPath: 'avatars/presenter.png',
      });

      const updated = store.updateAvatar(avatar.id, { name: '  After  ' });

      expect(updated).toEqual({ ...avatar, name: 'After' });
      expect(store.listAvatars()).toEqual([updated]);
    }, makeTemporaryDatabasePath());
  });

  test.each(['', '   '])('rejects an empty avatar rename %j', (name) => {
    withStore((store) => {
      const avatar = store.createAvatar({
        name: 'Before',
        photoPath: 'avatars/presenter.png',
      });

      expect(() => store.updateAvatar(avatar.id, { name })).toThrow(
        /avatar name must not be empty/i,
      );
      expect(store.listAvatars()).toEqual([avatar]);
    });
  });

  test('deletes an avatar without works', () => {
    withStore((store) => {
      const avatar = store.createAvatar({
        name: 'Disposable',
        photoPath: 'avatars/disposable.png',
      });

      expect(store.deleteAvatar(avatar.id)).toEqual(avatar);
      expect(store.listAvatars()).toEqual([]);
    }, makeTemporaryDatabasePath());
  });

  test('keeps an avatar and its active work when deletion is requested', () => {
    withStore((store) => {
      const avatar = store.createAvatar({
        name: 'Referenced',
        photoPath: 'avatars/referenced.png',
      });
      const work = store.addWork({
        ...makeWork(avatar.id),
        outputPath: null,
        status: 'running',
      });

      expect(() => store.deleteAvatar(avatar.id)).toThrow(
        /cannot be deleted while works are active/i,
      );
      expect(store.listAvatars()).toEqual([avatar]);
      expect(store.listWorks()).toEqual([work]);
    }, makeTemporaryDatabasePath());
  });
});

describe('media asset library', () => {
  test('creates, finds, and filters image and audio records', () => {
    withStore((store) => {
      const image = store.createMediaAsset(makeMediaAsset('image-one'));
      const audio = store.createMediaAsset(makeMediaAsset('audio-one', 'audio'));

      expect(image).toMatchObject(makeMediaAsset('image-one'));
      expect(audio).toMatchObject(makeMediaAsset('audio-one', 'audio'));
      expectIsoTimestamp(image.createdAt);
      expect(image.updatedAt).toBe(image.createdAt);
      expect(store.findMediaAsset(image.id)).toEqual(image);
      expect(store.findMediaAsset('missing')).toBeNull();
      expect(store.listMediaAssets('image')).toEqual([image]);
      expect(store.listMediaAssets('audio')).toEqual([audio]);
      expect(store.listMediaAssets()).toHaveLength(2);
    });
  });

  test('enforces same-kind hashes while allowing the same hash in another kind', () => {
    withStore((store) => {
      const image = store.createMediaAsset(makeMediaAsset('image-one'));

      expect(() =>
        store.createMediaAsset({
          ...makeMediaAsset('image-two'),
          sha256: image.sha256,
        }),
      ).toThrow(/UNIQUE constraint failed: media_assets/i);

      const audio = store.createMediaAsset({
        ...makeMediaAsset('audio-one', 'audio'),
        sha256: image.sha256,
      });
      expect(audio.sha256).toBe(image.sha256);
      expect(store.listMediaAssets()).toHaveLength(2);
    });
  });

  test('renames a media asset without changing its path or original metadata', () => {
    vi.useFakeTimers();

    withStore((store) => {
      vi.setSystemTime('2026-12-02T08:00:00.000Z');
      const asset = store.createMediaAsset(makeMediaAsset());
      vi.setSystemTime('2026-12-02T09:00:00.000Z');

      const renamed = store.renameMediaAsset(asset.id, '  New display name  ');

      expect(renamed).toEqual({
        ...asset,
        name: 'New display name',
        updatedAt: '2026-12-02T09:00:00.000Z',
      });
      expect(store.findMediaAsset(asset.id)).toEqual(renamed);
    });
  });

  test('deletes an unreferenced media asset and rejects an unknown id', () => {
    withStore((store) => {
      const asset = store.createMediaAsset(makeMediaAsset());

      expect(store.deleteMediaAsset(asset.id)).toEqual(asset);
      expect(store.findMediaAsset(asset.id)).toBeNull();
      expect(() => store.deleteMediaAsset(asset.id)).toThrow(/not found/i);
    });
  });

  test('marks, cancels, and completes a protected media asset deletion', () => {
    withStore((store) => {
      const asset = store.createMediaAsset(makeMediaAsset());

      expect(store.beginMediaAssetDeletion(asset.id)).toEqual(asset);
      expect(store.cancelMediaAssetDeletion(asset.id)).toEqual(asset);
      expect(store.findMediaAsset(asset.id)).toEqual(asset);
      expect(store.beginMediaAssetDeletion(asset.id)).toEqual(asset);
      expect(store.completeMediaAssetDeletion(asset.id)).toEqual(asset);
      expect(store.findMediaAsset(asset.id)).toBeNull();
    });
  });

  test('makes deletion completion and cancellation idempotent', () => {
    withStore((store) => {
      const completed = store.createMediaAsset(makeMediaAsset('completed-asset'));
      store.beginMediaAssetDeletion(completed.id);
      expect(store.completeMediaAssetDeletion(completed.id)).toEqual(completed);
      expect(store.completeMediaAssetDeletion(completed.id)).toBeNull();
      expect(store.cancelMediaAssetDeletion(completed.id)).toBeNull();

      const cancelled = store.createMediaAsset(makeMediaAsset('cancelled-asset'));
      store.beginMediaAssetDeletion(cancelled.id);
      expect(store.cancelMediaAssetDeletion(cancelled.id)).toEqual(cancelled);
      expect(store.cancelMediaAssetDeletion(cancelled.id)).toEqual(cancelled);
      expect(store.findMediaAsset(cancelled.id)).toEqual(cancelled);
    });
  });

  test('retains media assets after closing and reopening the database', () => {
    const databasePath = makeTemporaryDatabasePath();
    const asset = withStore(
      (store) => store.createMediaAsset(makeMediaAsset('persistent-image')),
      databasePath,
    );

    withStore((store) => {
      expect(store.listMediaAssets()).toEqual([asset]);
      expect(store.findMediaAsset(asset.id)).toEqual(asset);
    }, databasePath);
  });
});

describe('work library', () => {
  test('gets one work by id and returns null for an unknown id', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));

      expect(store.getWork(work.id)).toEqual(work);
      expect(store.getWork('missing')).toBeNull();
    });
  });

  test.each(['text', 'audio'] as const)('adds and lists a %s work', (mode) => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const input = { ...makeWork(avatar.id), mode };
      const work = store.addWork(input);

      expect(work).toMatchObject(input);
      expectIsoTimestamp(work.createdAt);
      expect(store.listWorks()).toEqual([work]);
    });
  });

  test('lists works by creation time in descending order', () => {
    vi.useFakeTimers();

    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      vi.setSystemTime('2026-10-25T08:00:00.000Z');
      const older = store.addWork(makeWork(avatar.id, 'older'));
      vi.setSystemTime('2026-10-25T09:00:00.000Z');
      const newer = store.addWork(makeWork(avatar.id, 'newer'));

      expect(store.listWorks()).toEqual([newer, older]);
    });
  });

  test('rejects an invalid video mode at runtime', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const input = { ...makeWork(avatar.id), mode: 'video' as VideoMode };

      expect(() => store.addWork(input)).toThrow('Invalid video mode');
      expect(store.listWorks()).toEqual([]);
    });
  });

  test('enforces the avatar foreign key without creating an orphan work', () => {
    withStore((store) => {
      expect(() => store.addWork(makeWork('missing-avatar'))).toThrow(
        /FOREIGN KEY constraint failed/i,
      );
      expect(store.listWorks()).toEqual([]);
    });
  });

  test.each([
    { scenario: 'empty', id: '' },
    { scenario: 'whitespace-only', id: ' \t ' },
  ])('rejects an $scenario work id', ({ id }) => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });

      expect(() => store.addWork(makeWork(avatar.id, id))).toThrow('Work id must not be empty');
      expect(store.listWorks()).toEqual([]);
    });
  });

  test('rejects an invalid status through the SQL constraint', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const input = { ...makeWork(avatar.id), status: 'archived' as WorkStatus };

      expect(() => store.addWork(input)).toThrow(/CHECK constraint failed/i);
      expect(store.listWorks()).toEqual([]);
    });
  });

  test('rejects a duplicate work primary key without replacing the original', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const original = store.addWork(makeWork(avatar.id, 'duplicate'));

      expect(() => store.addWork(makeWork(avatar.id, 'duplicate'))).toThrow(
        /UNIQUE constraint failed: works\.id/i,
      );
      expect(store.listWorks()).toEqual([original]);
    });
  });

  test('stores a pending work with a null output path', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const input: NewWork = {
        ...makeWork(avatar.id, 'pending'),
        outputPath: null,
        status: 'pending',
      };
      const work = store.addWork(input);

      expect(work).toMatchObject(input);
      expect(store.listWorks()).toEqual([work]);
    });
  });

  test('defaults the title and completion time to null', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));

      expect(work.title).toBeNull();
      expect(work.completedAt).toBeNull();
      expect(store.listWorks()).toEqual([work]);
    });
  });

  test('stores an explicit title and completion time', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const completedAt = '2026-10-26T09:30:00.000Z';
      const work = store.addWork({
        ...makeWork(avatar.id),
        title: '开场白视频',
        completedAt,
      });

      expect(work).toMatchObject({ title: '开场白视频', completedAt });
      expect(store.getWork(work.id)).toEqual(work);
      expect(store.listWorks()).toEqual([work]);
    });
  });
});

describe('work updates', () => {
  test('updates and returns every whitelisted work field', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork({
        ...makeWork(avatar.id),
        outputPath: null,
        status: 'pending',
      });
      const metadata = {
        request: {
          mode: 'text' as const,
          avatarId: avatar.id,
          prompt: 'A quiet studio shot.',
          duration: 8,
          seed: 42,
          steps: 8,
        },
        workflowVersion: 'text-ref2va.json',
      };

      const updated = store.updateWork(work.id, {
        status: 'running',
        outputPath: 'works/preview.mp4',
        promptId: 'prompt-1',
        error: 'Temporary diagnostic',
        metadata,
      });

      expect(updated).toMatchObject({
        id: work.id,
        status: 'running',
        outputPath: 'works/preview.mp4',
        promptId: 'prompt-1',
        error: 'Temporary diagnostic',
        metadata,
      });
      expect(store.listWorks()).toEqual([updated]);
    });
  });

  test('clears nullable work fields without changing immutable fields', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork({
        ...makeWork(avatar.id),
        title: '旧标题',
        completedAt: '2026-10-26T09:30:00.000Z',
        promptId: 'prompt-1',
        error: 'Previous error',
        metadata: { workflowVersion: 'text-ref2va.json' },
      });

      const updated = store.updateWork(work.id, {
        title: null,
        completedAt: null,
        outputPath: null,
        promptId: null,
        error: null,
        metadata: null,
      });

      expect(updated).toEqual({
        ...work,
        title: null,
        completedAt: null,
        outputPath: null,
        promptId: null,
        error: null,
        metadata: null,
      });
    });
  });

  test('updates the title and completion time through the whitelist', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork({
        ...makeWork(avatar.id),
        outputPath: null,
        status: 'pending',
      });
      const completedAt = '2026-10-26T10:00:00.000Z';

      const updated = store.updateWork(work.id, {
        status: 'done',
        outputPath: 'works/final.mp4',
        title: '新标题',
        completedAt,
      });

      expect(updated).toMatchObject({
        id: work.id,
        status: 'done',
        outputPath: 'works/final.mp4',
        title: '新标题',
        completedAt,
      });
      expect(store.listWorks()).toEqual([updated]);
    });
  });

  test.each([
    { id: 'replacement' },
    { avatarId: 'replacement' },
    { mode: 'audio' },
    { createdAt: '2026-10-26T00:00:00.000Z' },
    { unexpected: true },
  ])('rejects a non-whitelisted work update: %j', (update) => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));

      expect(() => store.updateWork(work.id, update as never)).toThrow(
        /unknown work update field/i,
      );
      expect(store.listWorks()).toEqual([work]);
    });
  });

  test('rejects an update for a work that does not exist', () => {
    withStore((store) => {
      expect(() => store.updateWork('missing', { status: 'failed' })).toThrow(
        /work not found/i,
      );
    });
  });
});

describe('work rename', () => {
  test('renames a work, trimming the title and keeping every other field', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));

      const renamed = store.renameWork(work.id, '  产品发布会  ');

      expect(renamed).toEqual({ ...work, title: '产品发布会' });
      expect(store.getWork(work.id)).toEqual(renamed);
      expect(store.listWorks()).toEqual([renamed]);
    });
  });

  test.each(['', '   '])('rejects an empty work rename %j', (title) => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));

      expect(() => store.renameWork(work.id, title)).toThrow(
        /work title must not be empty/i,
      );
      expect(store.getWork(work.id)).toEqual(work);
    });
  });

  test('accepts a 120-character work title', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const work = store.addWork(makeWork(avatar.id));
      const title = '题'.repeat(120);

      expect(store.renameWork(work.id, title).title).toBe(title);
      expect(store.getWork(work.id)?.title).toBe(title);
    });
  });

  test.each(['题'.repeat(121), `  ${'题'.repeat(121)}  `])(
    'rejects a work title longer than 120 characters after trimming',
    (title) => {
      withStore((store) => {
        const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
        const work = store.addWork(makeWork(avatar.id));

        expect(() => store.renameWork(work.id, title)).toThrow(
          /must not exceed 120 characters/i,
        );
        expect(store.getWork(work.id)).toEqual(work);
      });
    },
  );

  test('rejects renaming an unknown work', () => {
    withStore((store) => {
      expect(() => store.renameWork('missing', '标题')).toThrow(/work not found/i);
    });
  });
});

describe('schema initialization', () => {
  test('adds deletePending to an existing media_assets table', () => {
    const databasePath = makeTemporaryDatabasePath();
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`
        CREATE TABLE media_assets (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('image', 'audio')),
          name TEXT NOT NULL,
          originalName TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          extension TEXT NOT NULL,
          sizeBytes INTEGER NOT NULL CHECK (sizeBytes >= 0),
          sha256 TEXT NOT NULL,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          UNIQUE (kind, sha256)
        );
      `);
      database
        .prepare(
          `INSERT INTO media_assets
           (id, kind, name, originalName, path, extension, sizeBytes, sha256, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'legacy-asset',
          'image',
          'Legacy',
          'legacy.png',
          join(tmpdir(), 'legacy-asset.png'),
          '.png',
          10,
          'c'.repeat(64),
          '2026-12-02T08:00:00.000Z',
          '2026-12-02T08:00:00.000Z',
        );
    } finally {
      database.close();
    }

    withStore((store) => {
      expect(store.findMediaAsset('legacy-asset')).toMatchObject({
        id: 'legacy-asset',
        name: 'Legacy',
      });
    }, databasePath);

    const migrated = new DatabaseSync(databasePath);
    try {
      expect(
        migrated
          .prepare('PRAGMA table_info(media_assets)')
          .all()
          .find((column) => column.name === 'deletePending'),
      ).toMatchObject({ notnull: 1, dflt_value: '0' });
      expect(
        migrated
          .prepare('SELECT deletePending FROM media_assets WHERE id = ?')
          .get('legacy-asset'),
      ).toEqual({ deletePending: 0 });
    } finally {
      migrated.close();
    }
  });

  test('adds media_assets to a legacy database without losing avatars or works', () => {
    const databasePath = makeTemporaryDatabasePath();
    createLegacyDatabase(databasePath);

    withStore((store) => {
      expect(store.listMediaAssets()).toEqual([]);
      expect(store.listAvatars().map((avatar) => avatar.id)).toEqual([
        'avatar-legacy',
      ]);
      expect(store.getWork('legacy-text')?.id).toBe('legacy-text');
    }, databasePath);

    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_assets'",
          )
          .all(),
      ).toEqual([{ name: 'media_assets' }]);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  test('migrates legacy 作品 fields and supports speech and image works', () => {
    const databasePath = makeTemporaryDatabasePath();
    createLegacyDatabase(databasePath);

    withStore((store) => {
      expect(store.getWork('legacy-text')).toEqual({
        id: 'legacy-text',
        avatarId: 'avatar-legacy',
        mode: 'text',
        outputPath: 'works/legacy.mp4',
        status: 'done',
        createdAt: '2026-10-25T08:00:00.000Z',
        title: '旧作品标题',
        completedAt: '2026-10-25T08:05:00.000Z',
        promptId: 'prompt-legacy',
        metadata: { workflowVersion: 'legacy-text.json', note: '保留' },
        error: 'Legacy error',
      });
      const speech = store.addWork({
        id: 'speech',
        avatarId: null,
        mode: 'speech',
        outputPath: null,
        status: 'running',
      });
      const image = store.addWork({
        id: 'image',
        avatarId: null,
        mode: 'image',
        outputPath: null,
        status: 'done',
      });

      expect(store.getWork('speech')).toEqual(speech);
      expect(store.getWork('image')).toEqual(image);
      expect(speech.avatarId).toBeNull();
      expect(image.avatarId).toBeNull();
    }, databasePath);

    const migrated = new DatabaseSync(databasePath);
    try {
      migrated.exec('PRAGMA foreign_keys = ON');
      expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(() =>
        migrated.prepare('DELETE FROM avatars WHERE id = ?').run('avatar-legacy'),
      ).toThrow(/FOREIGN KEY constraint failed/i);
      expect(
        migrated.prepare("SELECT COUNT(*) AS count FROM works WHERE id = 'legacy-text'").get(),
      ).toEqual({ count: 1 });
    } finally {
      migrated.close();
    }
  });

  test('rolls back a failed 作品 migration without replacing the old table', () => {
    const databasePath = makeTemporaryDatabasePath();
    const originalSchema = createLegacyDatabase(databasePath);
    const conflict = new DatabaseSync(databasePath);
    try {
      conflict.exec(`
        CREATE TABLE works_media (id TEXT PRIMARY KEY);
        INSERT INTO works_media (id) VALUES ('existing-table');
      `);
    } finally {
      conflict.close();
    }

    let unexpectedlyOpened: Store | undefined;
    try {
      expect(() => {
        unexpectedlyOpened = new Store(databasePath);
      }).toThrow();
    } finally {
      unexpectedlyOpened?.close();
    }

    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'").get(),
      ).toEqual({ sql: originalSchema });
      expect(
        database.prepare('SELECT * FROM works WHERE id = ?').get('legacy-text'),
      ).toMatchObject({
        avatarId: 'avatar-legacy',
        mode: 'text',
        title: '旧作品标题',
        completedAt: '2026-10-25T08:05:00.000Z',
        promptId: 'prompt-legacy',
        error: 'Legacy error',
      });
      expect(database.prepare('SELECT id FROM works_media').all()).toEqual([
        { id: 'existing-table' },
      ]);
    } finally {
      database.close();
    }
  });

  test('rejects legacy 作品 with foreign key violations before schema migration', () => {
    const databasePath = makeTemporaryDatabasePath();
    const originalSchema = createLegacyDatabase(databasePath);
    const orphan = new DatabaseSync(databasePath);
    try {
      orphan.exec('PRAGMA foreign_keys = OFF');
      orphan
        .prepare('UPDATE works SET avatarId = ? WHERE id = ?')
        .run('missing-avatar', 'legacy-text');
      // The conflicting destination proves that the FK check precedes any DDL.
      orphan.exec('CREATE TABLE works_media (id TEXT PRIMARY KEY)');
    } finally {
      orphan.close();
    }

    expect(() => new Store(databasePath)).toThrow(/foreign key check/i);

    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'").get(),
      ).toEqual({ sql: originalSchema });
      expect(database.prepare('SELECT avatarId FROM works WHERE id = ?').get('legacy-text')).toEqual({
        avatarId: 'missing-avatar',
      });
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM works_media').get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  test('creates the four-mode 作品 schema directly without a migration table', () => {
    const databasePath = makeTemporaryDatabasePath();

    withStore((store) => {
      store.addWork({
        id: 'new-speech',
        avatarId: null,
        mode: 'speech',
        outputPath: null,
        status: 'running',
      });
      store.addWork({
        id: 'new-image',
        avatarId: null,
        mode: 'image',
        outputPath: null,
        status: 'done',
      });
      expect(store.listWorks().map((work) => work.id).sort()).toEqual([
        'new-image',
        'new-speech',
      ]);
    }, databasePath);

    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database.prepare("SELECT name FROM sqlite_master WHERE name = 'works_media'").all(),
      ).toEqual([]);
      expect(
        database
          .prepare('PRAGMA table_info(works)')
          .all()
          .find((column) => column.name === 'avatarId'),
      ).toMatchObject({ notnull: 0 });
      expect(
        database.prepare("SELECT sql FROM sqlite_master WHERE name = 'works'").get()?.sql,
      ).toMatch(/'speech'.*'image'/);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      database.close();
    }

    withStore((store) => {
      expect(store.listWorks()).toHaveLength(2);
    }, databasePath);
  });

  test('migrates the original works table without losing existing rows', () => {
    const databasePath = makeTemporaryDatabasePath();
    const database = new DatabaseSync(databasePath);
    const createdAt = '2026-10-25T08:00:00.000Z';

    try {
      database.exec(`
        CREATE TABLE avatars (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          photoPath TEXT NOT NULL,
          createdAt TEXT NOT NULL
        );
        CREATE TABLE works (
          id TEXT PRIMARY KEY NOT NULL,
          avatarId TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('text', 'audio')),
          outputPath TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
          createdAt TEXT NOT NULL,
          FOREIGN KEY (avatarId) REFERENCES avatars(id) ON DELETE RESTRICT
        );
      `);
      database
        .prepare('INSERT INTO avatars (id, name, photoPath, createdAt) VALUES (?, ?, ?, ?)')
        .run('avatar-old', 'Old avatar', 'avatars/old.jpg', createdAt);
      database
        .prepare(
          `INSERT INTO works (id, avatarId, mode, outputPath, status, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('work-old', 'avatar-old', 'audio', 'works/old.mp4', 'done', createdAt);
    } finally {
      database.close();
    }

    withStore((store) => {
      expect(store.listWorks()).toEqual([
        {
          id: 'work-old',
          avatarId: 'avatar-old',
          mode: 'audio',
          outputPath: 'works/old.mp4',
          status: 'done',
          createdAt,
          title: null,
          completedAt: null,
          promptId: null,
          metadata: null,
          error: null,
        },
      ]);

      const updated = store.updateWork('work-old', {
        title: '旧作品新标题',
        promptId: 'prompt-old',
        metadata: { workflowVersion: 'audio-digital-human.json' },
      });
      expect(updated.title).toBe('旧作品新标题');
    }, databasePath);

    const migrated = new DatabaseSync(databasePath);
    try {
      expect(migrated.prepare('SELECT COUNT(*) AS count FROM works').get()?.count).toBe(1);
      expect(migrated.prepare('SELECT promptId FROM works WHERE id = ?').get('work-old')).toEqual({
        promptId: 'prompt-old',
      });
      expect(migrated.prepare('SELECT title FROM works WHERE id = ?').get('work-old')).toEqual({
        title: '旧作品新标题',
      });
    } finally {
      migrated.close();
    }
  });

  test('closes the database after a failure so the file can be recreated', () => {
    const databasePath = makeTemporaryDatabasePath();
    const database = new DatabaseSync(databasePath);

    try {
      database.exec(`
        CREATE TABLE schema_conflict (id INTEGER);
        CREATE INDEX avatars ON schema_conflict(id);
      `);
     } finally {
       database.close();
     }

    expect(() => new Store(databasePath)).toThrow();
    rmSync(databasePath);

    withStore((store) => {
      expect(store.listAvatars()).toEqual([]);
      expect(store.listWorks()).toEqual([]);
    }, databasePath);
  });
});

describe('file persistence', () => {
  test('retains avatars and works after closing and reopening the database', () => {
    const databasePath = makeTemporaryDatabasePath();

    const { avatar, work } = withStore((store) => {
      const createdAvatar = store.createAvatar({
        name: 'Persistent',
        photoPath: 'avatars/persistent.jpg',
      });
      const createdWork = store.addWork(makeWork(createdAvatar.id, 'persistent'));

      return { avatar: createdAvatar, work: createdWork };
    }, databasePath);

    withStore((store) => {
      expect(store.listAvatars()).toEqual([avatar]);
      expect(store.listWorks()).toEqual([work]);
    }, databasePath);
  });
});

describe('work deletion', () => {
  test('deletes done and failed works but keeps pending and running ones', () => {
    withStore((store) => {
      const avatar = store.createAvatar({ name: 'Lin', photoPath: 'avatars/lin.jpg' });
      const done = store.addWork(makeWork(avatar.id, 'done-work'));
      const failed = store.addWork({
        ...makeWork(avatar.id, 'failed-work'),
        status: 'failed',
        outputPath: null,
      });
      const pending = store.addWork({
        ...makeWork(avatar.id, 'pending-work'),
        status: 'pending',
        outputPath: null,
      });
      const running = store.addWork({
        ...makeWork(avatar.id, 'running-work'),
        status: 'running',
        outputPath: null,
      });

      expect(store.deleteWork(done.id)).toEqual(done);
      expect(store.getWork(done.id)).toBeNull();
      expect(store.deleteWork(failed.id)).toEqual(failed);
      expect(store.getWork(failed.id)).toBeNull();

      expect(() => store.deleteWork(pending.id)).toThrow(/completed or failed/i);
      expect(() => store.deleteWork(running.id)).toThrow(/completed or failed/i);
      expect(store.getWork(pending.id)).not.toBeNull();
      expect(store.getWork(running.id)).not.toBeNull();
    });
  });

  test('rejects deleting an unknown work', () => {
    withStore((store) => {
      expect(() => store.deleteWork('missing')).toThrow(/not found/i);
    });
  });
});
