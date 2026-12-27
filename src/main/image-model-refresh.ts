import { utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MODEL_SUBDIRECTORIES = ['diffusion_models', 'text_encoders', 'vae'] as const;

async function touchIfPresent(path: string, timestamp: Date): Promise<void> {
  try {
    await utimes(path, timestamp, timestamp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * ComfyUI invalidates its filename cache from directory mtimes. Some
 * filesystems do not update those reliably when a large download finishes.
 */
export async function refreshComfyModelChoices<T>(
  modelDirectory: string,
  fetchObjectInfo: () => Promise<T>,
): Promise<T> {
  const modelRoot = dirname(modelDirectory);
  const timestamp = new Date();
  await Promise.all(MODEL_SUBDIRECTORIES.map((name) =>
    touchIfPresent(join(modelRoot, name), timestamp),
  ));
  return fetchObjectInfo();
}
