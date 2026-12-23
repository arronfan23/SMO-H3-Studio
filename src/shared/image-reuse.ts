import { IMAGE_MODEL_IDS, type ImageModelId } from './image-models';
import type { Work } from './types';

export interface ImageReuseParameters {
  modelId: ImageModelId;
  prompt: string;
  width: number;
  height: number;
  steps: number;
  seed: number;
  seedMode: 'increment' | 'random';
  referenceImagePaths: string[];
  batchCount: number;
}

function invalidSnapshot(): never {
  throw new Error('该作品没有可复用的完整图像参数快照');
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return Number.isInteger(value) && Number(value) >= minimum && Number(value) <= maximum;
}

function isDimension(value: unknown): value is number {
  return isIntegerInRange(value, 256, 4096) && Number(value) % 32 === 0;
}

/** Reads only persisted generation inputs; retry lineage and item batchCount are ignored. */
export function parseImageReuseParameters(work: Work): ImageReuseParameters {
  const snapshot: unknown = work.metadata?.request;
  if (work.mode !== 'image' || typeof snapshot !== 'object' || snapshot === null) {
    return invalidSnapshot();
  }
  const request = snapshot as Record<string, unknown>;
  const modelCandidate = request.modelId ?? work.metadata?.modelId ?? 'qwen-image-2.1';
  if (
    request.mode !== 'image' ||
    typeof modelCandidate !== 'string' ||
    !IMAGE_MODEL_IDS.includes(modelCandidate as ImageModelId) ||
    typeof request.prompt !== 'string' ||
    request.prompt.trim().length === 0 ||
    !isDimension(request.width) ||
    !isDimension(request.height) ||
    !isIntegerInRange(request.steps, 1, 100) ||
    !Number.isSafeInteger(request.seed) ||
    Number(request.seed) < 0
  ) {
    return invalidSnapshot();
  }

  const seed = work.metadata?.batchBaseSeed ?? request.seed;
  const seedMode = work.metadata?.batchSeedMode ?? request.seedMode ?? 'increment';
  if (
    !Number.isSafeInteger(seed) ||
    Number(seed) < 0 ||
    (seedMode !== 'increment' && seedMode !== 'random')
  ) {
    return invalidSnapshot();
  }
  const references = request.referenceImagePaths ?? [];
  if (
    !Array.isArray(references) ||
    references.length > 4 ||
    references.some((path) => typeof path !== 'string' || path.trim().length === 0) ||
    (modelCandidate !== 'qwen-image-2.1' && references.length > 0)
  ) {
    return invalidSnapshot();
  }
  const batchCount = work.metadata?.batchTotal ?? 1;
  if (!isIntegerInRange(batchCount, 1, 20)) {
    return invalidSnapshot();
  }

  return {
    modelId: modelCandidate as ImageModelId,
    prompt: request.prompt,
    width: request.width,
    height: request.height,
    steps: request.steps,
    seed: seed as number,
    seedMode,
    referenceImagePaths: [...references] as string[],
    batchCount,
  };
}
