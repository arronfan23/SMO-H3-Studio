import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  Avatar,
  GenerationRequest,
  MediaAsset,
  MediaAssetKind,
  NewMediaAsset,
  NewWork,
  Work,
  WorkMode,
  WorkStatus,
  WorkUpdate,
} from '../shared/types';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const WORK_COLUMN_NAMES = [
  'id',
  'avatarId',
  'mode',
  'outputPath',
  'status',
  'createdAt',
  'title',
  'completedAt',
  'promptId',
  'metadata',
  'error',
] as const;
const WORK_COLUMNS = WORK_COLUMN_NAMES.join(', ');
const WORK_MODES = new Set<WorkMode>(['text', 'audio', 'speech', 'image']);
const WORK_UPDATE_FIELDS = new Set([
  'status',
  'outputPath',
  'title',
  'completedAt',
  'promptId',
  'error',
  'metadata',
]);
const MEDIA_ASSET_COLUMNS = `
  id, kind, name, originalName, path, extension, sizeBytes, sha256, createdAt, updatedAt
`;
const MEDIA_ASSET_KINDS = new Set<MediaAssetKind>(['image', 'audio']);
const MEDIA_ASSET_EXTENSIONS: Record<MediaAssetKind, ReadonlySet<string>> = {
  image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  audio: new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a']),
};

function serializeMetadata(metadata: Work['metadata']): string | null {
  if (metadata === null) {
    return null;
  }
  const serialized = JSON.stringify(metadata);
  if (serialized === undefined) {
    throw new Error('Work metadata must be JSON serializable');
  }
  return serialized;
}

function toWork(row: Record<string, unknown>): Work {
  return {
    id: row.id as string,
    avatarId: row.avatarId as string | null,
    mode: row.mode as WorkMode,
    outputPath: row.outputPath as string | null,
    status: row.status as WorkStatus,
    createdAt: row.createdAt as string,
    title: row.title as string | null,
    completedAt: row.completedAt as string | null,
    promptId: row.promptId as string | null,
    metadata:
      row.metadata === null
        ? null
        : (JSON.parse(row.metadata as string) as Work['metadata']),
    error: row.error as string | null,
  };
}

function toMediaAsset(row: Record<string, unknown>): MediaAsset {
  return {
    id: row.id as string,
    kind: row.kind as MediaAssetKind,
    name: row.name as string,
    originalName: row.originalName as string,
    path: row.path as string,
    extension: row.extension as string,
    sizeBytes: row.sizeBytes as number,
    sha256: row.sha256 as string,
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

function createMediaAssetsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_assets (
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
      deletePending INTEGER NOT NULL DEFAULT 0 CHECK (deletePending IN (0, 1)),
      UNIQUE (kind, sha256)
    );
    CREATE INDEX IF NOT EXISTS media_assets_kind_created
      ON media_assets (kind, createdAt DESC);
  `);
  const columns = db.prepare('PRAGMA table_info(media_assets)').all();
  if (!columns.some((column) => column.name === 'deletePending')) {
    db.exec(`
      ALTER TABLE media_assets
      ADD COLUMN deletePending INTEGER NOT NULL DEFAULT 0
      CHECK (deletePending IN (0, 1));
    `);
  }
}

function validateMediaAssetName(value: string, label: string, maximum: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > maximum || /[\x00-\x1F]/.test(trimmed)) {
    throw new Error(`${label} contains invalid characters or is too long`);
  }
  return trimmed;
}

function sameFilePath(left: string, right: string): boolean {
  const canonicalize = (path: string): string => {
    const resolved = resolve(path);
    try {
      return realpathSync(resolved);
    } catch {
      try {
        return join(realpathSync(dirname(resolved)), basename(resolved));
      } catch {
        return resolved;
      }
    }
  };
  const normalizedLeft = canonicalize(left);
  const normalizedRight = canonicalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function requestReferencesPath(request: unknown, assetPath: string): boolean {
  if (request === null || typeof request !== 'object') {
    return false;
  }
  const candidate = request as Record<string, unknown>;
  const paths: unknown[] = [
    candidate.audioPath,
    candidate.referenceAudioPath,
    ...(Array.isArray(candidate.referenceImagePaths)
      ? candidate.referenceImagePaths
      : []),
  ];
  return paths.some(
    (path) => typeof path === 'string' && sameFilePath(path, assetPath),
  );
}

function createWorksTable(db: DatabaseSync, tableName: 'works' | 'works_media'): void {
  db.exec(`
    CREATE TABLE ${tableName} (
      id TEXT PRIMARY KEY NOT NULL,
      avatarId TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('text', 'audio', 'speech', 'image')),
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
}

function assertForeignKeysValid(db: DatabaseSync): void {
  if (db.prepare('PRAGMA foreign_key_check').all().length > 0) {
    throw new Error('Work migration failed the foreign key check');
  }
}

function migrateWorks(db: DatabaseSync, workColumns: Set<string>): void {
  assertForeignKeysValid(db);

  const sourceColumns = WORK_COLUMN_NAMES.map((column) =>
    workColumns.has(column) ? column : `NULL AS ${column}`,
  ).join(', ');

  // SQLite ignores foreign_keys changes inside a transaction, so both switches
  // deliberately remain outside BEGIN/COMMIT.
  db.exec('PRAGMA foreign_keys = OFF');
  let transactionOpen = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    transactionOpen = true;
    createWorksTable(db, 'works_media');
    db.exec(`
      INSERT INTO works_media (${WORK_COLUMNS})
      SELECT ${sourceColumns} FROM works;
      DROP TABLE works;
      ALTER TABLE works_media RENAME TO works;
    `);
    assertForeignKeysValid(db);
    db.exec('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Work migration and rollback failed');
      }
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }

  assertForeignKeysValid(db);
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    const db = new DatabaseSync(path);

    try {
      db.exec(`
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS avatars (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          photoPath TEXT NOT NULL,
          createdAt TEXT NOT NULL
        );
      `);

      const worksTable = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'")
        .get();
      if (worksTable === undefined) {
        createWorksTable(db, 'works');
      } else {
        const workColumnRows = db.prepare('PRAGMA table_info(works)').all();
        const workColumns = new Set(workColumnRows.map((row) => row.name as string));
        const avatarId = workColumnRows.find((row) => row.name === 'avatarId');
        const worksSchema = worksTable.sql as string;
        if (
          avatarId?.notnull !== 0 ||
          !worksSchema.includes("'speech'") ||
          !worksSchema.includes("'image'")
        ) {
          migrateWorks(db, workColumns);
        }
      }
      createMediaAssetsTable(db);
    } catch (error) {
      db.close();
      throw error;
    }

    this.db = db;
  }

  createAvatar(input: { name: string; photoPath: string }): Avatar {
    if (input.name.trim().length === 0) {
      throw new Error('Avatar name must not be empty');
    }
    if (input.photoPath.trim().length === 0) {
      throw new Error('Avatar photo path must not be empty');
    }
    this.assertPathNotPendingDeletion(input.photoPath);

    const avatar: Avatar = {
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO avatars (id, name, photoPath, createdAt) VALUES (?, ?, ?, ?)')
      .run(avatar.id, avatar.name, avatar.photoPath, avatar.createdAt);

    return avatar;
  }

  listAvatars(): Avatar[] {
    return this.db
      .prepare(
        'SELECT id, name, photoPath, createdAt FROM avatars ORDER BY createdAt DESC, rowid DESC',
      )
      .all()
      .map((row) => ({
        id: row.id as string,
        name: row.name as string,
        photoPath: row.photoPath as string,
        createdAt: row.createdAt as string,
      }));
  }

  createMediaAsset(input: NewMediaAsset): MediaAsset {
    if (input.id.trim().length === 0) {
      throw new Error('Media asset id must not be empty');
    }
    if (!MEDIA_ASSET_KINDS.has(input.kind)) {
      throw new Error(`Invalid media asset kind: ${String(input.kind)}`);
    }
    const name = validateMediaAssetName(input.name, 'Media asset name', 120);
    const originalName = validateMediaAssetName(
      input.originalName,
      'Media asset original name',
      255,
    );
    if (
      originalName === '.' ||
      originalName === '..' ||
      originalName.includes('/') ||
      originalName.includes('\\')
    ) {
      throw new Error('Media asset original name must be a single file name');
    }
    if (input.path.trim().length === 0 || !isAbsolute(input.path)) {
      throw new Error('Media asset path must be absolute');
    }
    if (!MEDIA_ASSET_EXTENSIONS[input.kind].has(input.extension)) {
      throw new Error(`Unsupported ${input.kind} media asset extension`);
    }
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
      throw new Error('Media asset size must be a non-negative safe integer');
    }
    if (!/^[0-9a-f]{64}$/.test(input.sha256)) {
      throw new Error('Media asset SHA256 must be 64 lowercase hexadecimal characters');
    }

    const timestamp = new Date().toISOString();
    const asset: MediaAsset = {
      ...input,
      name,
      originalName,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO media_assets (${MEDIA_ASSET_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        asset.id,
        asset.kind,
        asset.name,
        asset.originalName,
        asset.path,
        asset.extension,
        asset.sizeBytes,
        asset.sha256,
        asset.createdAt,
        asset.updatedAt,
      );
    return asset;
  }

  listMediaAssets(kind?: MediaAssetKind): MediaAsset[] {
    if (kind !== undefined && !MEDIA_ASSET_KINDS.has(kind)) {
      throw new Error(`Invalid media asset kind: ${String(kind)}`);
    }
    const rows = kind === undefined
      ? this.db
          .prepare(
            `SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets
             ORDER BY createdAt DESC, rowid DESC`,
          )
          .all()
      : this.db
          .prepare(
            `SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets
             WHERE kind = ? ORDER BY createdAt DESC, rowid DESC`,
          )
          .all(kind);
    return rows.map((row) => toMediaAsset(row));
  }

  findMediaAsset(id: string): MediaAsset | null {
    const row = this.db
      .prepare(`SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets WHERE id = ?`)
      .get(id);
    return row === undefined ? null : toMediaAsset(row);
  }

  listPendingMediaAssetDeletions(): MediaAsset[] {
    return this.db
      .prepare(
        `SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets
         WHERE deletePending = 1 ORDER BY createdAt DESC, rowid DESC`,
      )
      .all()
      .map((row) => toMediaAsset(row));
  }

  isMediaAssetDeletionPending(id: string): boolean {
    return this.db
      .prepare('SELECT 1 AS pending FROM media_assets WHERE id = ? AND deletePending = 1')
      .get(id) !== undefined;
  }

  renameMediaAsset(id: string, name: string): MediaAsset {
    const trimmed = validateMediaAssetName(name, 'Media asset name', 120);
    const asset = this.findMediaAsset(id);
    if (asset === null) {
      throw new Error(`Media asset not found: ${id}`);
    }
    const updatedAt = new Date().toISOString();
    this.db
      .prepare('UPDATE media_assets SET name = ?, updatedAt = ? WHERE id = ?')
      .run(trimmed, updatedAt, id);
    return { ...asset, name: trimmed, updatedAt };
  }

  assertMediaAssetNotReferenced(id: string): MediaAsset {
    const asset = this.findMediaAsset(id);
    if (asset === null) {
      throw new Error(`Media asset not found: ${id}`);
    }

    const avatar = this.listAvatars().find((candidate) =>
      sameFilePath(candidate.photoPath, asset.path),
    );
    if (avatar !== undefined) {
      throw new Error(
        `Media asset is referenced by avatar "${avatar.name}" (${avatar.id})`,
      );
    }

    for (const work of this.listWorks()) {
      if (work.status === 'done') {
        continue;
      }
      const request = work.metadata?.request as GenerationRequest | undefined;
      const referencedByRequest = requestReferencesPath(request, asset.path);
      if (
        (work.status === 'pending' || work.status === 'running') &&
        (referencedByRequest ||
          (work.outputPath !== null && sameFilePath(work.outputPath, asset.path)))
      ) {
        throw new Error(
          `Media asset is referenced by active ${work.status} work "${work.id}"`,
        );
      }
      if (work.status === 'failed' && referencedByRequest) {
        throw new Error(
          `Media asset is referenced by failed work "${work.id}" and is required for retry`,
        );
      }
    }
    return asset;
  }

  deleteMediaAsset(id: string): MediaAsset {
    const asset = this.beginMediaAssetDeletion(id);
    try {
      return this.completeMediaAssetDeletion(id);
    } catch (error) {
      this.cancelMediaAssetDeletion(id);
      throw error;
    }
  }

  beginMediaAssetDeletion(id: string): MediaAsset {
    let transactionOpen = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      const asset = this.assertMediaAssetNotReferenced(id);
      const result = this.db
        .prepare(
          'UPDATE media_assets SET deletePending = 1 WHERE id = ? AND deletePending = 0',
        )
        .run(id);
      if (result.changes !== 1) {
        throw new Error(`Media asset deletion is already pending: ${id}`);
      }
      this.db.exec('COMMIT');
      transactionOpen = false;
      return asset;
    } catch (error) {
      if (transactionOpen) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'Media asset deletion marking and rollback failed',
          );
        }
      }
      throw error;
    }
  }

  cancelMediaAssetDeletion(id: string): MediaAsset {
    const asset = this.findMediaAsset(id);
    if (asset === null) {
      throw new Error(`Media asset not found: ${id}`);
    }
    const result = this.db
      .prepare(
        'UPDATE media_assets SET deletePending = 0 WHERE id = ? AND deletePending = 1',
      )
      .run(id);
    if (result.changes !== 1) {
      throw new Error(`Media asset deletion is not pending: ${id}`);
    }
    return asset;
  }

  completeMediaAssetDeletion(id: string): MediaAsset {
    const asset = this.findMediaAsset(id);
    if (asset === null) {
      throw new Error(`Media asset not found: ${id}`);
    }
    const result = this.db
      .prepare('DELETE FROM media_assets WHERE id = ? AND deletePending = 1')
      .run(id);
    if (result.changes !== 1) {
      throw new Error(`Media asset deletion is not pending: ${id}`);
    }
    return asset;
  }

  updateAvatar(id: string, input: { name: string }): Avatar {
    const name = input.name.trim();
    if (name.length === 0) {
      throw new Error('Avatar name must not be empty');
    }
    const avatar = this.findAvatar(id);
    if (avatar === null) {
      throw new Error(`Avatar not found: ${id}`);
    }

    this.db.prepare('UPDATE avatars SET name = ? WHERE id = ?').run(name, id);
    return { ...avatar, name };
  }

  deleteAvatar(id: string): Avatar {
    let transactionOpen = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      const avatar = this.findAvatar(id);
      if (avatar === null) {
        throw new Error(`Avatar not found: ${id}`);
      }
      const activeWork = this.db
        .prepare(
          `SELECT 1 AS active FROM works
           WHERE avatarId = ? AND status IN ('pending', 'running')
           LIMIT 1`,
        )
        .get(id);
      if (activeWork !== undefined) {
        throw new Error('Avatar cannot be deleted while works are active');
      }

      this.db
        .prepare(
          `UPDATE works SET title = ?
           WHERE avatarId = ? AND (title IS NULL OR TRIM(title) = '')`,
        )
        .run(avatar.name, id);
      this.db.prepare('UPDATE works SET avatarId = NULL WHERE avatarId = ?').run(id);
      const result = this.db.prepare('DELETE FROM avatars WHERE id = ?').run(id);
      if (result.changes !== 1) {
        throw new Error(`Avatar not found: ${id}`);
      }
      assertForeignKeysValid(this.db);
      this.db.exec('COMMIT');
      transactionOpen = false;
      return avatar;
    } catch (error) {
      if (transactionOpen) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Avatar deletion and rollback failed');
        }
      }
      throw error;
    }
  }

  addWork(input: NewWork): Work {
    if (input.id.trim().length === 0) {
      throw new Error('Work id must not be empty');
    }
    if (!WORK_MODES.has(input.mode)) {
      throw new Error(`Invalid video mode: ${String(input.mode)}`);
    }
    this.assertWorkNotPendingDeletion(input.outputPath, input.metadata?.request);

    const work: Work = {
      ...input,
      title: input.title ?? null,
      completedAt: input.completedAt ?? null,
      promptId: input.promptId ?? null,
      metadata: input.metadata ?? null,
      error: input.error ?? null,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO works (id, avatarId, mode, outputPath, status, createdAt, title, completedAt, promptId, metadata, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        work.id,
        work.avatarId,
        work.mode,
        work.outputPath,
        work.status,
        work.createdAt,
        work.title,
        work.completedAt,
        work.promptId,
        serializeMetadata(work.metadata),
        work.error,
      );

    return work;
  }

  listWorks(): Work[] {
    return this.db
      .prepare(
        `SELECT ${WORK_COLUMNS}
         FROM works
         ORDER BY createdAt DESC, rowid DESC`,
      )
      .all()
      .map((row) => toWork(row));
  }

  getWork(id: string): Work | null {
    const row = this.db
      .prepare(`SELECT ${WORK_COLUMNS} FROM works WHERE id = ?`)
      .get(id);
    return row === undefined ? null : toWork(row);
  }

  updateWork(id: string, update: WorkUpdate): Work {
    const entries = Object.entries(update);
    for (const [field, value] of entries) {
      if (!WORK_UPDATE_FIELDS.has(field)) {
        throw new Error(`Unknown work update field: ${field}`);
      }
      if (value === undefined) {
        throw new Error(`Work update field must not be undefined: ${field}`);
      }
    }

    const work = this.getWork(id);
    if (work === null) {
      throw new Error(`Work not found: ${id}`);
    }
    if (entries.length === 0) {
      return work;
    }
    if (update.outputPath !== undefined || update.metadata !== undefined) {
      this.assertWorkNotPendingDeletion(
        update.outputPath === undefined ? work.outputPath : update.outputPath,
        update.metadata === undefined
          ? work.metadata?.request
          : update.metadata?.request,
      );
    }

    const values = entries.map(([field, value]) =>
      field === 'metadata'
        ? serializeMetadata(value as Work['metadata'])
        : (value as string | null),
    );
    this.db
      .prepare(
        `UPDATE works SET ${entries.map(([field]) => `${field} = ?`).join(', ')} WHERE id = ?`,
      )
      .run(...values, id);

    return this.getWork(id)!;
  }

  /** Renames a work in the database only; the output file is never touched. */
  renameWork(id: string, title: string): Work {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      throw new Error('Work title must not be empty');
    }
    if (trimmed.length > 120) {
      throw new Error('Work title must not exceed 120 characters');
    }
    return this.updateWork(id, { title: trimmed });
  }

  deleteWork(id: string): Work {
    const work = this.getWork(id);
    if (work === null) {
      throw new Error(`Work not found: ${id}`);
    }
    if (work.status !== 'done' && work.status !== 'failed') {
      throw new Error('Only completed or failed works can be deleted');
    }
    const result = this.db
      .prepare("DELETE FROM works WHERE id = ? AND status IN ('done', 'failed')")
      .run(id);
    if (result.changes !== 1) {
      throw new Error('Only completed or failed works can be deleted');
    }
    return work;
  }

  close(): void {
    this.db.close();
  }

  private assertPathNotPendingDeletion(path: string): void {
    const pending = this.db
      .prepare(
        `SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets
         WHERE deletePending = 1`,
      )
      .all()
      .map((row) => toMediaAsset(row))
      .find((asset) => sameFilePath(asset.path, path));
    if (pending !== undefined) {
      throw new Error(
        `Media asset is pending deletion and cannot be referenced: ${pending.id}`,
      );
    }
  }

  private assertWorkNotPendingDeletion(
    outputPath: string | null,
    request: unknown,
  ): void {
    const pendingAssets = this.db
      .prepare(
        `SELECT ${MEDIA_ASSET_COLUMNS} FROM media_assets
         WHERE deletePending = 1`,
      )
      .all()
      .map((row) => toMediaAsset(row));
    for (const asset of pendingAssets) {
      if (
        (outputPath !== null && sameFilePath(outputPath, asset.path)) ||
        requestReferencesPath(request, asset.path)
      ) {
        throw new Error(
          `Media asset is pending deletion and cannot be referenced: ${asset.id}`,
        );
      }
    }
  }

  private findAvatar(id: string): Avatar | null {
    const row = this.db
      .prepare('SELECT id, name, photoPath, createdAt FROM avatars WHERE id = ?')
      .get(id);
    return row === undefined
      ? null
      : {
          id: row.id as string,
          name: row.name as string,
          photoPath: row.photoPath as string,
          createdAt: row.createdAt as string,
        };
  }
}
