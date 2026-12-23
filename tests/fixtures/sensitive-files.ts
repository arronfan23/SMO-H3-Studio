import { extractAll } from '@electron/asar';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

export const PACKAGE_TEST_API_KEY = 'smo-package-test-key';

type ScanKind = 'external' | 'asar';

const TEST_DIRECTORY_NAMES = new Set([
  'test',
  'tests',
  '__tests__',
  'test-results',
  'playwright-report',
  '.worktrees',
  '.venv',
  '__pycache__',
]);
const DATABASE_OR_LOG_FILE = /\.(sqlite|sqlite3|db|log)$/i;
const MODEL_WEIGHT_FILE = /\.(safetensors|gguf|ckpt|pt|pth|onnx|tflite|pb|bin)$/i;
const MEDIA_FILE = /\.(mp4|webm|mov|wav|mp3|flac|ogg|m4a|aac|opus)$/i;
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|bmp|ico|svg|avif|tiff?)$/i;
const TEXT_FILE = /\.(md|txt|json|js|cjs|mjs|ts|cts|mts|map|yaml|yml|html|css|py|toml|lock|xml|csv|ini|cfg|conf|sh|bat|ps1)$/i;
const ALLOWED_IMAGES: Record<ScanKind, ReadonlySet<string>> = {
  external: new Set([
    'resources/brand/icon.ico',
    'resources/brand/icon.png',
    'resources/brand/logo-original.jpg',
  ]),
  asar: new Set(['dist/renderer/brand/icon.png']),
};

async function scanTree(
  root: string,
  kind: ScanKind,
  archivePath?: string,
): Promise<string[]> {
  const violations: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      const relativePath = relative(root, full).replaceAll('\\', '/');
      const displayPath = archivePath === undefined
        ? full
        : `${archivePath}::${relativePath}`;
      if (entry.isDirectory()) {
        if (TEST_DIRECTORY_NAMES.has(entry.name.toLowerCase())) {
          violations.push(displayPath);
        } else {
          await walk(full);
        }
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (DATABASE_OR_LOG_FILE.test(lower) || MODEL_WEIGHT_FILE.test(lower) ||
        MEDIA_FILE.test(lower)) {
        violations.push(displayPath);
      }
      if (IMAGE_FILE.test(lower) && !ALLOWED_IMAGES[kind].has(relativePath)) {
        violations.push(displayPath);
      }
      if (TEXT_FILE.test(lower)) {
        const content = await readFile(full, 'utf8');
        if (content.includes(PACKAGE_TEST_API_KEY)) {
          violations.push(`${displayPath} (contains test API key)`);
        }
      }
    }
  };
  await walk(root);
  return violations;
}

export async function scanSensitiveFiles(root: string): Promise<string[]> {
  return scanTree(root, 'external');
}

export async function scanSensitiveAsar(archivePath: string): Promise<string[]> {
  const extractedDirectory = await mkdtemp(join(tmpdir(), 'smo-asar-sensitive-'));
  try {
    extractAll(archivePath, extractedDirectory);
    return await scanTree(extractedDirectory, 'asar', archivePath);
  } finally {
    await rm(extractedDirectory, { recursive: true, force: true });
  }
}
