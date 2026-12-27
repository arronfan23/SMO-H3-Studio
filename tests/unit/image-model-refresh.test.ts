// @vitest-environment node

import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { refreshComfyModelChoices } from '../../src/main/image-model-refresh';

const directories: string[] = [];

async function makeModelRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'smo-image-model-refresh-'));
  directories.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe('refreshComfyModelChoices', () => {
  test('touches model directories before ComfyUI reads newly installed files', async () => {
    const modelRoot = await makeModelRoot();
    const modelDirectory = join(modelRoot, 'diffusion_models');
    const old = new Date('2020-01-01T00:00:00.000Z');
    for (const name of ['diffusion_models', 'text_encoders', 'vae']) {
      const directory = join(modelRoot, name);
      await mkdir(directory, { recursive: true });
      await utimes(directory, old, old);
    }
    await writeFile(join(modelRoot, 'vae', 'qwen_image_vae.safetensors'), 'new model');

    const fetchObjectInfo = vi.fn(async () => ({
      vae: await readdir(join(modelRoot, 'vae')),
    }));
    const result = await refreshComfyModelChoices(modelDirectory, fetchObjectInfo);

    expect(result.vae).toContain('qwen_image_vae.safetensors');
    expect(fetchObjectInfo).toHaveBeenCalledTimes(1);
    for (const name of ['diffusion_models', 'text_encoders', 'vae']) {
      const details = await stat(join(modelRoot, name));
      expect(details.mtimeMs).toBeGreaterThan(old.getTime());
    }
  });

  test('keeps the refresh working when a model subtype directory does not exist yet', async () => {
    const modelRoot = await makeModelRoot();
    const modelDirectory = join(modelRoot, 'diffusion_models');
    await mkdir(modelDirectory, { recursive: true });
    const fetchObjectInfo = vi.fn(async () => ({ ok: true }));

    await expect(refreshComfyModelChoices(modelDirectory, fetchObjectInfo))
      .resolves.toEqual({ ok: true });
    expect(fetchObjectInfo).toHaveBeenCalledTimes(1);
  });
});
