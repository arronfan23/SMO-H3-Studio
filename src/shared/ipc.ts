import { z } from 'zod';
import type {
  EnvironmentImportInput,
  EnvironmentStartInput,
  EnvironmentState,
} from './environment';
import { ASPECT_RATIO_OPTIONS, type AspectRatio } from './generation-options';
import { H3_MODES, type H3Mode } from './prompt-contract';
import { SKILL_NAMES, type SkillName } from './skills';
import type {
  MediaComponentId,
  MediaComponentState,
} from './media-components';
import {
  IMAGE_MODEL_IDS,
  type ImageModelDefinition,
  type ImageModelId,
  type ImageModelState,
} from './image-models';
import type {
  Avatar,
  GenerationRequest,
  GenerationStartResult,
  HardwareInfo,
  HardwareProfile,
  HardwareRecommendationInput,
  ImageBatchState,
  ImageGenerationRequest,
  SpeechCapabilities,
  SpeechGenerationRequest,
  SpeechMode,
  VideoGenerationRequest,
  VideoMode,
  LlmProfile,
  LlmProfileView,
  LlmDiscoveryInput,
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
  PromptTemplate,
  PromptTemplateInput,
  Work,
} from './types';
import type {
  SanmaoAttachmentMetadata,
  SanmaoConversation,
  SanmaoConversationSummary,
  SanmaoEffort,
  SanmaoProfile,
  SanmaoProfileView,
  SanmaoStreamEvent,
  SanmaoTestResult,
} from './sanmao';

export { SKILL_NAMES } from './skills';

export const WINDOW_RESIZE_DIRECTIONS = [
  'n',
  's',
  'e',
  'w',
  'ne',
  'nw',
  'se',
  'sw',
] as const;
export type WindowResizeDirection = (typeof WINDOW_RESIZE_DIRECTIONS)[number];

// Pointer position in screen DIPs, reported by the renderer during a resize
// drag. Matches the coordinate space Electron uses for window bounds.
export interface WindowScreenPoint {
  x: number;
  y: number;
}

export const IPC_CHANNELS = [
  'app:getVersion',
  'jobs:start',
  'jobs:retry',
  'jobs:cancel',
  'jobs:getState',
  'speech:getCapabilities',
  'components:getState',
  'components:restore',
  'components:install',
  'components:cancel',
  'imageModels:list',
  'imageModels:getState',
  'imageModels:install',
  'imageModels:cancel',
  'promptTemplates:list',
  'promptTemplates:save',
  'promptTemplates:delete',
  'files:selectImage',
  'files:selectAudio',
  'files:authorizeDroppedImage',
  'files:authorizeDroppedAudio',
  'files:mediaUrl',
  'files:openFolder',
  'recordings:save',
  'recordings:discard',
  'llm:saveProfile',
  'llm:getProfile',
  'llm:listModels',
  'llm:testModel',
  'llm:polish',
  'sanmao:getProfile',
  'sanmao:saveProfile',
  'sanmao:testConnection',
  'sanmao:listModels',
  'sanmao:listConversations',
  'sanmao:getConversation',
  'sanmao:saveDraft',
  'sanmao:deleteConversation',
  'sanmao:selectAttachments',
  'sanmao:authorizeDroppedAttachments',
  'sanmao:send',
  'sanmao:cancel',
  'avatars:list',
  'avatars:create',
  'avatars:update',
  'avatars:delete',
  'assets:list',
  'assets:import',
  'assets:rename',
  'assets:delete',
  'works:list',
  'works:delete',
  'works:download',
  'works:rename',
  'works:setFavorite',
  'works:reveal',
  'comfy:health',
  'comfy:start',
  'comfy:open',
  'environment:getState',
  'environment:selectExistingRoot',
  'environment:import',
  'environment:detect',
  'environment:start',
  'environment:retry',
  'environment:cancel',
  'environment:validate',
  'hardware:detect',
  'hardware:recommend',
  'hardware:reset',
  'hardware:apply',
] as const;

const nonEmptyString = z
  .string()
  .refine((value) => value.trim().length > 0, 'Value must not be empty');
const ASPECT_RATIO_VALUES = ASPECT_RATIO_OPTIONS.map((option) => option.value) as [
  AspectRatio,
  ...AspectRatio[],
];
const positiveFiniteNumber = z.number().finite().positive();
const nonNegativeFiniteNumber = z.number().finite().nonnegative();
const emptyPayload = z.object({}).strict();

const sanmaoSendSchema = z.object({
  conversationId: z.string().uuid(),
  replyId: z.string().uuid(),
  text: z.string().trim().min(1).max(32_000),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  attachments: z.array(z.object({ id: z.string().uuid() }).strict()).max(8).optional(),
}).strict();
const sanmaoConversationSchema = z.object({
  conversationId: z.string().uuid(),
}).strict();
const sanmaoDraftSchema = sanmaoConversationSchema.extend({
  model: nonEmptyString,
  effort: z.enum(['low', 'medium', 'high']).optional(),
  draft: z.string().max(32_000),
  attachments: z.array(z.object({ id: z.string().uuid() }).strict()).max(8).optional(),
}).strict();
const sanmaoAttachmentSelectionSchema = sanmaoConversationSchema.extend({
  existingIds: z.array(z.string().uuid()).max(8),
}).strict();
const sanmaoAttachmentDropSchema = sanmaoAttachmentSelectionSchema.extend({
  paths: z.array(nonEmptyString).min(1).max(8),
}).strict();

const httpUrlSchema = z.string().superRefine((value, context) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    context.addIssue({ code: 'custom', message: 'Invalid LLM base URL' });
    return;
  }

  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    context.addIssue({
      code: 'custom',
      message:
        'LLM base URL must use HTTP or HTTPS without credentials, query, or fragment',
    });
  }
});

const sanmaoProfileSchema = z.object({
  baseUrl: httpUrlSchema,
  model: nonEmptyString,
  apiKey: z.string().optional(),
}).strict();

const sanmaoModelDiscoverySchema = z.object({
  baseUrl: httpUrlSchema.optional(),
  apiKey: z.string().optional(),
}).strict();

const videoGenerationRequestSchema = z
  .object({
    mode: z.enum(['text', 'audio']),
    avatarId: nonEmptyString.nullable(),
    prompt: nonEmptyString,
    duration: positiveFiniteNumber,
    seed: z.number().int().nonnegative(),
    steps: z.number().int().min(1).max(100),
    referenceImagePaths: z.array(nonEmptyString).max(9).default([]),
    audioPath: nonEmptyString.optional(),
    trimStart: nonNegativeFiniteNumber.optional(),
    backgroundMode: z.literal('locked').optional(),
    backgroundImagePath: nonEmptyString.optional(),
    retryOf: z.string().optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.mode === 'audio' && request.audioPath === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['audioPath'],
        message: 'audioPath is required for audio generation',
      });
    }
    if (
      request.mode === 'audio' &&
      (typeof request.avatarId !== 'string' || request.avatarId.trim().length === 0)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['avatarId'],
        message: 'avatarId is required for audio generation',
      });
    }
    if (request.mode === 'audio' && request.referenceImagePaths.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['referenceImagePaths'],
        message: 'referenceImagePaths must be empty for audio generation',
      });
    }
    if (request.backgroundMode === 'locked') {
      if (request.mode !== 'audio') {
        context.addIssue({
          code: 'custom',
          path: ['backgroundMode'],
          message: 'Locked background is only available for audio digital humans',
        });
      }
      if (request.duration <= 12) {
        context.addIssue({
          code: 'custom',
          path: ['duration'],
          message: 'Locked background requires audio longer than 12 seconds',
        });
      }
      if (request.backgroundImagePath === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['backgroundImagePath'],
          message: 'A clean background image is required when background is locked',
        });
      }
    } else if (request.backgroundImagePath !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['backgroundImagePath'],
        message: 'backgroundImagePath requires locked background mode',
      });
    }
  }) satisfies z.ZodType<VideoGenerationRequest>;

const speechGenerationRequestSchema = z
  .object({
    mode: z.literal('speech'),
    speechMode: z.enum(['custom', 'clone']),
    prompt: nonEmptyString,
    language: nonEmptyString,
    outputFormat: z.enum(['wav', 'mp3', 'flac', 'm4a']),
    speechRate: z.number().finite().min(0.5).max(2).optional(),
    speaker: nonEmptyString.optional(),
    instruct: z.string().optional(),
    referenceAudioPath: nonEmptyString.optional(),
    referenceText: z.string().optional(),
    retryOf: nonEmptyString.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.speechMode === 'custom' && request.referenceAudioPath === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['referenceAudioPath'],
        message: 'referenceAudioPath is required for custom speech generation',
      });
    }
    if (
      request.speechMode === 'clone' &&
      request.referenceAudioPath === undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['referenceAudioPath'],
        message: 'referenceAudioPath is required for clone speech generation',
      });
    }
  }) satisfies z.ZodType<SpeechGenerationRequest>;

const imageDimensionSchema = z
  .number()
  .int()
  .min(256)
  .max(4096)
  .multipleOf(32);

const imageGenerationRequestSchema = z
  .object({
    mode: z.literal('image'),
    modelId: z.enum(IMAGE_MODEL_IDS).optional(),
    prompt: nonEmptyString,
    width: imageDimensionSchema,
    height: imageDimensionSchema,
    seed: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    steps: z.number().int().min(1).max(100),
    batchCount: z.number().int().min(1).max(20).optional(),
    seedMode: z.enum(['increment', 'random']).optional(),
    referenceImagePaths: z.array(nonEmptyString).max(4).default([]),
    retryOf: nonEmptyString.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (
      (request.seedMode ?? 'increment') === 'increment' &&
      request.seed > Number.MAX_SAFE_INTEGER - ((request.batchCount ?? 1) - 1)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['seed'],
        message: 'Image seed increment exceeds the maximum safe integer',
      });
    }
  }) satisfies z.ZodType<ImageGenerationRequest>;

const generationRequestSchema = z.union([
  videoGenerationRequestSchema,
  speechGenerationRequestSchema,
  imageGenerationRequestSchema,
]) satisfies z.ZodType<GenerationRequest>;

const componentIdSchema = z
  .enum(['speech', 'image']) satisfies z.ZodType<MediaComponentId>;
const componentRequestSchema = z.object({ id: componentIdSchema }).strict();
const imageModelRequestSchema = z
  .object({ modelId: z.enum(IMAGE_MODEL_IDS) })
  .strict() satisfies z.ZodType<{ modelId: ImageModelId }>;
const promptTemplateSaveSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    prompt: z.string().trim().min(1).max(8000),
  })
  .strict() satisfies z.ZodType<PromptTemplateInput>;

const llmProfileInputSchema = z
  .object({
    baseUrl: httpUrlSchema,
    model: nonEmptyString,
    apiKey: z.string().optional(),
  })
  .strict();

const llmDiscoveryInputSchema = z
  .object({
    baseUrl: httpUrlSchema,
    model: nonEmptyString.optional(),
    apiKey: z.string().optional(),
  })
  .strict() satisfies z.ZodType<LlmDiscoveryInput>;

const polishRequestSchema = z
  .object({
    text: nonEmptyString,
    duration: positiveFiniteNumber,
    imageCount: z.number().int().min(0).max(9).optional(),
    videoCount: z.number().int().min(0).max(3).optional(),
    referenceLabels: z
      .array(z.string().regex(/^<(?:Picture|Video|Audio|Subject) [1-9]\d*>$/))
      .optional(),
    skill: z.enum([...SKILL_NAMES, 'auto']).optional(),
    mode: z.enum([...H3_MODES, 'auto']).optional(),
  })
  .strict();

const environmentProfileIdSchema = z.enum([
  'conservative',
  'balanced-16gb',
  'high-memory-candidate',
]);

const hardwareProfileSchema = z
  .object({
    preset: environmentProfileIdSchema,
    modelPolicy: z.enum(['int8', 'bf16-if-present']),
    megapixels: positiveFiniteNumber,
    aspectRatio: z.enum(ASPECT_RATIO_VALUES).optional(),
    lowvram: z.boolean(),
    tiling: z.union([z.literal('auto'), z.number().int().positive()]),
    requiresConfirmation: z.boolean(),
  })
  .strict() satisfies z.ZodType<HardwareProfile>;

const comfyNodeSchema = z
  .object({
    class_type: nonEmptyString,
    inputs: z.record(z.string(), z.unknown()),
    _meta: z.object({ title: z.string() }).strict().optional(),
  })
  .strict();

export type IpcSkillName = SkillName;
export type ComfyGraph = Record<string, z.infer<typeof comfyNodeSchema>>;
type PolishSchemaOutput = z.infer<typeof polishRequestSchema>;
export type LlmPolishInput = Omit<PolishSchemaOutput, 'referenceLabels'> & {
  referenceLabels?: readonly string[];
};

export interface HardwareApplyRequest {
  mode: 'text' | 'audio';
  profile: HardwareProfile;
  confirmed: boolean;
  modelDirectory: string;
}

export interface HardwareWorkflowResult {
  path: string;
  profile: HardwareProfile;
}

const hardwareRecommendationSchema = z
  .object({
    gpu: nonEmptyString,
    vramGiB: positiveFiniteNumber,
    ramGiB: positiveFiniteNumber,
  })
  .strict() satisfies z.ZodType<HardwareRecommendationInput>;

const hardwareResetSchema = z
  .object({ mode: z.enum(["text", "audio"]) })
  .strict();

const hardwareApplySchema = z
  .object({
    mode: z.enum(['text', 'audio']),
    profile: hardwareProfileSchema,
    confirmed: z.boolean(),
    modelDirectory: nonEmptyString,
  })
  .strict() satisfies z.ZodType<HardwareApplyRequest>;

const environmentDetectSchema = z
  .object({ installRoot: nonEmptyString.optional() })
  .strict();

const environmentStartSchema = z
  .object({
    profileId: environmentProfileIdSchema,
    installRoot: nonEmptyString,
  })
  .strict() satisfies z.ZodType<EnvironmentStartInput>;

const environmentImportSchema = z
  .object({
    runtimeRoot: nonEmptyString,
    profileId: environmentProfileIdSchema,
  })
  .strict() satisfies z.ZodType<EnvironmentImportInput>;

function requestSchema<T extends (typeof IPC_CHANNELS)[number], P extends z.ZodType>(
  channel: T,
  payload: P,
) {
  return z.object({ channel: z.literal(channel), payload }).strict();
}

export function createIpcSchema() {
  return z.discriminatedUnion('channel', [
    requestSchema('app:getVersion', emptyPayload),
    requestSchema('jobs:start', generationRequestSchema),
    requestSchema(
      'jobs:retry',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema(
      'jobs:cancel',
      z.object({ id: nonEmptyString.optional() }).strict(),
    ),
    requestSchema('jobs:getState', emptyPayload),
    requestSchema(
      'speech:getCapabilities',
      z.object({ speechMode: z.enum(['custom', 'clone']) }).strict(),
    ),
    requestSchema('components:getState', componentRequestSchema),
    requestSchema('components:restore', componentRequestSchema),
    requestSchema('components:install', componentRequestSchema),
    requestSchema('components:cancel', componentRequestSchema),
    requestSchema('imageModels:list', emptyPayload),
    requestSchema('imageModels:getState', imageModelRequestSchema),
    requestSchema('imageModels:install', imageModelRequestSchema),
    requestSchema('imageModels:cancel', imageModelRequestSchema),
    requestSchema('promptTemplates:list', emptyPayload),
    requestSchema('promptTemplates:save', promptTemplateSaveSchema),
    requestSchema(
      'promptTemplates:delete',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema('files:selectImage', emptyPayload),
    requestSchema('files:selectAudio', emptyPayload),
    requestSchema(
      'files:authorizeDroppedImage',
      z.object({ path: nonEmptyString }).strict(),
    ),
    requestSchema(
      'files:authorizeDroppedAudio',
      z.object({ path: nonEmptyString }).strict(),
    ),
    requestSchema(
      'files:mediaUrl',
      z.object({ path: nonEmptyString }).strict(),
    ),
    requestSchema(
      'files:openFolder',
      z.object({ path: nonEmptyString }).strict(),
    ),
    requestSchema(
      'recordings:save',
      z
        .object({
          bytes: z.instanceof(Uint8Array),
          mimeType: nonEmptyString,
        })
        .strict(),
    ),
    requestSchema(
      'recordings:discard',
      z.object({ path: nonEmptyString }).strict(),
    ),
    requestSchema('llm:saveProfile', llmProfileInputSchema),
    requestSchema('llm:getProfile', emptyPayload),
    requestSchema('llm:listModels', llmDiscoveryInputSchema),
    requestSchema('llm:testModel', llmProfileInputSchema),
    requestSchema('llm:polish', polishRequestSchema),
    requestSchema('sanmao:getProfile', emptyPayload),
    requestSchema('sanmao:saveProfile', sanmaoProfileSchema),
    requestSchema('sanmao:testConnection', sanmaoProfileSchema),
    requestSchema('sanmao:listModels', sanmaoModelDiscoverySchema),
    requestSchema('sanmao:listConversations', emptyPayload),
    requestSchema('sanmao:getConversation', sanmaoConversationSchema),
    requestSchema('sanmao:saveDraft', sanmaoDraftSchema),
    requestSchema('sanmao:deleteConversation', sanmaoConversationSchema),
    requestSchema('sanmao:selectAttachments', sanmaoAttachmentSelectionSchema),
    requestSchema('sanmao:authorizeDroppedAttachments', sanmaoAttachmentDropSchema),
    requestSchema('sanmao:send', sanmaoSendSchema),
    requestSchema(
      'sanmao:cancel',
      z.object({ replyId: z.string().uuid() }).strict(),
    ),
    requestSchema('avatars:list', emptyPayload),
    requestSchema(
      'avatars:create',
      z.object({ name: nonEmptyString, photoPath: nonEmptyString }).strict(),
    ),
    requestSchema(
      'avatars:update',
      z.object({ id: nonEmptyString, name: nonEmptyString }).strict(),
    ),
    requestSchema(
      'avatars:delete',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema(
      'assets:list',
      z.object({ kind: z.enum(['image', 'audio']).optional() }).strict(),
    ),
    requestSchema(
      'assets:import',
      z.object({
        kind: z.enum(['image', 'audio']),
        filePaths: z.array(nonEmptyString),
      }).strict(),
    ),
    requestSchema(
      'assets:rename',
      z.object({ id: nonEmptyString, name: nonEmptyString.max(120) }).strict(),
    ),
    requestSchema(
      'assets:delete',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema('works:list', emptyPayload),
    requestSchema(
      'works:delete',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema(
      'works:download',
      z.object({ id: nonEmptyString }).strict(),
    ),
    requestSchema(
      'works:rename',
      z.object({ id: nonEmptyString, title: nonEmptyString.max(120) }).strict(),
    ),
    requestSchema(
      'works:setFavorite',
      z.object({ id: nonEmptyString, favorite: z.boolean() }).strict(),
    ),
    requestSchema(
      'works:reveal',
      z.object({ id: nonEmptyString.optional() }).strict(),
    ),
    requestSchema('comfy:health', emptyPayload),
    requestSchema('comfy:start', emptyPayload),
    requestSchema('comfy:open', emptyPayload),
    requestSchema('environment:getState', emptyPayload),
    requestSchema('environment:selectExistingRoot', emptyPayload),
    requestSchema('environment:import', environmentImportSchema),
    requestSchema('environment:detect', environmentDetectSchema),
    requestSchema('environment:start', environmentStartSchema),
    requestSchema('environment:retry', environmentStartSchema),
    requestSchema('environment:cancel', emptyPayload),
    requestSchema('environment:validate', emptyPayload),
    requestSchema('hardware:detect', emptyPayload),
    requestSchema('hardware:recommend', hardwareRecommendationSchema),
    requestSchema('hardware:reset', hardwareResetSchema),
    requestSchema('hardware:apply', hardwareApplySchema),
  ]);
}

export type IpcRequest = z.infer<ReturnType<typeof createIpcSchema>>;
export type IpcChannel = IpcRequest['channel'];
export type IpcPayload<C extends IpcChannel> = Extract<
  IpcRequest,
  { channel: C }
>['payload'];

export interface LlmTestResult {
  ok: true;
  latencyMs: number;
  summary: string;
}

export interface PolishResult {
  text: string;
  skill: IpcSkillName;
  mode: H3Mode;
  attempts: number;
}

export interface JobState {
  activeId: string | null;
  batch?: ImageBatchState;
}

export interface ComfyHealth {
  system: Record<string, unknown>;
  devices: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface SmoApi {
  readonly app: {
    getVersion(): Promise<string>;
  };
  readonly avatars: {
    list(): Promise<Avatar[]>;
    create(input: IpcPayload<'avatars:create'>): Promise<Avatar>;
    update(input: IpcPayload<'avatars:update'>): Promise<Avatar>;
    delete(id: string): Promise<void>;
  };
  readonly assets: {
    list(input?: { kind?: MediaAssetKind }): Promise<MediaAsset[]>;
    import(input: {
      kind: MediaAssetKind;
      filePaths: string[];
    }): Promise<MediaAssetImportResult[]>;
    rename(input: { id: string; name: string }): Promise<MediaAsset>;
    delete(input: { id: string }): Promise<{ id: string }>;
  };
  readonly jobs: {
    start(request: GenerationRequest): Promise<GenerationStartResult>;
    retry(id: string): Promise<GenerationStartResult>;
    cancel(id?: string): Promise<void>;
    getState(): Promise<JobState>;
  };

  readonly speech: {
    getCapabilities(speechMode: SpeechMode): Promise<SpeechCapabilities>;
  };
  readonly components: {
    getState(id: MediaComponentId): Promise<MediaComponentState>;
    restore(id: MediaComponentId): Promise<MediaComponentState>;
    install(id: MediaComponentId): Promise<MediaComponentState>;
    cancel(id: MediaComponentId): Promise<void>;
  };
  readonly imageModels: {
    list(): Promise<ImageModelDefinition[]>;
    getState(modelId: ImageModelId): Promise<ImageModelState>;
    install(modelId: ImageModelId): Promise<ImageModelState>;
    cancel(modelId: ImageModelId): Promise<void>;
  };
  readonly promptTemplates: {
    list(): Promise<PromptTemplate[]>;
    save(input: IpcPayload<'promptTemplates:save'>): Promise<PromptTemplate>;
    delete(id: string): Promise<void>;
  };

  readonly files: {
    selectImage(): Promise<string | null>;
    selectAudio(): Promise<string | null>;
    // Accepts the dropped File itself; the preload resolves its absolute path
    // via Electron webUtils before invoking IPC, so the renderer can never
    // authorize an arbitrary string path. Typed structurally (unknown) so the
    // main-process tsconfig (no DOM lib) still compiles this API surface.
    authorizeDroppedImage(file: unknown): Promise<string>;
    authorizeDroppedAudio(file: unknown): Promise<string>;
    mediaUrl(path: string): Promise<string>;
    openFolder(path: string): Promise<void>;
  };
  readonly recordings: {
    save(blob: Blob): Promise<string>;
    discard(path: string): Promise<void>;
  };
  readonly llm: {
    saveProfile(input: LlmProfile & { apiKey?: string }): Promise<void>;
    getProfile(): Promise<LlmProfileView | null>;
    listModels(input: LlmDiscoveryInput): Promise<string[]>;
    testModel(input: LlmProfile & { apiKey?: string }): Promise<LlmTestResult>;
    polish(request: LlmPolishInput): Promise<PolishResult>;
  };
  readonly sanmao: {
    getProfile(): Promise<SanmaoProfileView | null>;
    saveProfile(input: SanmaoProfile & { apiKey?: string }): Promise<void>;
    testConnection(
      input: SanmaoProfile & { apiKey?: string },
    ): Promise<SanmaoTestResult>;
    listModels(input: { baseUrl?: string; apiKey?: string }): Promise<string[]>;
    listConversations(): Promise<SanmaoConversationSummary[]>;
    getConversation(conversationId: string): Promise<SanmaoConversation | null>;
    saveDraft(input: {
      conversationId: string;
      model: string;
      effort?: SanmaoEffort;
      draft: string;
      attachments?: Array<{ id: string }>;
    }): Promise<SanmaoConversation>;
    deleteConversation(conversationId: string): Promise<void>;
    selectAttachments(
      conversationId: string,
      existingIds: string[],
    ): Promise<SanmaoAttachmentMetadata[]>;
    authorizeDroppedAttachments(
      files: unknown[],
      conversationId: string,
      existingIds: string[],
    ): Promise<SanmaoAttachmentMetadata[]>;
    send(input: {
      conversationId: string;
      replyId: string;
      text: string;
      effort?: SanmaoEffort;
      attachments?: SanmaoAttachmentMetadata[];
    }): Promise<{ ok: true }>;
    cancel(replyId: string): Promise<void>;
    subscribe(listener: (event: SanmaoStreamEvent) => void): () => void;
  };
  readonly comfy: {
    health(): Promise<ComfyHealth>;
    start(): Promise<ComfyHealth>;
    open(): Promise<void>;
  };
  readonly environment: {
    getState(): Promise<EnvironmentState>;
    selectExistingRoot(): Promise<string | null>;
    importExisting(input: EnvironmentImportInput): Promise<EnvironmentState>;
    detect(installRoot?: string): Promise<EnvironmentState>;
    start(input: EnvironmentStartInput): Promise<EnvironmentState>;
    retry(input: EnvironmentStartInput): Promise<EnvironmentState>;
    cancel(): Promise<EnvironmentState>;
    validate(): Promise<EnvironmentState>;
  };
  readonly hardware: {
    detect(): Promise<HardwareInfo>;
    recommend(input: HardwareRecommendationInput): Promise<HardwareProfile>;
    reset(mode: VideoMode): Promise<string>;
    apply(request: HardwareApplyRequest): Promise<HardwareWorkflowResult>;
  };
  readonly works: {
    list(): Promise<Work[]>;
    delete(id: string): Promise<void>;
    download(id: string): Promise<string | null>;
    rename(input: IpcPayload<'works:rename'>): Promise<Work>;
    setFavorite(id: string, favorite: boolean): Promise<Work>;
    reveal(input?: IpcPayload<'works:reveal'>): Promise<void>;
  };
  readonly window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    beginResize(
      direction: WindowResizeDirection,
      cursor?: WindowScreenPoint,
    ): Promise<boolean>;
    resize(
      direction: WindowResizeDirection,
      cursor?: WindowScreenPoint,
    ): Promise<void>;
    endResize(): Promise<void>;
  };
}
