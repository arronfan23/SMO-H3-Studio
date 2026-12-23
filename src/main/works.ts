import { execFile } from 'node:child_process';
import { copyFile, lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { SaveDialogOptions, SaveDialogReturnValue } from 'electron';
import type { Work, WorkMode } from '../shared/types';
import type { Store } from './store';

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm']);

const SPEECH_EXTENSIONS = new Set(['.wav', '.mp3', '.flac', '.m4a']);

const H3_OUTPUT_EXTENSIONS = new Set([...VIDEO_EXTENSIONS, ...IMAGE_EXTENSIONS]);

const ASSET_EXTENSIONS = new Set([
  ...H3_OUTPUT_EXTENSIONS,
  '.gif',
  ...SPEECH_EXTENSIONS,
  '.ogg',
]);

interface OutputRule {
  extensions: ReadonlySet<string>;
  description: string;
  mediaType: string;
  subdirectory: string;
  untrackedExtensions: ReadonlySet<string>;
}

const OUTPUT_RULES: Record<WorkMode, OutputRule> = {
  text: {
    extensions: VIDEO_EXTENSIONS,
    description: 'an MP4 or WebM video',
    mediaType: 'video',
    subdirectory: 'SMO-H3',
    untrackedExtensions: H3_OUTPUT_EXTENSIONS,
  },
  audio: {
    extensions: VIDEO_EXTENSIONS,
    description: 'an MP4 or WebM video',
    mediaType: 'video',
    subdirectory: 'SMO-H3',
    untrackedExtensions: H3_OUTPUT_EXTENSIONS,
  },
  speech: {
    extensions: SPEECH_EXTENSIONS,
    description: 'a WAV, MP3, FLAC, or M4A audio file',
    mediaType: 'audio',
    subdirectory: 'SMO-Speech',
    untrackedExtensions: SPEECH_EXTENSIONS,
  },
  image: {
    extensions: IMAGE_EXTENSIONS,
    description: 'a PNG, JPG, JPEG, or WebP image',
    mediaType: 'image',
    subdirectory: 'SMO-Image',
    untrackedExtensions: IMAGE_EXTENSIONS,
  },
};

function belongsToWork(name: string, workId: string): boolean {
  return name === workId || name.startsWith(`${workId}.`) || name.startsWith(`${workId}_`);
}

const INVALID_WORK_ID_CHARACTERS = /[<>:"/\\|?*\x00-\x1F]/;
const WINDOWS_RESERVED_WORK_IDS = new Set([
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

function assertValidWorkId(workId: string): string {
  const deviceName = workId.split('.')[0].replace(/ +$/, '').toLowerCase();
  if (
    workId.length === 0 ||
    workId === '.' ||
    workId === '..' ||
    isAbsolute(workId) ||
    INVALID_WORK_ID_CHARACTERS.test(workId) ||
    /[. ]$/.test(workId) ||
    WINDOWS_RESERVED_WORK_IDS.has(deviceName)
  ) {
    throw new Error('Invalid work ID: expected a single legal Windows path segment');
  }
  return workId;
}

// Deletes files and empty directories through open handles so the entries
// removed are exactly those that passed validation, closing the TOCTOU window.
// Paths travel through the environment and never appear on the command line.
// The handle is opened with the DELETE access right, delete sharing, and
// FILE_FLAG_OPEN_REPARSE_POINT so a swapped-in final-component link is opened
// rather than followed. Before the disposition is set, the handle's own final
// path is read back with GetFinalPathNameByHandle and must stay inside the
// validated real root, which also catches parent directories swapped for
// junctions after validation. FileDispositionInfo is class 4 of
// FILE_INFO_BY_HANDLE_CLASS and FILE_DISPOSITION_INFO is a single byte.
const POWERSHELL_DELETE_BY_HANDLE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class SmoWorkHandleDelete
{
    private const uint DeleteAccess = 0x00010000;
    private const uint FileReadAttributesAccess = 0x00000080;
    private const uint SynchronizeAccess = 0x00100000;
    private const uint ShareReadWriteDelete = 0x00000007;
    private const uint OpenExisting = 3;
    private const uint OpenReparsePointFlag = 0x00200000;
    private const uint BackupSemanticsFlag = 0x02000000;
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

    public static string NormalizePath(string path)
    {
        string normalized = path;
        if (normalized.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
        {
            normalized = "\\\\" + normalized.Substring(8);
        }
        else if (normalized.StartsWith("\\\\?\\", StringComparison.OrdinalIgnoreCase))
        {
            normalized = normalized.Substring(4);
        }
        return normalized.TrimEnd('\\');
    }

    private static string FinalPath(SafeFileHandle handle)
    {
        int capacity = 512;
        while (true)
        {
            StringBuilder builder = new StringBuilder(capacity);
            uint length = GetFinalPathNameByHandle(handle, builder, (uint)builder.Capacity, 0);
            if (length == 0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            if (length < (uint)builder.Capacity)
            {
                return builder.ToString();
            }
            capacity = (int)length + 1;
        }
    }

    public static void Delete(string path, string root, bool directory, bool allowRoot)
    {
        uint flags = OpenReparsePointFlag;
        if (directory)
        {
            flags |= BackupSemanticsFlag;
        }
        using (SafeFileHandle handle = CreateFile(
            path,
            DeleteAccess | FileReadAttributesAccess | SynchronizeAccess,
            ShareReadWriteDelete,
            IntPtr.Zero,
            OpenExisting,
            flags,
            IntPtr.Zero))
        {
            if (handle.IsInvalid)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            string finalPath = NormalizePath(FinalPath(handle));
            bool isRoot = finalPath.Equals(root, StringComparison.OrdinalIgnoreCase);
            if ((isRoot && !allowRoot) ||
                (!isRoot && !finalPath.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)))
            {
                throw new InvalidOperationException(
                    "Resolved handle path escapes the output directory: " + finalPath);
            }
            IntPtr info = Marshal.AllocHGlobal(1);
            try
            {
                Marshal.WriteByte(info, 1);
                if (!SetFileInformationByHandle(handle, FileDispositionInfoClass, info, 1))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                Marshal.FreeHGlobal(info);
            }
        }
    }
}
'@

$root = [SmoWorkHandleDelete]::NormalizePath($env:SMO_WORK_DELETE_ROOT)
$paths = $env:SMO_WORK_DELETE_PATHS | ConvertFrom-Json
foreach ($path in $paths) {
    [SmoWorkHandleDelete]::Delete([string]$path, $root, $false, $false)
}
$treeFiles = @()
if ($env:SMO_WORK_DELETE_TREE_FILES) {
    $treeFiles = $env:SMO_WORK_DELETE_TREE_FILES | ConvertFrom-Json
}
foreach ($relativePath in $treeFiles) {
    $path = [System.IO.Path]::Combine($root, [string]$relativePath)
    [SmoWorkHandleDelete]::Delete($path, $root, $false, $false)
}
$treeDirectories = @()
if ($env:SMO_WORK_DELETE_TREE_DIRECTORIES) {
    $treeDirectories = $env:SMO_WORK_DELETE_TREE_DIRECTORIES | ConvertFrom-Json
}
foreach ($relativePath in $treeDirectories) {
    $path = [System.IO.Path]::Combine($root, [string]$relativePath)
    [SmoWorkHandleDelete]::Delete($path, $root, $true, $false)
}
if ($env:SMO_WORK_DELETE_ROOT_DIRECTORY -eq '1') {
    [SmoWorkHandleDelete]::Delete($root, $root, $true, $true)
}
`;

async function deleteFilesByHandle(paths: string[], root: string): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_DELETE_BY_HANDLE_SCRIPT],
    {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        SMO_WORK_DELETE_ROOT: root,
        SMO_WORK_DELETE_PATHS: JSON.stringify(paths),
        SMO_WORK_DELETE_TREE_FILES: '[]',
        SMO_WORK_DELETE_TREE_DIRECTORIES: '[]',
        SMO_WORK_DELETE_ROOT_DIRECTORY: '0',
      },
    },
  );
}

interface ManagedWorkTree {
  root: string;
  files: string[];
  directories: string[];
}

async function deleteWorkTreeByHandle(tree: ManagedWorkTree): Promise<void> {
  const rootStats = await lstat(tree.root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (rootStats === null) {
    return;
  }
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error('Managed work directory must remain a real directory during deletion');
  }
  if (process.platform !== 'win32') {
    throw new Error(`Work output deletion is not supported on ${process.platform}`);
  }

  // The final output may already have been removed with its sibling assets.
  // Every remaining entry is opened and revalidated by handle before unlink.
  const files: string[] = [];
  for (const relativePath of tree.files) {
    const candidate = resolve(tree.root, relativePath);
    assertInside(tree.root, candidate);
    const stats = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (stats === null) {
      continue;
    }
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('Managed work tree file must remain a regular non-linked file');
    }
    files.push(relativePath);
  }

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_DELETE_BY_HANDLE_SCRIPT],
    {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        SMO_WORK_DELETE_ROOT: tree.root,
        SMO_WORK_DELETE_PATHS: '[]',
        SMO_WORK_DELETE_TREE_FILES: JSON.stringify(files),
        SMO_WORK_DELETE_TREE_DIRECTORIES: JSON.stringify(tree.directories),
        SMO_WORK_DELETE_ROOT_DIRECTORY: '1',
      },
    },
  );
}

export interface WorkServiceOptions {
  outputDirectory: string;
  store: Pick<Store, 'getWork' | 'deleteWork' | 'updateWork'>;
  openFolder?: (path: string) => Promise<void>;
  showSaveDialog?: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
  removeFile?: typeof rm;
}

function assertInside(root: string, candidate: string): void {
  const relativePath = relative(root, candidate);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error('Work output must be inside the output directory');
  }
}

export class WorkService {
  private readonly outputDirectory: string;
  private readonly store: Pick<Store, 'getWork' | 'deleteWork' | 'updateWork'>;
  private readonly openFolder?: (path: string) => Promise<void>;
  private readonly showSaveDialog?: (
    options: SaveDialogOptions,
  ) => Promise<SaveDialogReturnValue>;
  private readonly removeFile?: typeof rm;

  constructor(options: WorkServiceOptions) {
    this.outputDirectory = options.outputDirectory;
    this.store = options.store;
    this.openFolder = options.openFolder;
    this.showSaveDialog = options.showSaveDialog;
    this.removeFile = options.removeFile;
  }

  setFavorite(id: string, favorite: boolean): Work {
    const workId = assertValidWorkId(id);
    const work = this.store.getWork(workId);
    if (work === null) {
      throw new Error(`Work not found: ${workId}`);
    }
    return this.store.updateWork(workId, {
      metadata: { ...work.metadata, favorite },
    });
  }

  async revealWork(id?: string): Promise<void> {
    const openFolder = this.openFolder;
    if (openFolder === undefined) {
      throw new Error('Safe output folder opener is not configured');
    }
    const realRoot = await this.resolveOutputRoot();
    if (id === undefined) {
      await openFolder(realRoot);
      return;
    }

    const workId = assertValidWorkId(id);
    const work = this.store.getWork(workId);
    if (work === null) {
      throw new Error(`Work not found: ${workId}`);
    }
    const realOutput = await this.resolveRegisteredOutput(workId, work.outputPath);
    const parent = dirname(realOutput);
    const relativeParent = relative(realRoot, parent);
    if (
      relativeParent === '..' ||
      relativeParent.startsWith(`..${sep}`) ||
      isAbsolute(relativeParent)
    ) {
      throw new Error('Work output must be inside the output directory');
    }
    await openFolder(parent);
  }

  async downloadWork(id: string): Promise<string | null> {
    const workId = assertValidWorkId(id);
    const work = this.store.getWork(workId);
    if (work === null) {
      throw new Error(`Work not found: ${workId}`);
    }
    if (work.status !== 'done') {
      throw new Error('Only completed works can be downloaded');
    }
    const source = await this.resolveRegisteredOutput(workId, work.outputPath);
    const showSaveDialog = this.showSaveDialog;
    if (showSaveDialog === undefined) {
      throw new Error('Save dialog is not configured');
    }
    const result = await showSaveDialog({ defaultPath: source });
    if (result.canceled || result.filePath.trim().length === 0) {
      return null;
    }
    const destination = resolve(result.filePath);
    if (relative(source, destination) === '') {
      throw new Error('Source and destination must be different files');
    }
    const destinationStats = await stat(destination).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (destinationStats !== null) {
      const realDestination = await realpath(destination);
      const sourceStats = await stat(source);
      if (
        relative(source, realDestination) === '' ||
        (sourceStats.dev === destinationStats.dev &&
          sourceStats.ino === destinationStats.ino)
      ) {
        throw new Error('Source and destination must be different files');
      }
    }
    await copyFile(source, destination);
    return destination;
  }

  private async resolveOutputRoot(): Promise<string> {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(this.outputDirectory));
    } catch {
      throw new Error('Output directory does not exist');
    }
    if (!(await stat(realRoot)).isDirectory()) {
      throw new Error('Output directory is not a directory');
    }
    return realRoot;
  }

  private async resolveRegisteredOutput(
    workId: string,
    outputPath: string | null,
  ): Promise<string> {
    if (outputPath === null || outputPath.trim().length === 0) {
      throw new Error(`Work has no registered output: ${workId}`);
    }
    const candidate = resolve(outputPath);
    assertInside(resolve(this.outputDirectory), candidate);
    const realRoot = await this.resolveOutputRoot();
    let realOutput: string;
    try {
      realOutput = await realpath(candidate);
    } catch {
      throw new Error(`Work output file does not exist: ${workId}`);
    }
    assertInside(realRoot, realOutput);
    if (!(await stat(realOutput)).isFile()) {
      throw new Error(`Work output is not a regular file: ${workId}`);
    }
    return realOutput;
  }

  async deleteWork(id: string): Promise<void> {
    const workId = assertValidWorkId(id);
    const work = this.store.getWork(workId);
    if (work === null) {
      throw new Error(`Work not found: ${workId}`);
    }
    if (work.status !== 'done' && work.status !== 'failed') {
      throw new Error('Only completed or failed works can be deleted');
    }
    const workTree = await this.inspectLongAudioWorkDirectory(workId, work.mode);
    if (work.outputPath !== null && work.outputPath.trim().length > 0) {
      await this.removeOutput(workId, work.mode, work.outputPath);
    } else if (work.status === 'failed' && work.outputPath === null) {
      await this.removeUntrackedOutput(workId, work.mode);
    }
    if (workTree !== null) {
      await deleteWorkTreeByHandle(workTree);
    }
    this.store.deleteWork(workId);
  }

  private async inspectLongAudioWorkDirectory(
    workId: string,
    mode: WorkMode,
  ): Promise<ManagedWorkTree | null> {
    if (mode !== 'audio') {
      return null;
    }
    const root = resolve(this.outputDirectory);
    const candidate = resolve(root, OUTPUT_RULES.audio.subdirectory, workId);
    assertInside(root, candidate);
    const stats = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (stats === null) {
      return null;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error('Managed work directory must be a real directory, not a symbolic link');
    }
    const realRoot = await realpath(root);
    const workRoot = await realpath(candidate);
    assertInside(realRoot, workRoot);
    const managedCandidate = resolve(
      realRoot,
      OUTPUT_RULES.audio.subdirectory,
      workId,
    );
    if (workRoot !== managedCandidate) {
      throw new Error('Managed work directory escapes its managed location');
    }

    const tree: ManagedWorkTree = { root: workRoot, files: [], directories: [] };
    const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
      const names = await readdir(directory);
      names.sort();
      for (const name of names) {
        const assetPath = resolve(directory, name);
        const relativePath = relativeDirectory === '' ? name : join(relativeDirectory, name);
        const assetStats = await lstat(assetPath);
        if (assetStats.isSymbolicLink()) {
          throw new Error('Managed work tree entries must not be symbolic links or junctions');
        }
        const realAssetPath = await realpath(assetPath);
        assertInside(workRoot, realAssetPath);
        if (realAssetPath !== assetPath) {
          throw new Error('Managed work tree entry escapes its validated parent directory');
        }
        if (assetStats.isFile()) {
          tree.files.push(relativePath);
        } else if (assetStats.isDirectory()) {
          await visit(assetPath, relativePath);
          tree.directories.push(relativePath);
        } else {
          throw new Error('Managed work tree entries must be regular files or directories');
        }
      }
    };
    await visit(workRoot, '');
    return tree;
  }

  private async removeOutput(workId: string, mode: WorkMode, filePath: string): Promise<void> {
    const root = resolve(this.outputDirectory);
    const candidate = resolve(filePath);
    assertInside(root, candidate);
    const outputRule = OUTPUT_RULES[mode];
    if (!outputRule.extensions.has(extname(candidate).toLowerCase())) {
      throw new Error(`Work output must be ${outputRule.description}`);
    }

    const directory = dirname(candidate);
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const candidates = new Map<string, boolean>([[candidate, true]]);
    for (const name of names) {
      if (!belongsToWork(name, workId) || !ASSET_EXTENSIONS.has(extname(name).toLowerCase())) {
        continue;
      }
      const assetPath = resolve(directory, name);
      if (!candidates.has(assetPath)) {
        candidates.set(assetPath, false);
      }
    }
    await this.removeCandidates(root, candidates, outputRule);
  }

  private async removeUntrackedOutput(workId: string, mode: WorkMode): Promise<void> {
    const root = resolve(this.outputDirectory);
    const outputRule = OUTPUT_RULES[mode];
    const directory = resolve(root, outputRule.subdirectory);
    assertInside(root, directory);
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const candidates = new Map<string, boolean>();
    for (const name of names) {
      if (
        !belongsToWork(name, workId) ||
        !outputRule.untrackedExtensions.has(extname(name).toLowerCase())
      ) {
        continue;
      }
      candidates.set(resolve(directory, name), false);
    }
    await this.removeCandidates(root, candidates, outputRule);
  }

  private async removeCandidates(
    root: string,
    candidates: Map<string, boolean>,
    outputRule: OutputRule,
  ): Promise<void> {
    let realRoot: string | undefined;
    const validated: string[] = [];
    for (const [assetPath, isOutput] of candidates) {
      const stats = await lstat(assetPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return null;
        }
        throw error;
      });
      if (stats === null) {
        continue;
      }
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error(
          isOutput
            ? `Work output must be a regular ${outputRule.mediaType} file`
            : 'Work output asset must be a regular file, not a symbolic link or directory',
        );
      }
      realRoot ??= await realpath(root);
      assertInside(realRoot, await realpath(assetPath));
      validated.push(assetPath);
    }

    if (validated.length === 0) {
      return;
    }
    if (this.removeFile !== undefined) {
      for (const assetPath of validated) {
        await this.removeFile(assetPath, { force: true });
      }
      return;
    }
    if (process.platform !== 'win32') {
      throw new Error(`Work output deletion is not supported on ${process.platform}`);
    }
    const deleteRoot = realRoot ?? (await realpath(root));
    await deleteFilesByHandle(validated, deleteRoot);
  }
}
