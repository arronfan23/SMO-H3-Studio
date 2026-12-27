import {
  assertImageWorkflowLink,
  findUniqueNodeId,
  validateImagePatchOptions,
  type ImagePatchOptions,
  type ImageWorkflowGraph,
} from './image-workflow';

export interface AnimaImageNodeIds {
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

function textEncoderFromLink(
  graph: ImageWorkflowGraph,
  samplerId: string,
  input: 'positive' | 'negative',
): string {
  const link = graph[samplerId].inputs[input];
  if (
    !Array.isArray(link) ||
    link.length !== 2 ||
    typeof link[0] !== 'string' ||
    link[1] !== 0 ||
    graph[link[0]]?.class_type !== 'CLIPTextEncode'
  ) {
    throw new Error(`Invalid Anima ${input} text encoder link`);
  }
  return link[0];
}

function validateAnimaGraph(
  graph: ImageWorkflowGraph,
  nodeIds: AnimaImageNodeIds,
): void {
  const textEncoders = Object.values(graph).filter(
    (node) => node.class_type === 'CLIPTextEncode',
  );
  if (textEncoders.length !== 2 || nodeIds.text === nodeIds.negative) {
    throw new Error('Anima workflow must have distinct positive and negative text encoders');
  }
  assertImageWorkflowLink(graph, nodeIds.text, 'clip', [nodeIds.clip, 0]);
  assertImageWorkflowLink(graph, nodeIds.negative, 'clip', [nodeIds.clip, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'model', [nodeIds.unet, 0]);
  assertImageWorkflowLink(graph, nodeIds.sampler, 'latent_image', [nodeIds.latent, 0]);
  assertImageWorkflowLink(graph, nodeIds.decode, 'samples', [nodeIds.sampler, 0]);
  assertImageWorkflowLink(graph, nodeIds.decode, 'vae', [nodeIds.vae, 0]);
  assertImageWorkflowLink(graph, nodeIds.output, 'images', [nodeIds.decode, 0]);
}

export function patchAnimaWorkflow(
  source: ImageWorkflowGraph,
  options: ImagePatchOptions,
): { graph: ImageWorkflowGraph; nodeIds: AnimaImageNodeIds } {
  validateImagePatchOptions(options);
  const sampler = findUniqueNodeId(source, 'KSampler');
  const nodeIds: AnimaImageNodeIds = {
    unet: findUniqueNodeId(source, 'UNETLoader'),
    clip: findUniqueNodeId(source, 'CLIPLoader'),
    vae: findUniqueNodeId(source, 'VAELoader'),
    text: textEncoderFromLink(source, sampler, 'positive'),
    negative: textEncoderFromLink(source, sampler, 'negative'),
    latent: findUniqueNodeId(source, 'EmptyLatentImage'),
    sampler,
    decode: findUniqueNodeId(source, 'VAEDecode'),
    output: findUniqueNodeId(source, 'SaveImageAdvanced'),
  };
  validateAnimaGraph(source, nodeIds);

  const graph = structuredClone(source);
  graph[nodeIds.text].inputs.text = options.prompt;
  graph[nodeIds.latent].inputs.width = options.width;
  graph[nodeIds.latent].inputs.height = options.height;
  graph[nodeIds.sampler].inputs.seed = options.seed;
  graph[nodeIds.sampler].inputs.steps = options.steps;
  graph[nodeIds.clip].inputs.type = 'stable_diffusion';

  return { graph, nodeIds };
}
