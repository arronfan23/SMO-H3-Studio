// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  imageModelsManifestSchema,
  loadImageModelRegistry,
  type ImageModelsManifest,
} from '../../src/shared/image-models';

interface ApiNode {
  class_type: string;
  inputs: Record<string, unknown>;
}

type ApiGraph = Record<string, ApiNode>;

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8')) as T;
}

function readManifest(): ImageModelsManifest {
  return readJson<ImageModelsManifest>('../../resources/environment/image-models.json');
}

function readWorkflow(filename: string): ApiGraph {
  return readJson<ApiGraph>(`../../resources/workflows/${filename}`);
}

function mutateManifest(
  mutate: (manifest: ImageModelsManifest) => void,
): ImageModelsManifest {
  const manifest = readManifest();
  mutate(manifest);
  return manifest;
}

function syncKreaOfficialUrls(manifest: ImageModelsManifest): void {
  const krea = manifest['krea2-turbo'];
  krea.sourceUrl = `https://huggingface.co/${krea.source}/tree/${krea.revision}`;
  for (const file of krea.files) {
    file.url = `https://huggingface.co/${krea.source}/resolve/${krea.revision}/${file.path}`;
  }
}

function syncAnimaOfficialUrls(manifest: ImageModelsManifest): void {
  const anima = manifest['anima-turbo'];
  anima.sourceUrl = `https://huggingface.co/${anima.source}/tree/${anima.revision}`;
  for (const file of anima.files) {
    file.url =
      `https://huggingface.co/${anima.source}/resolve/${anima.revision}/` +
      `split_files/${file.path}`;
  }
}

describe('image model registry', () => {
  test('loads Qwen, Krea 2, and Anima in the supported order with official pinned files', () => {
    const registry = loadImageModelRegistry();

    expect(registry.map((model) => model.id)).toEqual([
      'qwen-image-2.1',
      'krea2-turbo',
      'anima-turbo',
    ]);
    expect(registry[0].defaultSteps).toBe(25);
    expect(registry[1].defaultSteps).toBe(8);
    expect(registry[2].defaultSteps).toBe(8);
    expect(registry[1].files).toHaveLength(3);
    expect(registry[1].files).toMatchObject([
      {
        path: 'diffusion_models/krea2_turbo_fp8_scaled.safetensors',
        size: 13141730784,
        sha256: 'eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1',
      },
      {
        path: 'text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
        size: 5242467968,
        sha256: '54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094',
      },
      {
        path: 'vae/qwen_image_vae.safetensors',
        size: 253806246,
        sha256: 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
      },
    ]);
    expect(registry[2].files).toHaveLength(3);
    expect(registry[2].files).toMatchObject([
      {
        path: 'diffusion_models/anima-turbo-v1.2b.safetensors',
        size: 4182230656,
        sha256: '15e47432107d9786008f9f0e0825b84db65f5b1a83f9cb6bdae08bd612abc25e',
      },
      {
        path: 'text_encoders/qwen_3_06b_base.safetensors',
        size: 1192135096,
        sha256: 'cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba',
      },
      {
        path: 'vae/qwen_image_vae.safetensors',
        size: 253806246,
        sha256: 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
      },
    ]);
    expect(registry[1].files[2].path).toBe(registry[2].files[2].path);
    expect(registry[1].files[2].size).toBe(registry[2].files[2].size);
    expect(registry[1].files[2].sha256).toBe(registry[2].files[2].sha256);
    expect(registry.some((model) => model.id.toLowerCase().includes('moss'))).toBe(false);
  });

  test('maps Qwen revision and files directly from the existing image component', () => {
    const media = readJson<{
      components: {
        image: {
          revisions: Record<string, string>;
          files: unknown[];
          totalBytes: number;
        };
      };
    }>('../../resources/environment/media-components.json');
    const qwen = loadImageModelRegistry()[0];

    expect(qwen.revision).toBe(
      media.components.image.revisions['Comfy-Org/Qwen-Image-2.1'],
    );
    expect(qwen.files).toEqual(media.components.image.files);
    expect(qwen.totalBytes).toBe(media.components.image.totalBytes);
    expect(qwen.workflowFile).toBe('qwen-image-2-1.json');
  });

  test('uses official repository URLs and removes split_files only from Anima install paths', () => {
    const [, krea, anima] = loadImageModelRegistry();

    expect(krea.source).toBe('Comfy-Org/Krea-2');
    expect(krea.revision).toBe('588feaf955b08b9ac4723eeb751752ab045dba71');
    for (const file of krea.files) {
      expect(file.source).toBe(krea.source);
      expect(file.url).toBe(
        `https://huggingface.co/Comfy-Org/Krea-2/resolve/${krea.revision}/${file.path}`,
      );
    }

    expect(anima.source).toBe('circlestone-labs/Anima');
    expect(anima.revision).toBe('1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101');
    for (const file of anima.files) {
      expect(file.source).toBe(anima.source);
      expect(file.url).toBe(
        `https://huggingface.co/circlestone-labs/Anima/resolve/${anima.revision}/split_files/${file.path}`,
      );
      expect(file.path.startsWith('split_files/')).toBe(false);
    }
  });

  test('exposes complete metadata, planning VRAM, fixed workflows, and allowed steps', () => {
    const registry = loadImageModelRegistry();

    expect(
      registry.map((model) => ({
        id: model.id,
        family: model.family,
        workflowFile: model.workflowFile,
        recommendedVramGiB: model.recommendedVramGiB,
        minSteps: model.minSteps,
        maxSteps: model.maxSteps,
        runtimeSupported: model.runtimeSupported,
      })),
    ).toEqual([
      {
        id: 'qwen-image-2.1',
        family: 'qwen',
        workflowFile: 'qwen-image-2-1.json',
        recommendedVramGiB: 16,
        minSteps: 1,
        maxSteps: 100,
        runtimeSupported: true,
      },
      {
        id: 'krea2-turbo',
        family: 'krea',
        workflowFile: 'krea2-turbo.json',
        recommendedVramGiB: 16,
        minSteps: 1,
        maxSteps: 100,
        runtimeSupported: true,
      },
      {
        id: 'anima-turbo',
        family: 'anima',
        workflowFile: 'anima-turbo.json',
        recommendedVramGiB: 8,
        minSteps: 1,
        maxSteps: 100,
        runtimeSupported: true,
      },
    ]);
    for (const model of registry) {
      expect(model.displayName.trim()).not.toBe('');
      expect(model.version.trim()).not.toBe('');
      expect(model.purpose.trim()).not.toBe('');
      expect(model.tags.length).toBeGreaterThan(0);
      expect(model.source.trim()).not.toBe('');
      expect(model.sourceUrl).toMatch(/^https:\/\//);
      expect(model.requiredNodes.length).toBeGreaterThan(0);
      expect(model.defaultSteps).toBeGreaterThanOrEqual(model.minSteps);
      expect(model.defaultSteps).toBeLessThanOrEqual(model.maxSteps);
    }
  });

  test('records verified licenses without implying unrestricted commercial use', () => {
    const [qwen, krea, anima] = loadImageModelRegistry();

    expect(qwen.license).toBe('qwen-research');
    expect(qwen.licenseUrl).toBe(
      'https://huggingface.co/Comfy-Org/Qwen-Image-2.1/blob/aacf31a6d48e707f352ecba714cee0680da3479b/README.md',
    );
    expect(krea.license).toBe('krea-2-community-license');
    expect(krea.licenseUrl).toMatch(/^https:\/\/huggingface\.co\//);
    expect(anima.license).toBe('circlestone-labs-non-commercial-license');
    expect(anima.licenseUrl).toMatch(/^https:\/\/huggingface\.co\//);
    expect(anima.licenseNotes).toMatch(/NVIDIA Open Model License Agreement/);
    for (const model of [qwen, krea, anima]) {
      const licenseUrl = new URL(model.licenseUrl);
      expect(licenseUrl.protocol).toBe('https:');
      expect(licenseUrl.hostname).toBe('huggingface.co');
      expect(licenseUrl.pathname.startsWith(`/${model.source}/`)).toBe(true);
    }
  });

  test('declares exact external totals and reuses the Qwen component total', () => {
    expect(readManifest()).toMatchObject({
      'krea2-turbo': { totalBytes: 18638004998 },
      'anima-turbo': { totalBytes: 5628171998 },
    });
    const registry = loadImageModelRegistry();
    expect(registry.map((model) => model.totalBytes)).toEqual([
      17283091112,
      18638004998,
      5628171998,
    ]);
    for (const model of registry) {
      expect(model.totalBytes).toBe(
        model.files.reduce((total, file) => total + file.size, 0),
      );
    }
  });
});

describe('image model manifest schema', () => {
  test('accepts matching totalBytes and rejects a one-byte mismatch', () => {
    const manifest = readManifest();
    Object.assign(manifest['krea2-turbo'], { totalBytes: 18638004998 });
    Object.assign(manifest['anima-turbo'], { totalBytes: 5628171998 });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(true);

    Object.assign(manifest['krea2-turbo'], { totalBytes: 18638004997 });
    const invalid = imageModelsManifestSchema.safeParse(manifest);
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['krea2-turbo', 'totalBytes'],
          message: expect.stringMatching(/sum/i),
        }),
      );
    }
  });

  test.each([
    ['revision', (manifest: ImageModelsManifest) => {
      manifest['krea2-turbo'].revision = 'main';
      syncKreaOfficialUrls(manifest);
    }],
    ['SHA256', (manifest: ImageModelsManifest) => {
      manifest['krea2-turbo'].files[0].sha256 = 'A'.repeat(64);
    }],
    ['zero size', (manifest: ImageModelsManifest) => {
      manifest['krea2-turbo'].files[0].size = 0;
    }],
    ['fractional size', (manifest: ImageModelsManifest) => {
      manifest['krea2-turbo'].files[0].size = 1.5;
    }],
  ])('rejects an invalid %s', (_field, mutate) => {
    expect(imageModelsManifestSchema.safeParse(mutateManifest(mutate)).success).toBe(false);
  });

  test.each([
    'http://huggingface.co/Comfy-Org/Krea-2/resolve/588feaf955b08b9ac4723eeb751752ab045dba71/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
    'https://example.com/krea2_turbo_fp8_scaled.safetensors',
    'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
  ])('rejects a non-official or unpinned file URL: %s', (url) => {
    const manifest = mutateManifest((candidate) => {
      candidate['krea2-turbo'].files[0].url = url;
    });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(false);
  });

  test.each([
    '../krea2_turbo_fp8_scaled.safetensors',
    'diffusion_models/../krea2_turbo_fp8_scaled.safetensors',
    '/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
    'diffusion_models\\krea2_turbo_fp8_scaled.safetensors',
    'C:/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
  ])('rejects an unsafe install path: %s', (path) => {
    const manifest = mutateManifest((candidate) => {
      candidate['krea2-turbo'].files[0].path = path;
      syncKreaOfficialUrls(candidate);
    });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(false);
  });

  test('rejects duplicate install paths case-insensitively', () => {
    const manifest = mutateManifest((candidate) => {
      candidate['krea2-turbo'].files[1].path =
        candidate['krea2-turbo'].files[0].path.toUpperCase();
      syncKreaOfficialUrls(candidate);
    });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(false);
  });

  test('rejects a file source that differs from the official model repository', () => {
    const manifest = mutateManifest((candidate) => {
      candidate['krea2-turbo'].files[0].source = 'unofficial/mirror';
    });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(false);
  });

  test.each([
    ['krea2-turbo', 'https://example.com/license'],
    ['krea2-turbo', 'https://huggingface.co/circlestone-labs/Anima/blob/main/README.md'],
    ['anima-turbo', 'https://huggingface.co/Comfy-Org/Krea-2/blob/main/README.md'],
  ] as const)('rejects a license URL outside the %s source repository', (id, licenseUrl) => {
    const manifest = mutateManifest((candidate) => {
      candidate[id].licenseUrl = licenseUrl;
    });

    expect(imageModelsManifestSchema.safeParse(manifest).success).toBe(false);
  });

  test.each(['.part', '.part.chunks.json', '.part.chunks.json.tmp', '.part.source'])(
    'rejects a file collision with the download artifact %s',
    (suffix) => {
      const manifest = mutateManifest((candidate) => {
        const [diffusion, textEncoder] = candidate['krea2-turbo'].files;
        textEncoder.path = `${diffusion.path}${suffix}`;
        syncKreaOfficialUrls(candidate);
      });

      expect(() => imageModelsManifestSchema.parse(manifest)).toThrow(/collision/i);
    },
  );

  test('rejects parent and child install path collisions', () => {
    const manifest = mutateManifest((candidate) => {
      const [diffusion, textEncoder] = candidate['krea2-turbo'].files;
      textEncoder.path = `${diffusion.path}/child.safetensors`;
      syncKreaOfficialUrls(candidate);
    });

    expect(() => imageModelsManifestSchema.parse(manifest)).toThrow(/collision/i);
  });

  test('rejects download artifact collisions across models', () => {
    const manifest = mutateManifest((candidate) => {
      candidate['anima-turbo'].files[0].path =
        `${candidate['krea2-turbo'].files[0].path}.part`;
      syncAnimaOfficialUrls(candidate);
    });

    expect(() => imageModelsManifestSchema.parse(manifest)).toThrow(/collision/i);
  });

  test('allows the shared VAE only when path, size, and hash all match', () => {
    expect(imageModelsManifestSchema.safeParse(readManifest()).success).toBe(true);
  });

  test('rejects a cross-model shared path with a different size', () => {
    const manifest = mutateManifest((candidate) => {
      candidate['anima-turbo'].files[2].size += 1;
      candidate['anima-turbo'].files[1].size -= 1;
    });

    expect(() => imageModelsManifestSchema.parse(manifest)).toThrow(/mismatch|conflict/i);
  });

  test('rejects a cross-model shared path with a different hash', () => {
    const manifest = mutateManifest((candidate) => {
      candidate['anima-turbo'].files[2].sha256 = '0'.repeat(64);
    });

    expect(() => imageModelsManifestSchema.parse(manifest)).toThrow(/mismatch|conflict/i);
  });
});

describe('official frozen API graphs', () => {
  test('freezes the Krea 2 core nodes, links, CLIP type, and eight-step Turbo defaults', () => {
    const graph = readWorkflow('krea2-turbo.json');

    expect(graph['10']).toEqual({
      class_type: 'UNETLoader',
      inputs: {
        unet_name: 'krea2_turbo_fp8_scaled.safetensors',
        weight_dtype: 'default',
      },
    });
    expect(graph['11']).toEqual({
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: 'qwen3vl_4b_fp8_scaled.safetensors',
        type: 'krea2',
        device: 'default',
      },
    });
    expect(graph['12']).toEqual({
      class_type: 'VAELoader',
      inputs: { vae_name: 'qwen_image_vae.safetensors' },
    });
    expect(graph['6'].inputs).toEqual({ clip: ['11', 0], text: '' });
    expect(graph['13'].inputs).toEqual({ conditioning: ['6', 0] });
    expect(graph['5'].inputs).toEqual({ width: 1024, height: 1024, batch_size: 1 });
    expect(graph['3']).toEqual({
      class_type: 'KSampler',
      inputs: {
        model: ['10', 0],
        positive: ['6', 0],
        negative: ['13', 0],
        latent_image: ['5', 0],
        seed: 42,
        steps: 8,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    });
    expect(graph['8']).toEqual({
      class_type: 'VAEDecode',
      inputs: { samples: ['3', 0], vae: ['12', 0] },
    });

    const output = Object.values(graph).find(
      (node) => node.class_type === 'SaveImageAdvanced',
    );
    expect(output?.inputs).toMatchObject({ images: ['8', 0], format: 'png' });
  });

  test('freezes the Anima Turbo model, official negative prompt, links, and eight-step defaults', () => {
    const graph = readWorkflow('anima-turbo.json');

    expect(graph['78']).toEqual({
      class_type: 'UNETLoader',
      inputs: {
        unet_name: 'anima-turbo-v1.2b.safetensors',
        weight_dtype: 'default',
      },
    });
    expect(graph['71']).toEqual({
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: 'qwen_3_06b_base.safetensors',
        type: 'stable_diffusion',
        device: 'default',
      },
    });
    expect(graph['72']).toEqual({
      class_type: 'VAELoader',
      inputs: { vae_name: 'qwen_image_vae.safetensors' },
    });
    expect(graph['77'].inputs).toEqual({ clip: ['71', 0], text: '' });
    expect(graph['75'].inputs).toEqual({
      clip: ['71', 0],
      text: 'worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia',
    });
    expect(graph['74'].inputs).toEqual({ width: 1024, height: 1024, batch_size: 1 });
    expect(graph['76']).toEqual({
      class_type: 'KSampler',
      inputs: {
        model: ['78', 0],
        positive: ['77', 0],
        negative: ['75', 0],
        latent_image: ['74', 0],
        seed: 42,
        steps: 8,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
      },
    });
    expect(graph['73']).toEqual({
      class_type: 'VAEDecode',
      inputs: { samples: ['76', 0], vae: ['72', 0] },
    });

    const output = Object.values(graph).find(
      (node) => node.class_type === 'SaveImageAdvanced',
    );
    expect(output?.inputs).toMatchObject({ images: ['73', 0], format: 'png' });
  });

  test.each(['krea2-turbo.json', 'anima-turbo.json'])(
    '%s is a static API graph with only its declared nodes and no LoRA or prompt enhancer',
    (filename) => {
      const graph = readWorkflow(filename);
      const model = loadImageModelRegistry().find(
        (candidate) => candidate.workflowFile === filename,
      );
      const classTypes = Object.values(graph).map((node) => node.class_type);

      expect(model).toBeDefined();
      expect([...new Set(classTypes)].sort()).toEqual([...model!.requiredNodes].sort());
      expect(classTypes.filter((type) => type === 'SaveImageAdvanced')).toHaveLength(1);
      expect(classTypes).not.toContain('LoraLoaderModelOnly');
      expect(classTypes).not.toContain('LoraLoader');
      expect(classTypes).not.toContain('TextGenerate');
      expect(classTypes).not.toContain('TextGenerateV2');
      expect(classTypes).not.toContain('ComfySwitchNode');
      expect(classTypes).not.toContain('PrimitiveStringMultiline');
      for (const node of Object.values(graph)) {
        expect(Object.keys(node).sort()).toEqual(['class_type', 'inputs']);
      }
    },
  );
});
