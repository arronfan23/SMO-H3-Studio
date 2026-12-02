import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type {
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
} from '../shared/types';
import type { MediaRegistry } from './media';
import type { Store } from './store';

const execFileAsync = promisify(execFile);

const ASSET_EXTENSIONS: Record<MediaAssetKind, ReadonlySet<string>> = {
  image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  audio: new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a']),
};
const ASSET_DIRECTORIES: Record<MediaAssetKind, string> = {
  image: 'images',
  audio: 'audio',
};
const WINDOWS_DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'clock$',
  'conin$',
  'conout$',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
  'com\u00b9',
  'com\u00b2',
  'com\u00b3',
  'lpt\u00b9',
  'lpt\u00b2',
  'lpt\u00b3',
]);

// The final delete is handled by Windows itself. Opening the reparse point
// rather than its target and checking the handle's final path prevents a
// checked file or parent directory from being swapped for a link before the
// delete disposition is set.
const POWERSHELL_DELETE_FILE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class SmoMediaAssetDelete
{
    private const uint DeleteAccess = 0x00010000;
    private const uint FileReadAttributesAccess = 0x00000080;
    private const uint SynchronizeAccess = 0x00100000;
    private const uint ShareReadWriteDelete = 0x00000007;
    private const uint OpenExisting = 3;
    private const uint OpenReparsePointFlag = 0x00200000;
    private const int FileDispositionInfoClass = 4;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandle(
        SafeFileHandle file,
        StringBuilder path,
        uint pathLength,
        uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(
        SafeFileHandle file,
        int fileInformationClass,
        IntPtr fileInformation,
        int bufferLength);

    private static string NormalizePath(string path)
    {
        if (path.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
            return "\\\\" + path.Substring(8);
        if (path.StartsWith("\\\\?\\", StringComparison.OrdinalIgnoreCase))
            return path.Substring(4);
        return path.TrimEnd('\\');
    }

    private static string FinalPath(SafeFileHandle handle)
    {
        int capacity = 512;
        while (true)
        {
            StringBuilder builder = new StringBuilder(capacity);
            uint length = GetFinalPathNameByHandle(handle, builder, (uint)builder.Capacity, 0);
            if (length == 0)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (length < (uint)builder.Capacity)
                return builder.ToString();
            capacity = (int)length + 1;
        }
    }

    public static void Delete(string path, string root)
    {
        using (SafeFileHandle handle = CreateFile(
            path,
            DeleteAccess | FileReadAttributesAccess | SynchronizeAccess,
            ShareReadWriteDelete,
            IntPtr.Zero,
            OpenExisting,
            OpenReparsePointFlag,
            IntPtr.Zero))
        {
            if (handle.IsInvalid)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            string finalPath = NormalizePath(FinalPath(handle));
            string expected = NormalizePath(path);
            string normalizedRoot = NormalizePath(root);
            if (!finalPath.Equals(expected, StringComparison.OrdinalIgnoreCase) ||
                !finalPath.StartsWith(normalizedRoot + "\\", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    "Resolved media asset handle escapes its validated managed path: " + finalPath);
            }
            IntPtr info = Marshal.AllocHGlobal(1);
            try
            {
                Marshal.WriteByte(info, 1);
                if (!SetFileInformationByHandle(handle, FileDispositionInfoClass, info, 1))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            finally
            {
                Marshal.FreeHGlobal(info);
            }
        }
    }
}
'@
[SmoMediaAssetDelete]::Delete($env:SMO_ASSET_DELETE_PATH, $env:SMO_ASSET_DELETE_ROOT)
`;

export interface MediaAssetServiceOptions {
  dataDirectory: string;
  store: Pick<
    Store,
    | 'beginMediaAssetDeletion'
    | 'cancelMediaAssetDeletion'
    | 'completeMediaAssetDeletion'
    | 'createMediaAsset'
    | 'listMediaAssets'
    | 'renameMediaAsset'
  >;
  mediaRegistry: Pick<MediaRegistry, 'isSelectedFile' | 'isSelectedImage'>;
  deleteFile?: (filePath: string, managedRoot: string) => Promise<void>;
}

interface AuthorizedSource {
  canonicalPath: string;
  extension: string;
  handle: FileHandle;
  originalName: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function assertInside(root: string, candidate: string): void {
  const relativePath = relative(root, candidate);
  if (
    relativePath.length === 0 ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error('Media asset path must remain inside its managed directory');
  }
}

function assertSafeAssetId(id: string): void {
  const deviceName = id.split('.')[0].replace(/ +$/, '').toLowerCase();
  if (
    id.length === 0 ||
    id === '.' ||
    id === '..' ||
    /[<>:"/\\|?*\x00-\x1F]/.test(id) ||
    /[. ]$/.test(id) ||
    WINDOWS_DEVICE_NAMES.has(deviceName)
  ) {
    throw new Error('Invalid media asset id: device names and unsafe path segments are rejected');
  }
}

async function assertRealDirectory(path: string): Promise<void> {
  const stats = await lstat(path);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('Managed media directory must be a real directory, not a link');
  }
}

async function deleteFileByHandle(filePath: string, managedRoot: string): Promise<void> {
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_DELETE_FILE_SCRIPT],
    {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        SMO_ASSET_DELETE_PATH: filePath,
        SMO_ASSET_DELETE_ROOT: managedRoot,
      },
    },
  );
}

export class MediaAssetService {
  private readonly dataDirectory: string;
  private readonly store: MediaAssetServiceOptions['store'];
  private readonly mediaRegistry: MediaAssetServiceOptions['mediaRegistry'];
  private readonly deleteFile: (filePath: string, managedRoot: string) => Promise<void>;

  constructor(options: MediaAssetServiceOptions) {
    this.dataDirectory = resolve(options.dataDirectory);
    this.store = options.store;
    this.mediaRegistry = options.mediaRegistry;
    this.deleteFile = options.deleteFile ??
      (process.platform === 'win32'
        ? deleteFileByHandle
        : async (filePath) => {
            await rm(filePath);
          });
  }

  listMediaAssets(kind?: MediaAssetKind): MediaAsset[] {
    return this.store.listMediaAssets(kind);
  }

  async importMediaAssets(input: {
    kind: MediaAssetKind;
    filePaths: string[];
  }): Promise<MediaAssetImportResult[]> {
    const results: MediaAssetImportResult[] = [];
    for (const sourcePath of input.filePaths) {
      try {
        const result = await this.importMediaAsset(input.kind, sourcePath);
        results.push({ ...result, sourcePath, error: null });
      } catch (error) {
        results.push({
          asset: null,
          sourcePath,
          error: errorMessage(error),
          duplicate: false,
        });
      }
    }
    return results;
  }

  async importMediaAsset(
    kind: MediaAssetKind,
    sourcePath: string,
  ): Promise<{ asset: MediaAsset; duplicate: boolean }> {
    const source = await this.openAuthorizedSource(kind, sourcePath);
    try {
      return await this.copyAuthorizedSource(kind, source);
    } finally {
      await source.handle.close();
    }
  }

  renameMediaAsset(id: string, name: string): MediaAsset {
    return this.store.renameMediaAsset(id, name);
  }

  async deleteMediaAsset(id: string): Promise<void> {
    const asset = this.store.beginMediaAssetDeletion(id);
    try {
      const managedFile = await this.validateManagedFile(asset);
      if (managedFile !== null) {
        await this.removeManagedFile(managedFile.path, managedFile.root);
      }
      this.store.completeMediaAssetDeletion(id);
    } catch (error) {
      try {
        this.store.cancelMediaAssetDeletion(id);
      } catch (cancelError) {
        throw new AggregateError(
          [error, cancelError],
          `${errorMessage(error)}; clearing the media deletion marker also failed`,
        );
      }
      throw error;
    }
  }

  private async openAuthorizedSource(
    kind: MediaAssetKind,
    sourcePath: string,
  ): Promise<AuthorizedSource> {
    if (!ASSET_DIRECTORIES[kind]) {
      throw new Error(`Unsupported media asset kind: ${String(kind)}`);
    }
    if (sourcePath.trim().length === 0 || !isAbsolute(sourcePath)) {
      throw new Error('Media asset source path must be absolute');
    }
    const extension = extname(sourcePath).toLowerCase();
    if (!ASSET_EXTENSIONS[kind].has(extension)) {
      throw new Error(`Unsupported ${kind} media asset extension: ${extension || '(none)'}`);
    }

    let sourceStats;
    try {
      sourceStats = await lstat(sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Media asset source file does not exist');
      }
      throw error;
    }
    if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
      throw new Error('Media asset source must be a real regular file without links');
    }
    const canonicalPath = await realpath(sourcePath);
    if (!samePath(resolve(sourcePath), canonicalPath)) {
      throw new Error('Media asset source must use its canonical path without links');
    }
    const authorized = kind === 'image'
      ? await this.mediaRegistry.isSelectedImage(canonicalPath)
      : await this.mediaRegistry.isSelectedFile(canonicalPath);
    if (!authorized) {
      throw new Error('Media asset source must be authorized through MediaRegistry');
    }

    const handle = await open(canonicalPath, 'r');
    try {
      if (!(await handle.stat()).isFile()) {
        throw new Error('Media asset source handle must refer to a regular file');
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    const originalName = basename(canonicalPath);
    return { canonicalPath, extension, handle, originalName };
  }

  private async copyAuthorizedSource(
    kind: MediaAssetKind,
    source: AuthorizedSource,
  ): Promise<{ asset: MediaAsset; duplicate: boolean }> {
    const managedRoot = await this.prepareManagedRoot(kind);
    const id = randomUUID();
    const destination = join(managedRoot, `${id}${source.extension}`);
    assertInside(managedRoot, destination);
    const temporary = join(managedRoot, `.${id}.${randomUUID()}.tmp`);
    assertInside(managedRoot, temporary);
    const hash = createHash('sha256');
    let copiedBytes = 0;
    let destinationCreated = false;

    try {
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          copiedBytes += chunk.length;
          callback(null, chunk);
        },
      });
      await pipeline(
        source.handle.createReadStream({ autoClose: false }),
        meter,
        createWriteStream(temporary, { flags: 'wx' }),
      );
      const temporaryStats = await stat(temporary);
      if (!temporaryStats.isFile() || temporaryStats.size !== copiedBytes) {
        throw new Error('Managed media copy size does not match the source bytes');
      }
      const sha256 = hash.digest('hex');
      const duplicate = this.store
        .listMediaAssets(kind)
        .find((asset) => asset.sha256 === sha256);
      if (duplicate !== undefined) {
        await this.removeManagedFile(temporary, managedRoot);
        return { asset: duplicate, duplicate: true };
      }

      const existing = await lstat(destination).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        },
      );
      if (existing !== null) {
        throw new Error('Managed media destination already exists');
      }
      await rename(temporary, destination);
      destinationCreated = true;
      const name = basename(
        source.originalName,
        extname(source.originalName),
      );
      try {
        const asset = this.store.createMediaAsset({
          id,
          kind,
          name,
          originalName: source.originalName,
          path: destination,
          extension: source.extension,
          sizeBytes: copiedBytes,
          sha256,
        });
        return { asset, duplicate: false };
      } catch (error) {
        if (/UNIQUE constraint failed: media_assets/i.test(errorMessage(error))) {
          const racedDuplicate = this.store
            .listMediaAssets(kind)
            .find((candidate) => candidate.sha256 === sha256);
          if (racedDuplicate !== undefined) {
            await this.removeManagedFile(destination, managedRoot);
            destinationCreated = false;
            return { asset: racedDuplicate, duplicate: true };
          }
        }
        throw error;
      }
    } catch (error) {
      const cleanupResults = await Promise.allSettled([
        this.removeManagedFile(temporary, managedRoot),
        ...(destinationCreated
          ? [this.removeManagedFile(destination, managedRoot)]
          : []),
      ]);
      const cleanupErrors = cleanupResults
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason as unknown);
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [error, ...cleanupErrors],
          `${errorMessage(error)}; managed media cleanup also failed`,
        );
      }
      throw error;
    }
  }

  private async prepareManagedRoot(kind: MediaAssetKind): Promise<string> {
    const assetsRoot = join(this.dataDirectory, 'assets');
    const managedRoot = join(assetsRoot, ASSET_DIRECTORIES[kind]);
    await mkdir(managedRoot, { recursive: true });
    await assertRealDirectory(assetsRoot);
    await assertRealDirectory(managedRoot);
    const realAssetsRoot = await realpath(assetsRoot);
    const realManagedRoot = await realpath(managedRoot);
    assertInside(realAssetsRoot, realManagedRoot);
    if (!samePath(realManagedRoot, join(realAssetsRoot, ASSET_DIRECTORIES[kind]))) {
      throw new Error('Managed media directory escapes its canonical assets root');
    }
    return realManagedRoot;
  }

  private async validateManagedFile(
    asset: MediaAsset,
  ): Promise<{ path: string; root: string } | null> {
    assertSafeAssetId(asset.id);
    if (!ASSET_DIRECTORIES[asset.kind] || !ASSET_EXTENSIONS[asset.kind].has(asset.extension)) {
      throw new Error('Media asset metadata contains an invalid kind or extension');
    }
    const fileName = `${asset.id}${asset.extension}`;
    const assetsRoot = join(this.dataDirectory, 'assets');
    const managedRoot = join(assetsRoot, ASSET_DIRECTORIES[asset.kind]);
    const expectedPath = join(managedRoot, fileName);
    if (!samePath(resolve(asset.path), expectedPath)) {
      throw new Error('Media asset path must match its managed containment path');
    }

    await assertRealDirectory(assetsRoot);
    await assertRealDirectory(managedRoot);
    const realRoot = await realpath(managedRoot);
    const candidate = join(realRoot, fileName);
    return this.validateRegularManagedFile(candidate, realRoot);
  }

  private async removeManagedFile(filePath: string, managedRoot: string): Promise<void> {
    const managedFile = await this.validateRegularManagedFile(filePath, managedRoot);
    if (managedFile !== null) {
      await this.deleteFile(managedFile.path, managedFile.root);
    }
  }

  private async validateRegularManagedFile(
    filePath: string,
    managedRoot: string,
  ): Promise<{ path: string; root: string } | null> {
    await assertRealDirectory(managedRoot);
    const realRoot = await realpath(managedRoot);
    const candidate = resolve(filePath);
    if (!samePath(candidate, join(realRoot, basename(candidate)))) {
      throw new Error('Managed media cleanup must address a direct child of the real root');
    }
    assertInside(realRoot, candidate);
    const stats = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stats === null) {
      return null;
    }
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('Managed media asset must be a regular file, not a link or directory');
    }
    const canonicalPath = await realpath(candidate);
    assertInside(realRoot, canonicalPath);
    if (!samePath(canonicalPath, candidate)) {
      throw new Error('Managed media asset escapes its validated real path');
    }
    return { path: candidate, root: realRoot };
  }
}
