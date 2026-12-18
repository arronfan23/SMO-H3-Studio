// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type {
  ImageWorkflowGraph,
  QwenImagePatchOptions,
} from '../../src/main/image-workflow';
import { patchKrea2Workflow } from '../../src/main/krea2-workflow';

const frozen = JSON.parse(
  readFileSync(
    new URL('../../resources/workflows/krea2-turbo.json', import.meta.url),
    'utf8',
  ),
) as ImageWorkflowGraph;

const options: QwenImagePatchOptions = {
  prompt: '晨雾中的红色车站',
  width: 1344,
  height: 768,
  seed: 42,
  steps: 8,
};

function frozenGraph(): ImageWorkflowGraph {
  return structuredClone(frozen);
}

describe('patchKrea2Workflow', () => {
  test('patches the formal Krea roles without mutating the frozen source', () => {
    const source = frozenGraph();
    const before = structuredClone(source);

    const { graph, nodeIds } = patchKrea2Workflow(source, {
      ...options,
      seed: 99,
      steps: 13,
    });

    expect(nodeIds).toEqual({
      unet: '10',
      clip: '11',
      vae: '12',
      text: '6',
      negative: '13',
      latent: '5',
      sampler: '3',
      decode: '8',
      output: '14',
    });
    expect(graph['6'].inputs.text).toBe(options.prompt);
    expect(graph['5'].inputs).toMatchObject({ width: 1344, height: 768 });
    expect(graph['3'].inputs).toMatchObject({ seed: 99, steps: 13 });
    expect(graph['11'].inputs.type).toBe('krea2');
    expect(graph['13']).toEqual(before['13']);
    expect(graph['14'].inputs.images).toEqual(['8', 0]);
    expect(graph['14'].inputs.filename_prefix).toBe('SMO-Image');
    expect(Object.keys(graph)).toEqual(Object.keys(source));
    expect(source).toEqual(before);
    expect(graph).not.toBe(source);
  });

  test('forces the Krea CLIP type while preserving user steps', () => {
    const source = frozenGraph();
    source['11'].inputs.type = 'stable_diffusion';

    const { graph } = patchKrea2Workflow(source, { ...options, steps: 21 });

    expect(graph['11'].inputs.type).toBe('krea2');
    expect(graph['3'].inputs.steps).toBe(21);
  });

  test.each([
    ['width', 1000],
    ['width', 224],
    ['height', 1023],
    ['height', 4097],
    ['width', 1024.5],
    ['height', Number.NaN],
  ])('rejects invalid %s value %s', (field, value) => {
    expect(() =>
      patchKrea2Workflow(frozenGraph(), { ...options, [field]: value }),
    ).toThrow(new RegExp(field));
  });

  test.each([0, 101, 1.5, Number.NaN])('rejects invalid steps value %s', (steps) => {
    expect(() =>
      patchKrea2Workflow(frozenGraph(), { ...options, steps }),
    ).toThrow(/steps/);
  });

  test.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid seed value %s',
    (seed) => {
      expect(() =>
        patchKrea2Workflow(frozenGraph(), { ...options, seed }),
      ).toThrow(/seed/);
    },
  );

  test.each([
    ['missing CLIP loader', (source: ImageWorkflowGraph) => delete source['11']],
    ['unexpected text encoder', (source: ImageWorkflowGraph) => {
      source.extra = structuredClone(source['6']);
    }],
    ['positive conditioning link', (source: ImageWorkflowGraph) => {
      source['3'].inputs.positive = ['13', 0];
    }],
    ['negative conditioning link', (source: ImageWorkflowGraph) => {
      source['3'].inputs.negative = ['6', 0];
    }],
    ['latent link', (source: ImageWorkflowGraph) => {
      source['3'].inputs.latent_image = ['6', 0];
    }],
    ['decode link', (source: ImageWorkflowGraph) => {
      source['8'].inputs.samples = ['5', 0];
    }],
    ['output link', (source: ImageWorkflowGraph) => {
      source['14'].inputs.images = ['3', 0];
    }],
  ])('rejects an invalid %s', (_role, corrupt) => {
    const source = frozenGraph();
    corrupt(source);

    expect(() => patchKrea2Workflow(source, options)).toThrow(/Krea|node|link|Expected/i);
  });
});
