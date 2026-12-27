import { z } from 'zod';
import mediaComponents from '../../resources/environment/media-components.json';
import imageModels from '../../resources/environment/image-models.json';
import type { MediaComponentFile, MediaComponentState } from './media-components';

export const IMAGE_MODEL_IDS = [
  'qwen-image-2.1',
  'krea2-turbo',
  'anima-turbo',
] as const;
export type ImageModelId = (typeof IMAGE_MODEL_IDS)[number];
export type ImageModelFamily = 'qwen' | 'krea' | 'anima';
export type ImageModelFile = MediaComponentFile;

export interface ImageModelState extends MediaComponentState {
  modelId: ImageModelId;
}

export interface ImageModelDefinition {
  id: ImageModelId;
  displayName: string;
  version: string;
  purpose: string;
  tags: string[];
  family: ImageModelFamily;
  source: string;
  sourceUrl: string;
  license: string;
  licenseUrl: string;
  licenseNotes?: string;
  revision: string;
  files: ImageModelFile[];
  totalBytes: number;
  recommendedVramGiB: number;
  requiredNodes: string[];
  workflowFile: string;
  defaultSteps: number;
  minSteps: number;
  maxSteps: number;
  runtimeSupported: boolean;
}

const WINDOWS_DEVICE_NAME_PATTERN =
  /^(?:CONIN\$|CONOUT\$|CON|PRN|AUX|NUL|COM[1-9\u00B9\u00B2\u00B3]|LPT[1-9\u00B9\u00B2\u00B3])(?:[ .]|$)/i;
const WINDOWS_ILLEGAL_CHARACTER_PATTERN = /[<>"|?*\x00-\x1F\x7F]/;

const httpsUrlSchema = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  },
  { message: 'URL must be a valid HTTPS URL without credentials' },
);

const relativePathSchema = z.string().refine(
  (value) => {
    if (
      value.length === 0 ||
      value.trim() !== value ||
      value.includes('\\') ||
      value.includes(':') ||
      value.startsWith('/') ||
      WINDOWS_ILLEGAL_CHARACTER_PATTERN.test(value)
    ) {
      return false;
    }
    return value.split('/').every(
      (segment) =>
        segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        !/[. ]$/.test(segment) &&
        !WINDOWS_DEVICE_NAME_PATTERN.test(segment),
    );
  },
  { message: 'Path must be a safe relative path without traversal' },
);

const revisionSchema = z
  .string()
  .regex(/^[a-f0-9]{40}$/, 'Revision must be a full lowercase commit SHA');
const byteSizeSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonEmptyStringSchema = z.string().trim().min(1);

function downloadArtifactPaths(path: string): string[] {
  return [
    `${path}.part`,
    `${path}.part.chunks.json`,
    `${path}.part.chunks.json.tmp`,
    `${path}.part.source`,
  ];
}

function occupiedPaths(path: string): string[] {
  return [path, ...downloadArtifactPaths(path)];
}

function pathsCollide(first: string, second: string): boolean {
  const firstSegments = first.toLowerCase().split('/');
  const secondSegments = second.toLowerCase().split('/');
  const sharedLength = Math.min(firstSegments.length, secondSegments.length);
  return firstSegments
    .slice(0, sharedLength)
    .every((segment, index) => segment === secondSegments[index]);
}

function addFileCollisionIssues(
  files: ImageModelFile[],
  context: z.RefinementCtx,
): void {
  const occupied: Array<{ path: string; index: number }> = [];
  for (const [index, file] of files.entries()) {
    for (const path of occupiedPaths(file.path)) {
      const collision = occupied.find((candidate) => pathsCollide(candidate.path, path));
      if (collision) {
        context.addIssue({
          code: 'custom',
          message:
            `Image model file or temporary-path collision: ` +
            `${files[collision.index].path} and ${file.path}`,
          path: ['files', index, 'path'],
        });
        break;
      }
    }
    occupied.push(...occupiedPaths(file.path).map((path) => ({ path, index })));
  }
}

function addTotalBytesIssue(
  files: ImageModelFile[],
  declaredTotalBytes: number,
  context: z.RefinementCtx,
): void {
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  if (!Number.isSafeInteger(totalBytes)) {
    context.addIssue({
      code: 'custom',
      message: 'Image model total bytes must be a safe integer',
      path: ['totalBytes'],
    });
  } else if (totalBytes !== declaredTotalBytes) {
    context.addIssue({
      code: 'custom',
      message: 'Image model totalBytes must equal the sum of file sizes',
      path: ['totalBytes'],
    });
  }
}

function isOfficialRepositoryUrl(value: string, source: string): boolean {
  try {
    const url = new URL(value);
    const repositoryPath = `/${source}`;
    return (
      url.protocol === 'https:' &&
      url.host === 'huggingface.co' &&
      !url.username &&
      !url.password &&
      (url.pathname === repositoryPath || url.pathname.startsWith(`${repositoryPath}/`))
    );
  } catch {
    return false;
  }
}

interface CrossModelFileIssue {
  modelId: string;
  fileIndex: number;
  message: string;
}

function crossModelFileIssues(
  models: Array<{ id: string; files: ImageModelFile[] }>,
): CrossModelFileIssue[] {
  const issues: CrossModelFileIssue[] = [];
  for (let firstIndex = 0; firstIndex < models.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < models.length; secondIndex += 1) {
      const firstModel = models[firstIndex];
      const secondModel = models[secondIndex];
      for (const firstFile of firstModel.files) {
        for (const [fileIndex, secondFile] of secondModel.files.entries()) {
          const samePath = firstFile.path.toLowerCase() === secondFile.path.toLowerCase();
          if (samePath) {
            if (firstFile.size !== secondFile.size || firstFile.sha256 !== secondFile.sha256) {
              issues.push({
                modelId: secondModel.id,
                fileIndex,
                message:
                  `Cross-model content mismatch for ${secondFile.path}: ` +
                  'shared paths must have the same size and SHA256',
              });
            }
            continue;
          }

          const collision = occupiedPaths(firstFile.path).some((firstPath) =>
            occupiedPaths(secondFile.path).some((secondPath) =>
              pathsCollide(firstPath, secondPath),
            ),
          );
          if (collision) {
            issues.push({
              modelId: secondModel.id,
              fileIndex,
              message:
                `Cross-model file or temporary-path collision: ` +
                `${firstFile.path} and ${secondFile.path}`,
            });
          }
        }
      }
    }
  }
  return issues;
}

const imageModelFileSchema = z
  .object({
    url: httpsUrlSchema,
    path: relativePathSchema,
    size: byteSizeSchema,
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/, 'SHA256 must contain exactly 64 lowercase hexadecimal characters'),
    source: nonEmptyStringSchema,
  })
  .strict();

const imageModelEntrySchema = z
  .object({
    displayName: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    purpose: nonEmptyStringSchema,
    tags: z.array(nonEmptyStringSchema).min(1),
    family: z.enum(['krea', 'anima']),
    source: nonEmptyStringSchema,
    sourceUrl: httpsUrlSchema,
    license: nonEmptyStringSchema,
    licenseUrl: httpsUrlSchema,
    licenseNotes: nonEmptyStringSchema.optional(),
    revision: revisionSchema,
    totalBytes: byteSizeSchema,
    recommendedVramGiB: z.number().int().positive(),
    requiredNodes: z.array(nonEmptyStringSchema).min(1),
    workflowFile: nonEmptyStringSchema,
    defaultSteps: z.number().int().min(1).max(100),
    minSteps: z.literal(1),
    maxSteps: z.literal(100),
    runtimeSupported: z.literal(true),
    files: z.array(imageModelFileSchema).min(1),
  })
  .strict()
  .superRefine((model, context) => {
    addFileCollisionIssues(model.files, context);
    addTotalBytesIssue(model.files, model.totalBytes, context);
  });

type ImageModelEntry = z.infer<typeof imageModelEntrySchema>;

const officialModels = {
  'krea2-turbo': {
    family: 'krea',
    source: 'Comfy-Org/Krea-2',
    workflowFile: 'krea2-turbo.json',
    remotePrefix: '',
  },
  'anima-turbo': {
    family: 'anima',
    source: 'circlestone-labs/Anima',
    workflowFile: 'anima-turbo.json',
    remotePrefix: 'split_files/',
  },
} as const;

export const imageModelsManifestSchema = z
  .object({
    'krea2-turbo': imageModelEntrySchema,
    'anima-turbo': imageModelEntrySchema,
  })
  .strict()
  .superRefine((manifest, context) => {
    for (const id of ['krea2-turbo', 'anima-turbo'] as const) {
      const model = manifest[id];
      const official = officialModels[id];
      if (model.family !== official.family) {
        context.addIssue({
          code: 'custom',
          message: `Unexpected model family: ${model.family}`,
          path: [id, 'family'],
        });
      }
      if (model.source !== official.source) {
        context.addIssue({
          code: 'custom',
          message: `Model source must be ${official.source}`,
          path: [id, 'source'],
        });
      }
      if (model.workflowFile !== official.workflowFile) {
        context.addIssue({
          code: 'custom',
          message: `Workflow must be ${official.workflowFile}`,
          path: [id, 'workflowFile'],
        });
      }
      const expectedSourceUrl = `https://huggingface.co/${official.source}/tree/${model.revision}`;
      if (model.sourceUrl !== expectedSourceUrl) {
        context.addIssue({
          code: 'custom',
          message: `Source URL must be ${expectedSourceUrl}`,
          path: [id, 'sourceUrl'],
        });
      }
      if (!isOfficialRepositoryUrl(model.licenseUrl, official.source)) {
        context.addIssue({
          code: 'custom',
          message: `License URL must use the official ${official.source} repository`,
          path: [id, 'licenseUrl'],
        });
      }
      for (const [index, file] of model.files.entries()) {
        const expectedUrl =
          `https://huggingface.co/${official.source}/resolve/${model.revision}/` +
          `${official.remotePrefix}${file.path}`;
        if (file.source !== official.source || file.url !== expectedUrl) {
          context.addIssue({
            code: 'custom',
            message: 'File must use the official repository and pinned revision',
            path: [id, 'files', index],
          });
        }
      }
    }
    for (const issue of crossModelFileIssues([
      { id: 'krea2-turbo', files: manifest['krea2-turbo'].files },
      { id: 'anima-turbo', files: manifest['anima-turbo'].files },
    ])) {
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: [issue.modelId, 'files', issue.fileIndex, 'path'],
      });
    }
  });

export type ImageModelsManifest = z.infer<typeof imageModelsManifestSchema>;

const qwenImageComponentSchema = z
  .object({
    id: z.literal('image'),
    target: z.literal('comfy-models'),
    revisions: z.record(z.string(), revisionSchema),
    files: z.array(imageModelFileSchema).min(1),
    totalBytes: byteSizeSchema,
  })
  .strict()
  .superRefine((component, context) => {
    addFileCollisionIssues(component.files, context);
    addTotalBytesIssue(component.files, component.totalBytes, context);
  });

const mediaImageManifestSchema = z
  .object({
    version: z.literal(1),
    components: z
      .object({
        image: qwenImageComponentSchema,
      })
      .passthrough(),
  })
  .passthrough();

const QWEN_SOURCE = 'Comfy-Org/Qwen-Image-2.1';

function qwenModel(): ImageModelDefinition {
  const { image } = mediaImageManifestSchema.parse(mediaComponents).components;
  const revision = image.revisions[QWEN_SOURCE];
  if (!revision) throw new Error(`Missing revision for ${QWEN_SOURCE}`);
  const files = image.files.map((file) => {
    const expectedUrl = `https://huggingface.co/${QWEN_SOURCE}/resolve/${revision}/${file.path}`;
    if (file.source !== QWEN_SOURCE || file.url !== expectedUrl) {
      throw new Error(`Qwen file must use the official repository and pinned revision: ${file.path}`);
    }
    return { ...file };
  });

  return {
    id: 'qwen-image-2.1',
    displayName: 'Qwen Image 2.1',
    version: '2.1',
    purpose: 'Default text-to-image and reference-image generation',
    tags: ['text-to-image', 'image-edit', 'int8'],
    family: 'qwen',
    source: QWEN_SOURCE,
    sourceUrl: `https://huggingface.co/${QWEN_SOURCE}/tree/${revision}`,
    license: 'qwen-research',
    licenseUrl: `https://huggingface.co/${QWEN_SOURCE}/blob/${revision}/README.md`,
    revision,
    files,
    totalBytes: image.totalBytes,
    recommendedVramGiB: 16,
    requiredNodes: [
      'UNETLoader',
      'TextEncodeQwenImage21',
      'CLIPLoader',
      'VAELoader',
      'EmptyLatentImage',
      'VAEDecode',
      'KSampler',
      'QwenImage21Cache',
      'SaveImageAdvanced',
    ],
    workflowFile: 'qwen-image-2-1.json',
    defaultSteps: 25,
    minSteps: 1,
    maxSteps: 100,
    runtimeSupported: true,
  };
}

function externalModel(id: keyof ImageModelsManifest, entry: ImageModelEntry): ImageModelDefinition {
  return {
    id,
    ...entry,
    tags: [...entry.tags],
    requiredNodes: [...entry.requiredNodes],
    files: entry.files.map((file) => ({ ...file })),
    totalBytes: entry.totalBytes,
  };
}

export function loadImageModelRegistry(): ImageModelDefinition[] {
  const manifest = imageModelsManifestSchema.parse(imageModels);
  const registry = [
    qwenModel(),
    externalModel('krea2-turbo', manifest['krea2-turbo']),
    externalModel('anima-turbo', manifest['anima-turbo']),
  ];
  const [issue] = crossModelFileIssues(registry);
  if (issue) throw new Error(issue.message);
  return registry;
}
