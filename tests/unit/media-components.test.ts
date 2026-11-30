// @vitest-environment node

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import rawManifest from '../../resources/environment/media-components.json';
import {
  downloadFile as realDownloadFile,
  type DownloadFileOptions,
} from '../../src/main/download';
import {
  MediaComponentService,
  parseMediaComponentManifest,
} from '../../src/main/media-components';
import type {
  MediaComponentFile,
  MediaComponentManifest,
  MediaComponentState,
} from '../../src/shared/media-components';
import type { ImageRuntimeInspection } from '../../src/main/environment-setup';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

type Fetch = typeof globalThis.fetch;
type DownloadFile = typeof realDownloadFile;
type RequestHandler = (request: IncomingMessage, response: ServerResponse) => void;
type EditableManifest = any;

const INDEX_TTS_REPOSITORY = 'IndexTeam/IndexTTS-2.5';
const W2V_BERT_REPOSITORY = 'facebook/w2v-bert-2.0';
const CAMPPLUS_REPOSITORY = 'funasr/campplus';
const BIGVGAN_REPOSITORY = 'nvidia/bigvgan_v2_22khz_80band_256x';
const SPEECH_MODEL_REPOSITORIES = [
  INDEX_TTS_REPOSITORY,
  W2V_BERT_REPOSITORY,
  CAMPPLUS_REPOSITORY,
  BIGVGAN_REPOSITORY,
] as const;
const FIRST_REPOSITORY = INDEX_TTS_REPOSITORY;
const SECOND_REPOSITORY = W2V_BERT_REPOSITORY;
const IMAGE_REPOSITORY = 'Comfy-Org/Qwen-Image-2.1';
const IMAGE_MODEL_PATHS = [
  'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
  'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
  'vae/qwen_image_2.1_vae_bf16.safetensors',
] as const;
const UV_REPOSITORY = 'astral-sh/uv';
const UV_VERSION = '0.11.13';
const UV_ASSET_NAME = 'uv-x86_64-pc-windows-msvc.zip';
const [testCertificate, testPrivateKey] = await Promise.all([
  readFile(new URL('../fixtures/localhost-test-cert.pem', import.meta.url), 'utf8'),
  readFile(new URL('../fixtures/localhost-test-key.pem', import.meta.url), 'utf8'),
]);
const testTlsDispatcher = new Agent({ connect: { ca: testCertificate } });

let directory: string;
let dataDirectory: string;
let server: Server;
let localOrigin: string;
let handler: RequestHandler;
let requests: Array<{ path: string; range?: string }>;
let payloads: Record<string, Buffer>;

const firstData = Buffer.from('first verified speech component payload');
const secondData = Buffer.from('second verified speech component payload, resumed');

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function serveBuffer(data: Buffer): RequestHandler {
  return (request, response) => {
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (!match) {
        response.writeHead(400);
        response.end();
        return;
      }
      const start = Number(match[1]);
      response.writeHead(206, {
        'Content-Length': data.length - start,
        'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
      });
      response.end(data.subarray(start));
      return;
    }
    response.writeHead(200, { 'Content-Length': data.length });
    response.end(data);
  };
}

function makeFile(
  path: string,
  data: Buffer,
  source = FIRST_REPOSITORY,
): MediaComponentFile {
  return {
    url: `${localOrigin}/${path}`,
    path,
    size: data.length,
    sha256: sha256(data),
    source,
  };
}

function revisionsFor(...sources: string[]): Record<string, string> {
  return Object.fromEntries(
    sources.map((source) => [source, sha256(`revision:${source}`).slice(0, 40)]),
  );
}

function makeManifest(): EditableManifest {
  const files = [
    makeFile('CustomVoice/config.json', firstData),
    makeFile('Base/tokenizer.txt', secondData, SECOND_REPOSITORY),
  ];
  return {
    version: 1,
    components: {
      speech: {
        id: 'speech',
        revisions: revisionsFor(FIRST_REPOSITORY, SECOND_REPOSITORY),
        files,
        totalBytes: files.reduce((total, file) => total + file.size, 0),
      },
    },
  };
}

function makeService(
  manifest: unknown = makeManifest(),
  downloadFile?: DownloadFile,
  options: {
    modelDirectory?: string | (() => string);
    inspectImageRuntime?: () => Promise<ImageRuntimeInspection>;
  } = {},
): { service: MediaComponentService; download: ReturnType<typeof vi.fn> } {
  const download = vi.fn<DownloadFile>(async (options: DownloadFileOptions) =>
    (downloadFile ?? realDownloadFile)({
      ...options,
      fetch: transport,
    }),
  );
  const service = new MediaComponentService({
    dataDirectory,
    manifest,
    downloadFile: download,
    downloadRetryDelay: async () => undefined,
    modelDirectory: options.modelDirectory,
    inspectImageRuntime:
      options.inspectImageRuntime ??
      (async () => ({ missingNodes: [], error: null })),
  });
  return { service, download };
}

function destination(path: string, id = 'speech'): string {
  return join(dataDirectory, 'components', id, 'models', ...path.split('/'));
}

async function writeSpeechFiles(manifest: EditableManifest): Promise<void> {
  for (const file of manifest.components.speech.files as MediaComponentFile[]) {
    const path = destination(file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.path === 'CustomVoice/config.json' ? firstData : secondData);
  }
}

function addImageComponent(manifest: EditableManifest): void {
  manifest.components.image = {
    id: 'image',
    target: 'comfy-models',
    revisions: revisionsFor(SECOND_REPOSITORY),
    files: [makeFile(IMAGE_MODEL_PATHS[0], secondData, SECOND_REPOSITORY)],
    totalBytes: secondData.length,
  };
}

async function writeImageFile(modelDirectory: string): Promise<void> {
  const path = join(dirname(modelDirectory), ...IMAGE_MODEL_PATHS[0].split('/'));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, secondData);
}

const transport: Fetch = (input, init) => {
  const original = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (original.protocol !== 'https:' || original.hostname !== '127.0.0.1') {
    throw new Error('Test transport received an unexpected URL');
  }
  return undiciFetch(original, {
    ...init,
    dispatcher: testTlsDispatcher,
  } as Parameters<typeof undiciFetch>[1]) as unknown as ReturnType<Fetch>;
};

afterAll(async () => {
  await testTlsDispatcher.close();
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'smo-media-components-'));
  dataDirectory = join(directory, 'data');
  requests = [];
  payloads = {
    '/CustomVoice/config.json': firstData,
    '/Base/tokenizer.txt': secondData,
    '/Image/config.json': secondData,
  };
  handler = (request, response) => {
    const payload = payloads[request.url ?? ''];
    if (!payload) {
      response.writeHead(404);
      response.end();
      return;
    }
    serveBuffer(payload)(request, response);
  };
  server = createServer(
    { key: testPrivateKey, cert: testCertificate },
    (request, response) => {
      requests.push({ path: request.url ?? '', range: request.headers.range });
      handler(request, response);
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server port');
  localOrigin = `https://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await rm(directory, { recursive: true, force: true });
});

describe('media component manifest', () => {
  test('parses speech and image manifests with only the standard image models', () => {
    const manifest = parseMediaComponentManifest(rawManifest);
    const files = manifest.components.speech?.files ?? [];
    const revisions = manifest.components.speech?.revisions ?? {};
    const image = manifest.components.image;

    expect(manifest.version).toBe(1);
    expect(files.length).toBeGreaterThan(0);
    expect(manifest.components.speech).toMatchObject({ target: 'component' });
    expect(image).toMatchObject({
      id: 'image',
      target: 'comfy-models',
      revisions: { [IMAGE_REPOSITORY]: expect.stringMatching(/^[a-f0-9]{40}$/) },
    });
    expect(image?.files.map((file) => file.path)).toEqual(IMAGE_MODEL_PATHS);
    expect(image?.files.every((file) => file.source === IMAGE_REPOSITORY)).toBe(true);
    expect(image?.files.every((file) => file.sha256.match(/^[a-f0-9]{64}$/))).toBe(true);
    expect(image?.files.some((file) => /prompt|enhancer/i.test(file.path))).toBe(false);
    expect(image?.totalBytes).toBe(
      image?.files.reduce((total, file) => total + file.size, 0),
    );
    expect(new Set(files.map((file) => file.source))).toEqual(
      new Set([...SPEECH_MODEL_REPOSITORIES, UV_REPOSITORY]),
    );
    expect(Object.keys(revisions).sort()).toEqual(
      [...SPEECH_MODEL_REPOSITORIES, UV_REPOSITORY].sort(),
    );
    expect(files.map((file) => file.path)).toEqual(expect.arrayContaining([
      'IndexTTS-2.5/codec.pth',
      'IndexTTS-2.5/multilingual_zh_ja_yue_char_del.tiktoken',
      'IndexTTS-2.5/hf_cache/w2v-bert-2.0/model.safetensors',
      'IndexTTS-2.5/hf_cache/campplus_cn_common.bin',
      'IndexTTS-2.5/hf_cache/bigvgan/bigvgan_generator.pt',
    ]));
    for (const revision of Object.values(revisions)) {
      expect(revision).toMatch(/^[a-f0-9]{40}$/);
    }
    expect(
      files.reduce((total, file) => total + file.size, 0),
    ).toBe(manifest.components.speech?.totalBytes);
    for (const file of files) {
      if (file.source === UV_REPOSITORY) {
        expect(file.url).toBe(
          `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${UV_ASSET_NAME}`,
        );
      } else {
        expect(file.url).toMatch(/^https:\/\/huggingface\.co\//);
        expect(file.url).toContain(`/resolve/${revisions[file.source]}/`);
      }
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(file.path).not.toMatch(/README|\.gguf$|\.(?:png|jpe?g|webp|gif)$/i);
    }
  });

  test.each([
    ['plain HTTP', 'http://huggingface.co/model'],
    ['invalid URL', 'not a URL'],
    ['URL credentials', 'https://user:secret@huggingface.co/model'],
  ])('rejects %s', (_label, url) => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].url = url;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/https|url|credential/i);
  });

  test('rejects duplicate paths, including Windows casing differences', () => {
    for (const path of [
      'CustomVoice/config.json',
      'CUSTOMVOICE/CONFIG.JSON',
    ]) {
      const manifest = makeManifest();
      manifest.components.speech.files[1].path = path;

      expect(() => parseMediaComponentManifest(manifest)).toThrow(/duplicate/i);
    }
  });

  test.each([
    ['a', 'a/b'],
    ['a/b', 'a'],
    ['a', 'a.part'],
    ['a', 'a.part.chunks.json'],
    ['a', 'a.part.source'],
    ['A', 'a.PART'],
  ])('rejects file and temporary-path collisions: %j and %j', (first, second) => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].path = first;
    manifest.components.speech.files[1].path = second;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/collision/i);
  });

  test.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])('rejects invalid file size %s', (size) => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].size = size;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/size|integer/i);
  });

  test('rejects a component byte total above the safe integer range', () => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].size = Number.MAX_SAFE_INTEGER;
    manifest.components.speech.files[1].size = Number.MAX_SAFE_INTEGER;
    manifest.components.speech.totalBytes = Number.MAX_SAFE_INTEGER;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/total|safe integer/i);
  });

  test.each(['', 'a'.repeat(63), 'g'.repeat(64), 'a'.repeat(65), 'A'.repeat(64)])(
    'rejects invalid SHA256 %s',
    (sha256) => {
      const manifest = makeManifest();
      manifest.components.speech.files[0].sha256 = sha256;

      expect(() => parseMediaComponentManifest(manifest)).toThrow(/sha256/i);
    },
  );

  test.each([
    '/absolute/model.safetensors',
    'C:/absolute/model.safetensors',
    'C:\\absolute\\model.safetensors',
    'C:drive-relative.safetensors',
    '\\\\server\\share\\model.safetensors',
    '../escape.safetensors',
    '..\\escape.safetensors',
    'models/../../escape.safetensors',
    'models/./model.safetensors',
    'models\\model.safetensors',
    'models/model.safetensors:stream',
    'models/file.',
    'models /file.safetensors',
    'CON',
    'models/NUL.txt',
  ])('rejects unsafe relative path %j', (path) => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].path = path;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/path|traversal/i);
  });

  test('rejects a declared total that differs from the file sizes', () => {
    const manifest = makeManifest();
    manifest.components.speech.totalBytes += 1;

    expect(() => parseMediaComponentManifest(manifest)).toThrow(/total|size/i);
  });
});

describe('MediaComponentService', () => {
  test('restores a complete speech component after restart without downloading', async () => {
    const manifest = makeManifest();
    await writeSpeechFiles(manifest);
    const { service, download } = makeService(manifest);

    await expect(service.restore('speech')).resolves.toEqual({
      id: 'speech',
      status: 'ready',
      downloadedBytes: firstData.length + secondData.length,
      totalBytes: firstData.length + secondData.length,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(download).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  test('restores image files from the current model directory and inspects once', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    const inspectImageRuntime = vi.fn(async () => ({ missingNodes: [], error: null }));
    const { service, download } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime,
    });

    await expect(service.restore('image')).resolves.toMatchObject({
      status: 'ready',
      downloadedBytes: secondData.length,
      totalBytes: secondData.length,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(service.getState('image').status).toBe('ready');
    expect(service.getState('image').status).toBe('ready');
    expect(inspectImageRuntime).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
  });

  test('reports missing when a restored file is absent and can be retried explicitly', async () => {
    const manifest = makeManifest();
    const { service, download } = makeService(manifest);

    await expect(service.restore('speech')).resolves.toMatchObject({
      status: 'missing',
      downloadedBytes: 0,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(download).not.toHaveBeenCalled();

    await writeSpeechFiles(manifest);
    await expect(service.restore('speech')).resolves.toMatchObject({ status: 'ready' });
    expect(download).not.toHaveBeenCalled();
  });

  test('reports missing instead of downloading when a restored file size changes', async () => {
    const manifest = makeManifest();
    await writeSpeechFiles(manifest);
    await writeFile(destination('CustomVoice/config.json'), firstData.subarray(1));
    const { service, download } = makeService(manifest);

    await expect(service.restore('speech')).resolves.toMatchObject({
      status: 'missing',
      downloadedBytes: 0,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(download).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  test('fails image restoration when required Qwen nodes are missing', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    const { service, download } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime: async () => ({
        missingNodes: ['QwenImage2_1Loader'],
        error: 'Qwen Image 2.1 节点未安装',
      }),
    });

    await expect(service.restore('image')).resolves.toMatchObject({
      status: 'failed',
      error: 'Qwen Image 2.1 节点未安装',
      currentFile: null,
      active: false,
    });
    expect(download).not.toHaveBeenCalled();
  });

  test('exposes checking synchronously and deduplicates concurrent restores', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    let finishInspection!: (inspection: ImageRuntimeInspection) => void;
    const inspection = new Promise<ImageRuntimeInspection>((resolve) => {
      finishInspection = resolve;
    });
    const inspectImageRuntime = vi.fn(() => inspection);
    const { service } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime,
    });

    const restoring = service.restore('image');
    expect(service.getState('image')).toMatchObject({
      status: 'checking',
      downloadedBytes: 0,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(service.restore('image')).toBe(restoring);
    expect(service.getState('image').status).toBe('checking');
    await vi.waitFor(() => expect(inspectImageRuntime).toHaveBeenCalledTimes(1));
    expect(inspectImageRuntime).toHaveBeenCalledTimes(1);

    finishInspection({ missingNodes: [], error: null });
    await expect(restoring).resolves.toMatchObject({ status: 'ready', active: false });
    expect(inspectImageRuntime).toHaveBeenCalledTimes(1);
  });

  test('keeps failed snapshots stable across getState calls and retries only through restore', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    const inspectImageRuntime = vi.fn(async () => ({
      missingNodes: ['QwenImage2_1Loader'],
      error: 'Qwen Image 2.1 节点未安装',
    }));
    const { service } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime,
    });

    await expect(service.restore('image')).resolves.toMatchObject({ status: 'failed' });
    const retry = vi.spyOn(service, 'restore');
    const snapshots = [
      service.getState('image'),
      service.getState('image'),
      service.getState('image'),
    ];
    expect(snapshots).toEqual([
      expect.objectContaining({ status: 'failed', error: 'Qwen Image 2.1 节点未安装' }),
      expect.objectContaining({ status: 'failed', error: 'Qwen Image 2.1 节点未安装' }),
      expect.objectContaining({ status: 'failed', error: 'Qwen Image 2.1 节点未安装' }),
    ]);
    expect(retry).not.toHaveBeenCalled();
    expect(inspectImageRuntime).toHaveBeenCalledTimes(1);

    await expect(service.restore('image')).resolves.toMatchObject({ status: 'failed' });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(inspectImageRuntime).toHaveBeenCalledTimes(2);
    expect(service.getState('image').status).toBe('failed');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test('does not let an early missing stat result overwrite a newer install', async () => {
    const manifest = makeManifest();
    const statStarted = deferred<void>();
    const releaseStat = deferred<void>();
    const downloadStarted = deferred<void>();
    const releaseDownload = deferred<void>();
    const statMock = vi.mocked(stat);
    statMock.mockClear();
    const realStat = statMock.getMockImplementation()!;
    statMock.mockImplementationOnce(async (path) => {
      statStarted.resolve();
      await releaseStat.promise;
      return realStat(path);
    });
    const download = vi.fn<DownloadFile>(async (options) => {
      downloadStarted.resolve();
      await releaseDownload.promise;
      return realDownloadFile({ ...options, fetch: transport });
    });
    const { service } = makeService(manifest, download);

    const restoring = service.restore('speech');
    const staleRestore = expect(restoring).rejects.toThrow(/abort|cancel/i);
    await statStarted.promise;
    const installing = service.install('speech');
    await downloadStarted.promise;
    releaseStat.resolve();
    try {
      await staleRestore;
      expect(service.getState('speech')).toMatchObject({
        status: 'installing',
        active: true,
      });
    } finally {
      releaseDownload.resolve();
      await installing;
    }
    expect(service.getState('speech')).toMatchObject({ status: 'ready', active: false });
  });

  test('rechecks restoration currency after runtime inspection before writing ready', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    const inspection = deferred<ImageRuntimeInspection>();
    const inspectImageRuntime = vi.fn(() => inspection.promise);
    const { service } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime,
    });

    const restoring = service.restore('image');
    const staleRestore = expect(restoring).rejects.toThrow(/abort|cancel/i);
    await vi.waitFor(() => expect(inspectImageRuntime).toHaveBeenCalledTimes(1));
    const cancelledAfterInspection = inspection.promise.then(() => {
      service.cancel('image');
    });
    inspection.resolve({ missingNodes: [], error: null });
    await cancelledAfterInspection;

    await staleRestore;
    expect(service.getState('image')).toMatchObject({
      status: 'missing',
      error: null,
      active: false,
    });
  });

  test('does not let an older restoration overwrite a newer install', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeImageFile(modelDirectory);
    let finishRestoreInspection!: (inspection: ImageRuntimeInspection) => void;
    const restoreInspection = new Promise<ImageRuntimeInspection>((resolve) => {
      finishRestoreInspection = resolve;
    });
    const inspectImageRuntime = vi
      .fn<() => Promise<ImageRuntimeInspection>>()
      .mockImplementationOnce(() => restoreInspection)
      .mockResolvedValue({ missingNodes: [], error: null });
    const { service } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime,
    });

    const restoring = service.restore('image');
    const staleRestore = expect(restoring).rejects.toThrow(/abort|cancel/i);
    await vi.waitFor(() => expect(inspectImageRuntime).toHaveBeenCalledTimes(1));
    const installing = service.install('image');
    await expect(installing).resolves.toMatchObject({ status: 'ready', active: false });

    finishRestoreInspection({ missingNodes: [], error: null });
    await staleRestore;
    expect(service.getState('image')).toMatchObject({ status: 'ready', active: false });
  });

  test('keeps a failed restoration independent from the other component', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const manifest = makeManifest();
    addImageComponent(manifest);
    await writeSpeechFiles(manifest);
    await writeImageFile(modelDirectory);
    const { service, download } = makeService(manifest, undefined, {
      modelDirectory,
      inspectImageRuntime: async () => ({
        missingNodes: ['QwenImage2_1Loader'],
        error: 'Qwen Image 2.1 节点未安装',
      }),
    });

    const [speech, image] = await Promise.all([
      service.restore('speech'),
      service.restore('image'),
    ]);

    expect(speech).toMatchObject({ status: 'ready', active: false });
    expect(image).toMatchObject({ status: 'failed', active: false });
    expect(service.getState('speech').status).toBe('ready');
    expect(download).not.toHaveBeenCalled();
  });

  test('installs image files beneath the current ComfyUI model root', async () => {
    const modelDirectory = join(directory, 'current-environment', 'models', 'diffusion_models');
    const imagePath = IMAGE_MODEL_PATHS[0];
    payloads[`/${imagePath}`] = secondData;
    const manifest = makeManifest();
    manifest.components.image = {
      id: 'image',
      target: 'comfy-models',
      revisions: revisionsFor(SECOND_REPOSITORY),
      files: [makeFile(imagePath, secondData, SECOND_REPOSITORY)],
      totalBytes: secondData.length,
    };
    const { service, download } = makeService(manifest, undefined, { modelDirectory });

    await service.install('image');

    const imageDestination = join(
      dirname(modelDirectory),
      ...imagePath.split('/'),
    );
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({ destination: imageDestination }),
    );
    expect(await readFile(imageDestination)).toEqual(secondData);
    expect(await exists(destination(imagePath, 'image'))).toBe(false);

    await service.install('speech');
    expect(await readFile(destination('CustomVoice/config.json'))).toEqual(firstData);
  });

  test('rejects an image model directory that is not diffusion_models before writing', async () => {
    const manifest = makeManifest();
    manifest.components.image = {
      id: 'image',
      target: 'comfy-models',
      revisions: revisionsFor(SECOND_REPOSITORY),
      files: [makeFile(IMAGE_MODEL_PATHS[0], secondData, SECOND_REPOSITORY)],
      totalBytes: secondData.length,
    };
    const { service, download } = makeService(manifest, undefined, {
      modelDirectory: join(directory, 'current-environment', 'models'),
    });

    await expect(service.install('image')).rejects.toThrow(/diffusion_models/i);
    expect(download).not.toHaveBeenCalled();
  });

  test('pins one image model root for two files when the environment switches during install', async () => {
    const firstModelDirectory = join(directory, 'environment-a', 'models', 'diffusion_models');
    const secondModelDirectory = join(directory, 'environment-b', 'models', 'diffusion_models');
    let currentModelDirectory = firstModelDirectory;
    const files = IMAGE_MODEL_PATHS.slice(0, 2).map((path, index) => {
      const data = index === 0 ? firstData : secondData;
      payloads[`/${path}`] = data;
      return makeFile(path, data, SECOND_REPOSITORY);
    });
    const manifest = makeManifest();
    manifest.components.image = {
      id: 'image',
      target: 'comfy-models',
      revisions: revisionsFor(SECOND_REPOSITORY),
      files,
      totalBytes: firstData.length + secondData.length,
    };
    const destinations: string[] = [];
    const download = vi.fn<DownloadFile>(async (options) => {
      destinations.push(options.destination);
      const receipt = await realDownloadFile({ ...options, fetch: transport });
      if (destinations.length === 1) currentModelDirectory = secondModelDirectory;
      return receipt;
    });
    const { service } = makeService(manifest, download, {
      modelDirectory: () => currentModelDirectory,
    });

    const state = await service.install('image');

    expect(destinations).toEqual(
      files.map((file) =>
        join(dirname(firstModelDirectory), ...file.path.split('/')),
      ),
    );
    expect(state.status).toBe('missing');
    currentModelDirectory = firstModelDirectory;
    expect(service.getState('image').status).toBe('missing');
  });

  test('invalidates image ready after model root changes without affecting speech', async () => {
    const firstModelDirectory = join(directory, 'environment-a', 'models', 'diffusion_models');
    const secondModelDirectory = join(directory, 'environment-b', 'models', 'diffusion_models');
    let currentModelDirectory = firstModelDirectory;
    const imagePath = IMAGE_MODEL_PATHS[0];
    payloads[`/${imagePath}`] = secondData;
    const manifest = makeManifest();
    manifest.components.image = {
      id: 'image',
      target: 'comfy-models',
      revisions: revisionsFor(SECOND_REPOSITORY),
      files: [makeFile(imagePath, secondData, SECOND_REPOSITORY)],
      totalBytes: secondData.length,
    };
    const { service } = makeService(manifest, undefined, {
      modelDirectory: () => currentModelDirectory,
    });

    await expect(service.install('image')).resolves.toMatchObject({ status: 'ready' });
    await expect(service.install('speech')).resolves.toMatchObject({ status: 'ready' });

    currentModelDirectory = secondModelDirectory;
    expect(service.getState('image')).toMatchObject({
      status: 'missing',
      downloadedBytes: 0,
      active: false,
    });
    expect(service.getState('speech').status).toBe('ready');

    currentModelDirectory = firstModelDirectory;
    expect(service.getState('image').status).toBe('missing');
    expect(service.getState('speech').status).toBe('ready');

    await expect(service.install('image')).resolves.toMatchObject({ status: 'ready' });
    currentModelDirectory = secondModelDirectory;
    expect(service.getState('image').status).toBe('missing');
    currentModelDirectory = firstModelDirectory;
    expect(service.getState('image').status).toBe('missing');
    expect(service.getState('speech').status).toBe('ready');
  });

  test('falls back from the Hugging Face mirror without changing verified downloads', async () => {
    const manifest = makeManifest();
    const originalUrl =
      'https://huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/config.yaml?download=true';
    const mirrorUrl =
      'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/config.yaml?download=true';
    const nonHuggingFaceUrl = 'https://models.test/image/config.json?original=true';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    manifest.components.image = {
      id: 'image',
      revisions: revisionsFor(SECOND_REPOSITORY),
      files: [
        {
          ...makeFile('Image/config.json', secondData, SECOND_REPOSITORY),
          url: nonHuggingFaceUrl,
        },
      ],
      totalBytes: secondData.length,
    };
    const observedBytes: number[] = [];
    let service: MediaComponentService;
    const download = vi.fn<DownloadFile>(async (options) => {
      const isSpeech = options.destination === destination(speechFile.path);
      const report = (downloadedBytes: number) => {
        options.onProgress?.({
          downloadedBytes,
          totalBytes: options.expectedSize,
          path: options.destination,
        });
        if (isSpeech) observedBytes.push(service.getState('speech').downloadedBytes);
      };
      if (options.url === mirrorUrl) {
        report(4);
        throw new Error('mirror connect timeout');
      }
      report(1);
      report(options.expectedSize);
      return {
        resumed: false,
        bytes: options.expectedSize,
        sha256: options.expectedSha256,
      };
    });
    ({ service } = makeService(manifest, download));

    await Promise.all([service.install('speech'), service.install('image')]);

    const calls = download.mock.calls.map(([options]) => options);
    const speechCalls = calls.filter(
      (options) => options.destination === destination(speechFile.path),
    );
    const imageCalls = calls.filter(
      (options) => options.destination === destination('Image/config.json', 'image'),
    );
    expect(speechCalls.map((options) => options.url)).toEqual([mirrorUrl, originalUrl]);
    expect(speechCalls).toHaveLength(2);
    for (const options of speechCalls) {
      expect(options).toMatchObject({
        destination: destination(speechFile.path),
        expectedSize: speechFile.size,
        expectedSha256: speechFile.sha256,
      });
    }
    expect(imageCalls).toHaveLength(1);
    expect(imageCalls[0]).toMatchObject({
      url: nonHuggingFaceUrl,
      destination: destination('Image/config.json', 'image'),
      expectedSize: secondData.length,
    });
    expect(observedBytes.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < observedBytes.length; index += 1) {
      expect(observedBytes[index]).toBeGreaterThanOrEqual(observedBytes[index - 1]);
    }
    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: speechFile.size,
      active: false,
    });
    expect(service.getState('image')).toMatchObject({
      status: 'ready',
      downloadedBytes: secondData.length,
      active: false,
    });
  });

  test('falls back from a failed GitHub download to the runtime mirror with identical verification inputs', async () => {
    const manifest = makeManifest();
    const originalUrl =
      'https://github.com/astral-sh/uv/releases/download/0.11.13/uv-x86_64-pc-windows-msvc.zip';
    const mirrorUrl = `https://ghproxy.net/${originalUrl}`;
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const download = vi.fn<DownloadFile>(async (options) => {
      if (options.url === originalUrl) throw new Error('GitHub connection failed');
      return {
        resumed: false,
        bytes: options.expectedSize,
        sha256: options.expectedSha256,
      };
    });
    const { service } = makeService(manifest, download);

    await service.install('speech');

    expect(download.mock.calls.map(([options]) => options.url)).toEqual([
      originalUrl,
      mirrorUrl,
    ]);
    for (const [options] of download.mock.calls) {
      expect(options).toMatchObject({
        destination: destination(speechFile.path),
        expectedSize: speechFile.size,
        expectedSha256: speechFile.sha256,
      });
    }
    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: speechFile.size,
      active: false,
    });
  });

  test('discards mirror partial files before falling back to the official source', async () => {
    const manifest = makeManifest();
    const originalUrl = 'https://huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const mirrorUrl = 'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const mirrorPath = '/hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const officialPath = '/huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const fileDestination = destination(speechFile.path);
    await mkdir(dirname(fileDestination), { recursive: true });
    await writeFile(`${fileDestination}.part.chunks.json`, 'stale mirror ledger');
    await writeFile(`${fileDestination}.part.chunks.json.tmp`, 'stale mirror ledger tmp');
    await writeFile(`${fileDestination}.part.source`, mirrorUrl);
    const observedBytes: number[] = [];
    let service: MediaComponentService;
    const download = vi.fn<DownloadFile>(async (options) => {
      const source = new URL(options.url);
      return realDownloadFile({
        ...options,
        url: `${localOrigin}/${source.hostname}${source.pathname}`,
        fetch: transport,
        onProgress: (progress) => {
          options.onProgress?.(progress);
          observedBytes.push(service.getState('speech').downloadedBytes);
        },
      });
    });
    ({ service } = makeService(manifest, download));
    handler = (request, response) => {
      if (request.url === mirrorPath) {
        response.writeHead(200, { 'Content-Length': speechFile.size });
        response.write(Buffer.from('WRONG'), () => {
          setTimeout(() => response.destroy(), 25);
        });
        return;
      }
      if (request.url === officialPath) {
        serveBuffer(firstData)(request, response);
        return;
      }
      response.writeHead(404);
      response.end();
    };

    await service.install('speech');

    expect(download.mock.calls.map(([options]) => options.url)).toEqual([
      mirrorUrl,
      mirrorUrl,
      mirrorUrl,
      mirrorUrl,
      mirrorUrl,
      mirrorUrl,
      originalUrl,
    ]);
    expect(requests).toEqual([
      { path: mirrorPath, range: undefined },
      { path: mirrorPath, range: 'bytes=5-' },
      { path: mirrorPath, range: 'bytes=5-' },
      { path: mirrorPath, range: 'bytes=5-' },
      { path: mirrorPath, range: 'bytes=5-' },
      { path: mirrorPath, range: 'bytes=5-' },
      { path: officialPath, range: undefined },
    ]);
    const installed = await readFile(fileDestination);
    expect(installed).toEqual(firstData);
    expect(sha256(installed)).toBe(speechFile.sha256);
    for (const suffix of [
      '.part',
      '.part.chunks.json',
      '.part.chunks.json.tmp',
      '.part.source',
    ]) {
      expect(await exists(`${fileDestination}${suffix}`)).toBe(false);
    }
    expect(observedBytes.length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < observedBytes.length; index += 1) {
      expect(observedBytes[index]).toBeGreaterThanOrEqual(observedBytes[index - 1]);
    }
    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: speechFile.size,
      active: false,
    });
  });

  test('resumes the interrupted fallback source on the next install without mixing sources', async () => {
    const manifest = makeManifest();
    const originalUrl =
      'https://github.com/astral-sh/uv/releases/download/0.11.13/uv-x86_64-pc-windows-msvc.zip';
    const officialPath =
      '/github.com/astral-sh/uv/releases/download/0.11.13/uv-x86_64-pc-windows-msvc.zip';
    const mirrorPath =
      '/ghproxy.net/https://github.com/astral-sh/uv/releases/download/0.11.13/uv-x86_64-pc-windows-msvc.zip';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const fileDestination = destination(speechFile.path);
    let officialShouldFail = true;
    const download = vi.fn<DownloadFile>(async (options) => {
      const source = new URL(options.url);
      return realDownloadFile({
        ...options,
        url: `${localOrigin}/${source.hostname}${source.pathname}`,
        fetch: transport,
      });
    });
    const { service } = makeService(manifest, download);
    handler = (request, response) => {
      if (request.url === officialPath) {
        if (officialShouldFail) {
          response.writeHead(503);
          response.end('official unavailable');
        } else {
          serveBuffer(firstData)(request, response);
        }
        return;
      }
      if (request.url === mirrorPath) {
        if (officialShouldFail) {
          response.writeHead(200, { 'Content-Length': speechFile.size });
          response.write(firstData.subarray(0, 5), () => {
            setTimeout(() => response.destroy(), 25);
          });
        } else {
          serveBuffer(firstData)(request, response);
        }
        return;
      }
      response.writeHead(404);
      response.end();
    };

    await expect(service.install('speech')).rejects.toThrow();
    expect(await readFile(`${fileDestination}.part`)).toEqual(firstData.subarray(0, 5));

    requests = [];
    officialShouldFail = false;
    await service.install('speech');

    expect(requests).toEqual([{ path: mirrorPath, range: 'bytes=5-' }]);
    expect(await readFile(fileDestination)).toEqual(firstData);
    expect(sha256(await readFile(fileDestination))).toBe(speechFile.sha256);
    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: speechFile.size,
      active: false,
    });
    for (const suffix of [
      '.part',
      '.part.chunks.json',
      '.part.chunks.json.tmp',
      '.part.source',
    ]) {
      expect(await exists(`${fileDestination}${suffix}`)).toBe(false);
    }
  });

  test('resumes a same-source network partial on the next install', async () => {
    const manifest = makeManifest();
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const fileDestination = destination(speechFile.path);
    const prefix = firstData.subarray(0, 8);
    let shouldFail = true;
    const { service } = makeService(manifest);
    handler = (request, response) => {
      if (!shouldFail) {
        serveBuffer(firstData)(request, response);
        return;
      }
      response.writeHead(200, { 'Content-Length': speechFile.size });
      response.write(prefix, () => {
        setTimeout(() => response.destroy(), 25);
      });
    };

    await expect(service.install('speech')).rejects.toThrow();
    expect(await readFile(`${fileDestination}.part`)).toEqual(prefix);

    requests = [];
    shouldFail = false;
    await service.install('speech');

    expect(requests).toEqual([
      { path: `/${speechFile.path}`, range: `bytes=${prefix.length}-` },
    ]);
    expect(await readFile(fileDestination)).toEqual(firstData);
    expect(service.getState('speech')).toMatchObject({ status: 'ready', active: false });
    expect(await exists(`${fileDestination}.part.source`)).toBe(false);
  });

  test('automatically resumes a network interruption before trying another source', async () => {
    const manifest = makeManifest();
    const originalUrl = 'https://huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const mirrorUrl = 'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const mirrorPath = '/hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const officialPath = '/huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const prefix = firstData.subarray(0, 8);
    let mirrorAttempts = 0;
    const download = vi.fn<DownloadFile>(async (options) => {
      const source = new URL(options.url);
      return realDownloadFile({
        ...options,
        url: `${localOrigin}/${source.hostname}${source.pathname}`,
        fetch: transport,
      });
    });
    const { service } = makeService(manifest, download);
    handler = (request, response) => {
      if (request.url === mirrorPath) {
        mirrorAttempts += 1;
        if (mirrorAttempts === 1) {
          response.writeHead(200, { 'Content-Length': speechFile.size });
          response.write(prefix, () => {
            setTimeout(() => response.destroy(), 25);
          });
        } else {
          serveBuffer(firstData)(request, response);
        }
        return;
      }
      response.writeHead(503);
      response.end('official must not be needed');
    };

    await expect(service.install('speech')).resolves.toMatchObject({
      status: 'ready',
      active: false,
    });

    expect(requests).toEqual([
      { path: mirrorPath, range: undefined },
      { path: mirrorPath, range: `bytes=${prefix.length}-` },
    ]);
    expect(requests.some((request) => request.path === officialPath)).toBe(false);
    expect(await readFile(destination(speechFile.path))).toEqual(firstData);
  });

  test('keeps resuming through repeated stalls beyond the old three-attempt limit', async () => {
    const manifest = makeManifest();
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    let attempts = 0;
    const download = vi.fn<DownloadFile>(async (options) => {
      attempts += 1;
      if (attempts < 5) {
        options.onProgress?.({
          downloadedBytes: 8,
          totalBytes: options.expectedSize,
          path: options.destination,
        });
        throw new Error('Download timed out after 120000 ms without progress');
      }
      return {
        resumed: true,
        bytes: options.expectedSize,
        sha256: options.expectedSha256,
      };
    });
    const { service } = makeService(manifest, download);

    await expect(service.install('speech')).resolves.toMatchObject({
      status: 'ready',
      active: false,
    });
    expect(attempts).toBe(5);
  });

  test('stops before the official URL when a mirror download is cancelled', async () => {
    const manifest = makeManifest();
    const originalUrl = 'https://huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const mirrorUrl = 'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const fileDestination = destination(speechFile.path);
    const retainedFiles = [
      `${fileDestination}.part`,
      `${fileDestination}.part.chunks.json`,
      `${fileDestination}.part.chunks.json.tmp`,
    ];
    await mkdir(dirname(fileDestination), { recursive: true });
    for (const [index, path] of retainedFiles.entries()) {
      await writeFile(path, `cancel retains file ${index}`);
    }
    await writeFile(`${fileDestination}.part.source`, mirrorUrl);
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const download = vi.fn<DownloadFile>(async (options) => {
      notifyStarted?.();
      return new Promise((resolve, reject) => {
        const rejectAbort = () => reject(options.signal?.reason);
        if (options.signal?.aborted) rejectAbort();
        options.signal?.addEventListener('abort', rejectAbort, { once: true });
      });
    });
    const { service } = makeService(manifest, download);

    const installing = service.install('speech');
    await started;
    service.cancel('speech');

    await expect(installing).rejects.toThrow(/cancel|abort/i);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0].url).toBe(
      'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth',
    );
    expect(service.getState('speech')).toMatchObject({
      status: 'missing',
      active: false,
      error: null,
    });
    for (const [index, path] of retainedFiles.entries()) {
      expect(await readFile(path, 'utf8')).toBe(`cancel retains file ${index}`);
    }
    expect(await readFile(`${fileDestination}.part.source`, 'utf8')).toBe(mirrorUrl);
  });

  test('stops before the GitHub mirror when the official download is cancelled', async () => {
    const manifest = makeManifest();
    const originalUrl =
      'https://github.com/astral-sh/uv/releases/download/0.11.13/uv-x86_64-pc-windows-msvc.zip';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const fileDestination = destination(speechFile.path);
    await mkdir(dirname(fileDestination), { recursive: true });
    await writeFile(fileDestination, firstData);
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const download = vi.fn<DownloadFile>(async (options) => {
      notifyStarted?.();
      return new Promise((resolve, reject) => {
        const rejectAbort = () => reject(options.signal?.reason);
        if (options.signal?.aborted) rejectAbort();
        options.signal?.addEventListener('abort', rejectAbort, { once: true });
      });
    });
    const { service } = makeService(manifest, download);

    const installing = service.install('speech');
    await started;
    service.cancel('speech');

    await expect(installing).rejects.toThrow(/cancel|abort/i);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0].url).toBe(originalUrl);
    expect(service.getState('speech')).toMatchObject({
      status: 'missing',
      active: false,
      error: null,
    });
    expect(await readFile(fileDestination)).toEqual(firstData);
    expect(await readFile(`${fileDestination}.part.source`, 'utf8')).toBe(originalUrl);
  });

  test('preserves the official source error after the mirror also fails', async () => {
    const manifest = makeManifest();
    const originalUrl = 'https://huggingface.co/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth';
    const speechFile = manifest.components.speech.files[0] as MediaComponentFile;
    speechFile.url = originalUrl;
    manifest.components.speech.files = [speechFile];
    manifest.components.speech.revisions = revisionsFor(FIRST_REPOSITORY);
    manifest.components.speech.totalBytes = speechFile.size;
    const mirrorError = new Error('mirror unavailable');
    const officialError = new Error('official source root cause');
    const download = vi.fn<DownloadFile>(async (options) => {
      throw new URL(options.url).hostname === 'hf-mirror.com'
        ? mirrorError
        : officialError;
    });
    const { service } = makeService(manifest, download);

    let rejection: unknown;
    try {
      await service.install('speech');
    } catch (error) {
      rejection = error;
    }

    expect(download.mock.calls.map(([options]) => options.url)).toEqual([
      'https://hf-mirror.com/IndexTeam/IndexTTS-2.5/resolve/main/gpt.pth',
      originalUrl,
    ]);
    expect(rejection).toMatchObject({ cause: officialError });
    expect(service.getState('speech')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining(officialError.message),
      active: false,
    });
  });

  test('installs two files with aggregate progress and verified download arguments', async () => {
    const observed: MediaComponentState[] = [];
    let service: MediaComponentService;
    const download = vi.fn<DownloadFile>(async (options) =>
      realDownloadFile({
        ...options,
        fetch: transport,
        onProgress: (progress) => {
          options.onProgress?.(progress);
          observed.push(structuredClone(service.getState('speech')));
        },
      }),
    );
    service = new MediaComponentService({
      dataDirectory,
      manifest: makeManifest(),
      downloadFile: download,
    });

    expect(service.getState('speech')).toEqual({
      id: 'speech',
      status: 'missing',
      downloadedBytes: 0,
      totalBytes: firstData.length + secondData.length,
      currentFile: null,
      error: null,
      active: false,
    });
    expect(service.getState('image')).toMatchObject({
      id: 'image',
      status: 'missing',
      totalBytes: 0,
      active: false,
    });

    await service.install('speech');

    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      active: false,
      downloadedBytes: firstData.length + secondData.length,
      currentFile: null,
      error: null,
    });
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(await readFile(destination('CustomVoice/config.json'))).toEqual(firstData);
    expect(await readFile(destination('Base/tokenizer.txt'))).toEqual(secondData);
    expect(observed.length).toBeGreaterThanOrEqual(2);
    expect(observed.at(-1)).toMatchObject({
      downloadedBytes: firstData.length + secondData.length,
      totalBytes: firstData.length + secondData.length,
      currentFile: 'Base/tokenizer.txt',
      status: 'installing',
      active: true,
    });
    for (let index = 0; index < observed.length; index += 1) {
      expect(observed[index].totalBytes).toBe(firstData.length + secondData.length);
      expect(observed[index].downloadedBytes).toBeLessThanOrEqual(
        firstData.length + secondData.length,
      );
      if (index > 0) {
        expect(observed[index].downloadedBytes).toBeGreaterThanOrEqual(
          observed[index - 1].downloadedBytes,
        );
      }
    }
  });

  test('resumes a partial file and includes its existing bytes in component progress', async () => {
    const manifest = makeManifest();
    const speechFile = manifest.components.speech.files[1] as MediaComponentFile;
    const prefix = secondData.subarray(0, 11);
    const partialPath = `${destination('Base/tokenizer.txt')}.part`;
    await mkdir(dirname(partialPath), { recursive: true });
    await writeFile(partialPath, prefix);
    await writeFile(`${partialPath}.source`, speechFile.url);
    const { service } = makeService(manifest);

    await service.install('speech');

    expect(requests).toContainEqual({
      path: '/Base/tokenizer.txt',
      range: `bytes=${prefix.length}-`,
    });
    expect(await readFile(destination('Base/tokenizer.txt'))).toEqual(secondData);
    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: firstData.length + secondData.length,
    });
  });

  test('keeps progress monotonic when a >64MiB parallel download falls back', async () => {
    const data = Buffer.alloc(64 * 1024 * 1024 + 1, 23);
    const path = 'Base/large.safetensors';
    const file = makeFile(path, data, SECOND_REPOSITORY);
    const manifest = {
      version: 1,
      components: {
        speech: {
          id: 'speech',
          revisions: revisionsFor(SECOND_REPOSITORY),
          files: [file],
          totalBytes: data.length,
        },
      },
    };
    const observed: MediaComponentState[] = [];
    let releaseParallelFallback: (() => void) | undefined;
    const parallelProgress = new Promise<void>((resolve) => {
      releaseParallelFallback = resolve;
    });
    let released = false;
    let service: MediaComponentService;
    const download = vi.fn<DownloadFile>(async (options) =>
      realDownloadFile({
        ...options,
        fetch: transport,
        onProgress: (progress) => {
          options.onProgress?.(progress);
          observed.push(structuredClone(service.getState('speech')));
          if (!released && progress.downloadedBytes > 0) {
            released = true;
            releaseParallelFallback?.();
          }
        },
      }),
    );
    service = new MediaComponentService({
      dataDirectory,
      manifest,
      downloadFile: download,
    });
    handler = (request, response) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
      if (range && Number(range[1]) === 0) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        response.writeHead(206, {
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${data.length}`,
        });
        response.end(data.subarray(start, end + 1));
        return;
      }
      if (range) {
        void parallelProgress.then(() => {
          response.writeHead(200, { 'Content-Length': '0' });
          response.end();
        });
        return;
      }
      response.writeHead(200, { 'Content-Length': data.length });
      response.end(data);
    };

    await service.install('speech');

    expect(service.getState('speech')).toMatchObject({
      status: 'ready',
      downloadedBytes: data.length,
    });
    expect(released).toBe(true);
    expect(requests.some((request) => /^bytes=0-\d+$/.test(request.range ?? ''))).toBe(
      true,
    );
    const regressions = observed.slice(1).filter(
      (state, index) =>
        state.downloadedBytes < observed[index].downloadedBytes,
    );
    expect(regressions).toEqual([]);
  }, 20_000);

  test('revalidates every installed file before returning ready', async () => {
    for (const [path, data] of [
      ['CustomVoice/config.json', firstData],
      ['Base/tokenizer.txt', secondData],
    ] as const) {
      await mkdir(dirname(destination(path)), { recursive: true });
      await writeFile(destination(path), data);
    }
    const { service, download } = makeService();

    await service.install('speech');

    expect(download).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([]);
    expect(service.getState('speech').status).toBe('ready');

    await writeFile(destination('CustomVoice/config.json'), Buffer.alloc(firstData.length));
    await service.install('speech');

    expect(download).toHaveBeenCalledTimes(4);
    expect(requests).toEqual([
      { path: '/CustomVoice/config.json', range: undefined },
    ]);
    expect(await readFile(destination('CustomVoice/config.json'))).toEqual(firstData);
  });

  test('cancels the active download and permits a later retry', async () => {
    let notifyProgress: (() => void) | undefined;
    const progressed = new Promise<void>((resolve) => {
      notifyProgress = resolve;
    });
    let service: MediaComponentService;
    const download = vi.fn<DownloadFile>(async (options) =>
      realDownloadFile({
        ...options,
        fetch: transport,
        onProgress: (progress) => {
          options.onProgress?.(progress);
          notifyProgress?.();
        },
      }),
    );
    service = new MediaComponentService({
      dataDirectory,
      manifest: makeManifest(),
      downloadFile: download,
    });
    handler = (_request, response) => {
      response.writeHead(200, { 'Content-Length': firstData.length });
      response.write(firstData.subarray(0, 8));
    };

    const installing = service.install('speech');
    await progressed;
    service.cancel('speech');

    await expect(installing).rejects.toThrow(/abort|cancel/i);
    expect(service.getState('speech')).toMatchObject({
      status: 'missing',
      active: false,
      currentFile: null,
      error: null,
    });

    handler = (request, response) => {
      const payload = payloads[request.url ?? ''];
      if (!payload) {
        response.writeHead(404);
        response.end();
        return;
      }
      serveBuffer(payload)(request, response);
    };
    const retry = service.install('speech');
    await expect(retry).resolves.toMatchObject({ status: 'ready', active: false });
  });

  test('does not mark a component ready after a SHA256 mismatch', async () => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].sha256 = '0'.repeat(64);
    const { service } = makeService(manifest);

    await expect(service.install('speech')).rejects.toThrow(/sha256|hash/i);

    expect(service.getState('speech')).toMatchObject({
      status: 'failed',
      active: false,
      currentFile: null,
      error: expect.stringMatching(/sha256|hash/i),
    });
    expect(service.getState('speech').status).not.toBe('ready');
    expect(await exists(destination('CustomVoice/config.json'))).toBe(false);
    expect(await exists(`${destination('CustomVoice/config.json')}.part`)).toBe(false);
    expect(await exists(`${destination('CustomVoice/config.json')}.part.source`)).toBe(false);
  });

  test('keeps a failed component independent from another component', async () => {
    const manifest = makeManifest();
    manifest.components.speech.files[0].sha256 = '0'.repeat(64);
    manifest.components.image = {
      id: 'image',
      revisions: revisionsFor(FIRST_REPOSITORY),
      files: [makeFile('Image/config.json', secondData)],
      totalBytes: secondData.length,
    };
    const { service } = makeService(manifest);

    const [speech, image] = await Promise.allSettled([
      service.install('speech'),
      service.install('image'),
    ]);

    expect(speech.status).toBe('rejected');
    expect(image.status).toBe('fulfilled');
    expect(service.getState('speech')).toMatchObject({ status: 'failed', active: false });
    expect(service.getState('image')).toMatchObject({ status: 'ready', active: false });
    expect(await readFile(destination('Image/config.json', 'image'))).toEqual(secondData);
  });

  test('rejects a concurrent install of the same component without cancelling its flight', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const download = vi.fn<DownloadFile>(async (options) => {
      notifyStarted?.();
      await gate;
      return realDownloadFile({ ...options, fetch: transport });
    });
    const { service } = makeService(makeManifest(), download);

    const installing = service.install('speech');
    await started;
    await expect(service.install('speech')).rejects.toThrow(/already|progress/i);
    expect(service.getState('speech')).toMatchObject({
      status: 'installing',
      active: true,
    });

    release?.();
    await expect(installing).resolves.toMatchObject({ status: 'ready', active: false });
  });

  test('retains a retryable failed state after an injected download error', async () => {
    let failures = 1;
    const download = vi.fn<DownloadFile>(async (options) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('injected download failure');
      }
      return realDownloadFile({ ...options, fetch: transport });
    });
    const { service } = makeService(makeManifest(), download);

    await expect(service.install('speech')).rejects.toThrow('injected download failure');
    expect(service.getState('speech')).toMatchObject({
      status: 'failed',
      active: false,
      error: expect.stringContaining('injected download failure'),
    });
    expect(service.getState('speech').error).toContain('CustomVoice/config.json');
    expect(service.getState('speech').error).toContain('127.0.0.1');

    await expect(service.install('speech')).resolves.toMatchObject({
      status: 'ready',
      active: false,
      error: null,
    });
  });

  test('rejects an unavailable component without creating an install flight', async () => {
    const { service, download } = makeService();

    await expect(service.install('image')).rejects.toThrow(/unavailable|manifest/i);
    expect(download).not.toHaveBeenCalled();
    expect(service.getState('image')).toMatchObject({ status: 'missing', active: false });
  });
});

describe('media component manifest generator', () => {
  const repositories: string[] = [...SPEECH_MODEL_REPOSITORIES];
  type Failure = 'type' | 'timeout' | 'body';

  async function generate(
    fetchImpl: Fetch,
    component: 'speech' | 'image' = 'speech',
    options: { metadataTimeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<MediaComponentManifest> {
    const generatorUrl = pathToFileURL(
      resolve('scripts/build-media-manifest.mjs'),
    ).href;
    const { buildMediaComponentManifest } = (await import(generatorUrl)) as {
      buildMediaComponentManifest: (options: {
        component: string;
        fetchImpl: Fetch;
        metadataTimeoutMs?: number;
        signal?: AbortSignal;
      }) => Promise<MediaComponentManifest>;
    };
    return buildMediaComponentManifest({ component, fetchImpl, ...options });
  }

  function createHarness(
    options: { failure?: Failure; hangingCancel?: boolean; status?: number } = {},
  ) {
    const revisions = Object.fromEntries(
      [...repositories, UV_REPOSITORY].map((repository) => [
        repository,
        sha256(`revision:${repository}`).slice(0, 40),
      ]),
    );
    const originalSmallFiles = new Map(
      repositories.map((repository) => [
        repository,
        Buffer.from(`{"repository":"${repository}"}`),
      ]),
    );
    const changedSmallFiles = new Map(
      repositories.map((repository) => [
        repository,
        Buffer.from(`{"repository":"${repository}","main":"changed"}`),
      ]),
    );
    const redirectedFiles = new Map<string, Buffer>();
    const requestedUrls: string[] = [];
    let mainChanged = false;
    let typeFailures = options.failure === 'type' ? 1 : 0;
    let timeoutFailures = options.failure === 'timeout' ? 1 : 0;
    let bodyFailures = options.failure === 'body' ? 1 : 0;

    const entriesFor = (repository: string, changed: boolean): unknown[] => {
      const smallFile = changed
        ? changedSmallFiles.get(repository)!
        : originalSmallFiles.get(repository)!;
      const pathsByRepository: Record<string, string[]> = {
        [INDEX_TTS_REPOSITORY]: [
          'LICENSE',
          'codec.pth',
          'config.yaml',
          'feat1.pt',
          'feat2.pt',
          'gpt.pth',
          'multilingual_zh_ja_yue_char_del.tiktoken',
          's2mel.pth',
          'wav2vec2bert_stats.pt',
          'qwen0.6bemo4-merge/generation_config.json',
          'qwen0.6bemo4-merge/model.safetensors',
        ],
        [W2V_BERT_REPOSITORY]: [
          'config.json',
          'preprocessor_config.json',
          'model.safetensors',
        ],
        [CAMPPLUS_REPOSITORY]: ['campplus_cn_common.bin'],
        [BIGVGAN_REPOSITORY]: ['config.json', 'bigvgan_generator.pt'],
      };
      const entries: unknown[] = pathsByRepository[repository].map((path) => {
        const isLfs = /\.(?:bin|model|pt|pth|safetensors)$/.test(path);
        return {
          type: 'file',
          path,
          size: isLfs ? 1024 : smallFile.length,
          ...(isLfs
            ? { lfs: { oid: sha256(`${repository}:${path}`) } }
            : {}),
        };
      });
      if (repository === INDEX_TTS_REPOSITORY) {
        entries.push(
          { type: 'file', path: 'README.md', size: 100 },
          { type: 'file', path: 'image.png', size: 100 },
          {
            type: 'file',
            path: 'duplicate.gguf',
            size: 1024,
            lfs: { oid: 'f'.repeat(64) },
          },
        );
        if (changed) {
          entries.push({
            type: 'file',
            path: 'qwen0.6bemo4-merge/new-config.json',
            size: 4,
          });
        }
      }
      return entries;
    };

    const fetchMock: Fetch = async (input) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      requestedUrls.push(url.href);
      if (
        url.href ===
        `https://api.github.com/repos/astral-sh/uv/releases/tags/${UV_VERSION}`
      ) {
        return Response.json({
          tag_name: UV_VERSION,
          assets: [
            {
              name: UV_ASSET_NAME,
              size: 23_354_520,
              digest: `sha256:${sha256('official uv archive')}`,
              browser_download_url:
                `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${UV_ASSET_NAME}`,
            },
          ],
        });
      }
      if (
        url.href ===
        `https://api.github.com/repos/astral-sh/uv/git/ref/tags/${UV_VERSION}`
      ) {
        return Response.json({ object: { sha: revisions[UV_REPOSITORY] } });
      }
      for (const repository of repositories) {
        const revision = revisions[repository];
        if (url.href === `https://huggingface.co/api/models/${repository}`) {
          return Response.json({ sha: revision });
        }
        if (
          url.href ===
            `https://huggingface.co/api/models/${repository}/tree/main?recursive=true` ||
          url.href ===
            `https://huggingface.co/api/models/${repository}/tree/${revision}?recursive=true`
        ) {
          const changed = url.pathname.endsWith('/tree/main') && mainChanged;
          return Response.json(entriesFor(repository, changed));
        }

        for (const candidateRevision of ['main', revision]) {
          const resolvePrefix = `/${repository}/resolve/${candidateRevision}/`;
          if (!url.pathname.startsWith(resolvePrefix)) continue;
          if (options.status) {
            return new Response(null, { status: options.status });
          }
          if (typeFailures > 0) {
            typeFailures -= 1;
            throw new TypeError('injected transient fetch failure');
          }
          if (timeoutFailures > 0) {
            timeoutFailures -= 1;
            throw new DOMException('injected timeout', 'TimeoutError');
          }
          const path = url.pathname
            .slice(resolvePrefix.length)
            .split('/')
            .map(decodeURIComponent)
            .join('/');
          const changed = candidateRevision === 'main' && mainChanged;
          const data =
            path.endsWith('/new-config.json')
              ? Buffer.from('new!')
              : (changed ? changedSmallFiles : originalSmallFiles).get(repository);
          if (!data) throw new Error(`Unexpected small file: ${repository}/${path}`);
          const location = `https://cdn.test/${redirectedFiles.size}`;
          redirectedFiles.set(location, data);
          const body = options.hangingCancel
            ? new ReadableStream<Uint8Array>({
                cancel() {
                  return new Promise<void>(() => undefined);
                },
              })
            : null;
          return new Response(body, { status: 307, headers: { location } });
        }
      }

      const redirected = redirectedFiles.get(url.href);
      if (redirected) {
        if (bodyFailures > 0) {
          bodyFailures -= 1;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(new Error('injected arrayBuffer read failure'));
              },
            }),
            { status: 200 },
          );
        }
        return new Response(redirected, { status: 200 });
      }
      throw new Error(`Unexpected generator request: ${url.href}`);
    };

    return {
      fetchMock,
      requestedUrls,
      revisions,
      originalSmallFiles,
      moveMain: () => {
        mainChanged = true;
      },
    };
  }

  async function bounded<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Generator operation hung')), 300);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  test('pins revisions so later main changes do not alter regeneration', async () => {
    const harness = createHarness({ failure: 'type' });

    const first = await generate(harness.fetchMock);
    harness.moveMain();
    const second = await generate(harness.fetchMock);

    expect(second).toEqual(first);
    expect(first.components.speech?.revisions).toEqual(harness.revisions);
    const files = first.components.speech?.files ?? [];
    expect(files).toHaveLength(18);
    expect(files.find((file) => file.source === UV_REPOSITORY)).toMatchObject({
      path: `runtime/uv-${UV_VERSION}-x86_64-pc-windows-msvc.zip`,
      size: 23_354_520,
      sha256: sha256('official uv archive'),
      url:
        `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${UV_ASSET_NAME}`,
    });
    expect(files.some((file) => file.path === 'IndexTTS-2.5/LICENSE')).toBe(true);
    expect(files.some((file) => /README|\.png$|\.gguf$/i.test(file.path))).toBe(false);
    for (const repository of repositories) {
      const revision = harness.revisions[repository];
      const repositoryFiles = files.filter((file) => file.source === repository);
      expect(repositoryFiles.length).toBeGreaterThan(0);
      for (const file of repositoryFiles) {
        expect(file.url).toContain(`/resolve/${revision}/`);
        if (!/\.(?:bin|model|pt|pth|safetensors)$/.test(file.path)) {
          expect(file.sha256).toBe(
            sha256(harness.originalSmallFiles.get(repository)!),
          );
        }
      }
    }
    for (const [repository, path] of [
      [INDEX_TTS_REPOSITORY, 'gpt.pth'],
      [INDEX_TTS_REPOSITORY, 'qwen0.6bemo4-merge/model.safetensors'],
      [W2V_BERT_REPOSITORY, 'model.safetensors'],
      [CAMPPLUS_REPOSITORY, 'campplus_cn_common.bin'],
      [BIGVGAN_REPOSITORY, 'bigvgan_generator.pt'],
    ] as const) {
      expect(
        files.find(
          (file) => file.source === repository && file.path.endsWith(path),
        ),
      ).toMatchObject({ sha256: sha256(`${repository}:${path}`) });
    }
    expect(
      harness.requestedUrls.some(
        (url) => url.includes('/tree/main') || url.includes('/resolve/main/'),
      ),
    ).toBe(false);
  });

  test.each(['timeout', 'body'] as const)(
    'retries a transient %s failure including response body reads',
    async (failure) => {
      const harness = createHarness({ failure });

      const manifest = await generate(harness.fetchMock);

      expect(manifest.components.speech?.files).toHaveLength(18);
      expect(
        harness.requestedUrls.filter((url) => url.includes('/resolve/')).length,
      ).toBeGreaterThan(4);
    },
  );

  test('does not wait for a redirect body cancellation that never settles', async () => {
    const harness = createHarness({ hangingCancel: true });

    const manifest = await bounded(generate(harness.fetchMock));

    expect(manifest.components.speech?.files).toHaveLength(18);
  });

  test.each([403, 404])('does not retry non-transient HTTP %s', async (status) => {
    const harness = createHarness({ status });

    await expect(generate(harness.fetchMock)).rejects.toThrow(String(status));

    expect(
      harness.requestedUrls.filter((url) => url.includes('/resolve/')),
    ).toHaveLength(1);
  });

  test('image generator pins three LFS models through metadata mirror fallback', async () => {
    const revision = 'a'.repeat(40);
    const requestedUrls: string[] = [];
    const requestSignals: AbortSignal[] = [];
    let mirrorSignalAbortedAtRequest: boolean | undefined;
    const entries = IMAGE_MODEL_PATHS.map((path, index) => ({
      type: 'file',
      path,
      size: 1000 + index,
      lfs: { oid: sha256(path) },
    }));
    const fetchMock: Fetch = async (input, init) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      requestedUrls.push(url.href);
      if (url.href === `https://huggingface.co/api/models/${IMAGE_REPOSITORY}`) {
        const signal = init?.signal;
        if (!signal) throw new Error('Official request has no abort signal');
        requestSignals.push(signal);
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (url.href === `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}`) {
        const signal = init?.signal;
        if (!signal) throw new Error('Mirror request has no abort signal');
        requestSignals.push(signal);
        mirrorSignalAbortedAtRequest = signal.aborted;
        return Response.json({ sha: revision });
      }
      if (
        url.href ===
        `https://huggingface.co/api/models/${IMAGE_REPOSITORY}/tree/${revision}?recursive=true`
      ) {
        throw new TypeError('official tree connection timeout');
      }
      if (
        url.href ===
        `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}/tree/${revision}?recursive=true`
      ) {
        return Response.json([
          ...entries,
          {
            type: 'file',
            path: 'text_encoders/qwen3vl_32b_prompt_enhancer.safetensors',
            size: 9999,
            lfs: { oid: 'f'.repeat(64) },
          },
        ]);
      }
      throw new Error(`Unexpected image generator request: ${url.href}`);
    };

    const manifest = await generate(fetchMock, 'image', { metadataTimeoutMs: 15 });

    expect(manifest.components.image).toMatchObject({
      id: 'image',
      target: 'comfy-models',
      revisions: { [IMAGE_REPOSITORY]: revision },
      totalBytes: 3003,
    });
    expect(manifest.components.image?.files.map((file) => file.path)).toEqual(
      IMAGE_MODEL_PATHS,
    );
    expect(manifest.components.image?.files.map((file) => file.size)).toEqual([
      1000, 1001, 1002,
    ]);
    expect(manifest.components.image?.files.map((file) => file.sha256)).toEqual(
      IMAGE_MODEL_PATHS.map((path) => sha256(path)),
    );
    expect(requestSignals).toHaveLength(2);
    expect(requestSignals[0]).not.toBe(requestSignals[1]);
    expect(requestSignals[0].aborted).toBe(true);
    expect(mirrorSignalAbortedAtRequest).toBe(false);
    expect(requestedUrls.filter((url) => url.includes('/resolve/'))).toEqual([]);
  });

  test.each(['http-503', 'invalid-json'] as const)(
    'image generator mirrors metadata after official %s',
    async (failure) => {
      const revision = 'b'.repeat(40);
      const requestedUrls: string[] = [];
      const fetchMock: Fetch = async (input) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        requestedUrls.push(url.href);
        if (url.hostname === 'huggingface.co') {
          return failure === 'http-503'
            ? new Response(null, { status: 503 })
            : new Response('{not json', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
        }
        if (url.href === `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}`) {
          return Response.json({ sha: revision });
        }
        if (
          url.href ===
          `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}/tree/${revision}?recursive=true`
        ) {
          return Response.json(
            IMAGE_MODEL_PATHS.map((path, index) => ({
              type: 'file',
              path,
              size: 2000 + index,
              lfs: { oid: sha256(path) },
            })),
          );
        }
        throw new Error(`Unexpected metadata request: ${url.href}`);
      };

      const manifest = await generate(fetchMock, 'image');

      expect(manifest.components.image?.files).toHaveLength(3);
      expect(manifest.components.image?.totalBytes).toBe(6003);
      expect(requestedUrls).toEqual([
        `https://huggingface.co/api/models/${IMAGE_REPOSITORY}`,
        `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}`,
        `https://huggingface.co/api/models/${IMAGE_REPOSITORY}/tree/${revision}?recursive=true`,
        `https://hf-mirror.com/api/models/${IMAGE_REPOSITORY}/tree/${revision}?recursive=true`,
      ]);
    },
  );

  test.each([403, 404])('does not mirror metadata after official HTTP %s', async (status) => {
    const requestedUrls: string[] = [];
    const fetchMock: Fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(null, { status });
    };

    await expect(generate(fetchMock, 'image')).rejects.toThrow(String(status));
    expect(requestedUrls).toEqual([
      `https://huggingface.co/api/models/${IMAGE_REPOSITORY}`,
    ]);
  });
});
