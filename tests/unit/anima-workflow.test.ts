// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type {
  ImageWorkflowGraph,
  QwenImagePatchOptions,
} from '../../src/main/image-workflow';
import { patchAnimaWorkflow } from '../../src/main/anima-workflow';

const frozen = JSON.parse(
  readFileSync(
    new URL('../../resources/workflows/anima-turbo.json', import.meta.url),
    'utf8',
  ),
) as ImageWorkflowGraph;

const options: QwenImagePatchOptions = {
  prompt: '雨夜站台上的透明雨伞',
  width: 1344,
  height: 768,
  seed: 42,
  steps: 8,
};

function frozenGraph(): ImageWorkflowGraph {
  return structuredClone(frozen);
}

describe('patchAnimaWorkflow', () => {
  test('patches only the positive encoder and preserves the official negative prompt', () => {
    const source = frozenGraph();
    const before = structuredClone(source);

    const { graph, nodeIds } = patchAnimaWorkflow(source, {
      ...options,
      seed: 99,
      steps: 13,
    });

    expect(nodeIds).toEqual({
      unet: '78',
      clip: '71',
      vae: '72',
      text: '77',
      negative: '75',
      latent: '74',
      sampler: '76',
      decode: '73',
      output: '79',
    });
    expect(graph['77'].inputs.text).toBe(options.prompt);
    expect(graph['75']).toEqual(before['75']);
    expect(graph['75'].inputs.text).toContain('worst quality');
    expect(graph['74'].inputs).toMatchObject({ width: 1344, height: 768 });
    expect(graph['76'].inputs).toMatchObject({ seed: 99, steps: 13 });
    expect(graph['71'].inputs.type).toBe('stable_diffusion');
    expect(graph['79'].inputs.images).toEqual(['73', 0]);
    expect(graph['79'].inputs.filename_prefix).toBe('SMO-Image');
    expect(Object.keys(graph)).toEqual(Object.keys(source));
    expect(source).toEqual(before);
    expect(graph).not.toBe(source);
  });

  test('accepts both CLIPTextEncode nodes and keeps user steps', () => {
    const source = frozenGraph();
    source['71'].inputs.type = 'krea2';

    const { graph } = patchAnimaWorkflow(source, { ...options, steps: 21 });

    expect(graph['71'].inputs.type).toBe('stable_diffusion');
    expect(graph['76'].inputs.steps).toBe(21);
    expect(graph['77'].inputs.text).toBe(options.prompt);
    expect(graph['75'].inputs.text).toBe(frozen['75'].inputs.text);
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
      patchAnimaWorkflow(frozenGraph(), { ...options, [field]: value }),
    ).toThrow(new RegExp(field));
  });

  test.each([0, 101, 1.5, Number.NaN])('rejects invalid steps value %s', (steps) => {
    expect(() =>
      patchAnimaWorkflow(frozenGraph(), { ...options, steps }),
    ).toThrow(/steps/);
  });

  test.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid seed value %s',
    (seed) => {
      expect(() =>
        patchAnimaWorkflow(frozenGraph(), { ...options, seed }),
      ).toThrow(/seed/);
    },
  );

  test.each([
    ['missing negative encoder', (source: ImageWorkflowGraph) => delete source['75']],
    ['unexpected text encoder', (source: ImageWorkflowGraph) => {
      source.extra = structuredClone(source['77']);
    }],
    ['positive conditioning link', (source: ImageWorkflowGraph) => {
      source['76'].inputs.positive = ['75', 0];
    }],
    ['negative conditioning link', (source: ImageWorkflowGraph) => {
      source['76'].inputs.negative = ['77', 0];
    }],
    ['latent link', (source: ImageWorkflowGraph) => {
      source['76'].inputs.latent_image = ['77', 0];
    }],
    ['decode link', (source: ImageWorkflowGraph) => {
      source['73'].inputs.samples = ['74', 0];
    }],
    ['output link', (source: ImageWorkflowGraph) => {
      source['79'].inputs.images = ['76', 0];
    }],
  ])('rejects an invalid %s', (_role, corrupt) => {
    const source = frozenGraph();
    corrupt(source);

    expect(() => patchAnimaWorkflow(source, options)).toThrow(/Anima|node|link|Expected/i);
  });
});
