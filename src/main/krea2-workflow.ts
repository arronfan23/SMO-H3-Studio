import {
  assertImageWorkflowLink,
  findUniqueNodeId,
  validateImagePatchOptions,
  type ImagePatchOptions,
  type ImageWorkflowGraph,
} from './image-workflow';

export interface Krea2ImageNodeIds {
  unet: string;
  clip: string;
  vae: string;
  text: string;
  negative: string;
  latent: string;
  sampler: string;
  decode: string;
  output: string;
}

function validateKrea2Graph(
  graph: ImageWorkflowGraph,
  nodeIds: Krea2ImageNodeIds,
): void {
  assertImageWorkflowLink(graph, nodeIds.text, 'clip', [nodeIds.clip, 0]);
  assertImageWorkflowLink(graph, nodeIds.negative, 'conditioning', [nodeIds.text, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'model', [nodeIds.unet, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'positive', [nodeIds.text, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'negative', [nodeIds.negative, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'latent_image', [nodeIds.latent, 0]);
  assertImageWorkflowLink(graph, nodeIds.decode, 'samples', [nodeIds.sampler, 0]);
  assertImageWorkflowLink(graph, nodeIds.decode, 'vae', [nodeIds.vae, 0]);
  assertImageWorkflowLink(graph, nodeIds.output, 'images', [nodeIds.decode, 0]);
}

export function patchKrea2Workflow(
  source: ImageWorkflowGraph,
  options: ImagePatchOptions,
): { graph: ImageWorkflowGraph; nodeIds: Krea2ImageNodeIds } {
  validateImagePatchOptions(options);
  const nodeIds: Krea2ImageNodeIds = {
    unet: findUniqueNodeId(source, 'UNETLoader'),
    clip: findUniqueNodeId(source, 'CLIPLoader'),
    vae: findUniqueNodeId(source, 'VAELoader'),
    text: findUniqueNodeId(source, 'CLIPTextEncode'),
    negative: findUniqueNodeId(source, 'ConditioningZeroOut'),
    latent: findUniqueNodeId(source, 'EmptyLatentImage'),
    sampler: findUniqueNodeId(source, 'KSampler'),
    decode: findUniqueNodeId(source, 'VAEDecode'),
    output: findUniqueNodeId(source, 'SaveImageAdvanced'),
  };
  validateKrea2Graph(source, nodeIds);

  const graph = structuredClone(source);
  graph[nodeIds.text].inputs.text = options.prompt;
  graph[nodeIds.latent].inputs.width = options.width;
  graph[nodeIds.latent].inputs.height = options.height;
  graph[nodeIds.sampler].inputs.seed = options.seed;
  graph[nodeIds.sampler].inputs.steps = options.steps;
  graph[nodeIds.clip].inputs.type = 'krea2';

  return { graph, nodeIds };
}
