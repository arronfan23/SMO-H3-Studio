import { app as electronApp, ipcMain } from 'electron';
import type { ComfyClient, ComfySystemStats } from './comfy';
import type { AvatarService } from './avatars';
import type { FileService } from './files';
import type { JobCoordinator } from './jobs';
import type { LlmService } from './llm';
import type { LlmConfigStore } from './llm-config';
import type { SkillsService } from './skills';
import type { RecordingService } from './recordings';
import type { SanmaoService } from './sanmao-service';
import type { FileSanmaoConfigStore } from './sanmao-config';
import type { Store } from './store';
import type { MediaComponentService } from './media-components';
import type { ImageModelService } from './image-model-service';
import type { ImageBatchCoordinator } from './image-batch';
import type { MediaAssetService } from './media-assets';
import type { PromptTemplateStore } from './prompt-templates';
import {
  createIpcSchema,
  IPC_CHANNELS,
  type HardwareApplyRequest,
  type HardwareWorkflowResult,
  type IpcRequest,
} from '../shared/ipc';
import { parseSanmaoStreamEvent, type SanmaoStreamEvent } from '../shared/sanmao';
import type { GenerationHandler } from './generation';
import type {
  EnvironmentImportInput,
  EnvironmentStartInput,
  EnvironmentState,
} from '../shared/environment';
import type {
  GenerationRequest,
  GenerationStartResult,
  HardwareInfo,
  HardwareProfile,
  HardwareRecommendationInput,
  SpeechCapabilities,
  SpeechMode,
  VideoMode,
  Work,
} from '../shared/types';

export interface IpcHandlerContext {
  emit(channel: 'sanmao:stream', event: SanmaoStreamEvent): void;
}

export type IpcHandler = (
  payload: unknown,
  context?: IpcHandlerContext,
) => Promise<unknown>;

export interface IpcHandlerRegistry {
  handle(channel: string, handler: IpcHandler): void;
}

export type { GenerationHandler };

export interface IpcServices {
  startGeneration: GenerationHandler;
  retryWork: (id: string) => Promise<GenerationStartResult>;
  deleteWork: (id: string) => Promise<void>;
  downloadWork: (id: string) => Promise<string | null>;
  setFavorite: (id: string, favorite: boolean) => Work | Promise<Work>;
  revealWork: (id?: string) => Promise<void>;
  jobCoordinator: Pick<
    JobCoordinator,
    'activeCount' | 'activeId' | 'cancel' | 'cancelActive'
  >;
  imageBatches: Pick<ImageBatchCoordinator, 'isActive' | 'state'>;
  cancelGeneration: (id?: string) => Promise<void>;
  speech: {
    getCapabilities: (speechMode: SpeechMode) => Promise<SpeechCapabilities>;
  };
  components: Pick<MediaComponentService, 'getState' | 'restore' | 'install' | 'cancel'>;
  imageModels: Pick<ImageModelService, 'list' | 'getState' | 'install' | 'cancel'>;
  promptTemplates: PromptTemplateStore;
  llm: Pick<LlmService, 'listModels' | 'testModel'>;
  skills: Pick<SkillsService, 'polish'>;
  llmConfig: LlmConfigStore;
  sanmao: Pick<
    SanmaoService,
    | 'send'
    | 'testConnection'
    | 'listModels'
    | 'listConversations'
    | 'getConversation'
    | 'saveDraft'
    | 'deleteConversation'
    | 'selectAttachments'
    | 'authorizeDroppedAttachments'
    | 'cancel'
    | 'close'
  >;
  sanmaoConfig: FileSanmaoConfigStore;
  store: Pick<Store, 'listAvatars' | 'listWorks' | 'renameWork'>;
  assets: Pick<
    MediaAssetService,
    'listMediaAssets' | 'importMediaAssets' | 'renameMediaAsset' | 'deleteMediaAsset'
  >;
  avatars: Pick<AvatarService, 'createAvatar' | 'updateAvatar' | 'deleteAvatar'>;
  files: Pick<
    FileService,
    | 'selectImage'
    | 'selectAudio'
    | 'authorizeDroppedImage'
    | 'authorizeDroppedAudio'
    | 'mediaUrl'
    | 'openFolder'
  >;
  recordings: Pick<RecordingService, 'save' | 'discard'>;
  comfy: Pick<ComfyClient, 'health'>;
  startComfy: () => Promise<ComfySystemStats>;
  openComfy: () => Promise<void>;
  environment: {
    getState: () => Promise<EnvironmentState>;
    selectExistingRoot: () => Promise<string | null>;
    importExisting: (input: EnvironmentImportInput) => Promise<EnvironmentState>;
    detect: (installRoot?: string) => Promise<EnvironmentState>;
    start: (input: EnvironmentStartInput) => Promise<EnvironmentState>;
    retry: (input: EnvironmentStartInput) => Promise<EnvironmentState>;
    cancel: () => Promise<EnvironmentState>;
    validate: () => Promise<EnvironmentState>;
  };
  hardware: {
    detect: () => Promise<HardwareInfo>;
    recommend: (input: HardwareRecommendationInput) => Promise<HardwareProfile>;
    reset: (mode: VideoMode) => Promise<string>;
    apply: (request: HardwareApplyRequest) => Promise<HardwareWorkflowResult>;
  };
}

const electronIpcRegistry: IpcHandlerRegistry = {
  handle(channel, handler) {
    ipcMain.handle(channel, (event, payload: unknown) =>
      handler(payload, {
        emit: (streamChannel, streamEvent) => {
          event.sender.send(
            streamChannel,
            parseSanmaoStreamEvent(streamEvent),
          );
        },
      }),
    );
  },
};

function assertGenerationInactive(services: IpcServices): void {
  if (services.jobCoordinator.activeCount > 0 || services.imageBatches.isActive) {
    throw new Error('Another generation is already running');
  }
}

async function dispatch(
  request: IpcRequest,
  services: IpcServices,
  context: IpcHandlerContext = { emit: () => undefined },
): Promise<unknown> {
  switch (request.channel) {
    case 'app:getVersion':
      return electronApp.isPackaged === false
        ? process.env.npm_package_version ?? electronApp.getVersion()
        : electronApp.getVersion();
    case 'jobs:start':
      assertGenerationInactive(services);
      return services.startGeneration(request.payload);
    case 'jobs:retry':
      assertGenerationInactive(services);
      return services.retryWork(request.payload.id);
    case 'jobs:cancel':
      await services.cancelGeneration(request.payload.id);
      return undefined;
    case 'jobs:getState':
      const batch = services.imageBatches.state;
      return {
        activeId: services.jobCoordinator.activeId,
        ...(batch === null ? {} : { batch }),
      };
    case 'speech:getCapabilities':
      return services.speech.getCapabilities(request.payload.speechMode);
    case 'components:getState':
      return services.components.getState(request.payload.id);
    case 'components:restore':
      return services.components.restore(request.payload.id);
    case 'components:install':
      assertGenerationInactive(services);
      return services.components.install(request.payload.id);
    case 'components:cancel':
      services.components.cancel(request.payload.id);
      return undefined;
    case 'imageModels:list':
      return services.imageModels.list();
    case 'imageModels:getState':
      return services.imageModels.getState(request.payload.modelId);
    case 'imageModels:install':
      assertGenerationInactive(services);
      return services.imageModels.install(request.payload.modelId);
    case 'imageModels:cancel':
      services.imageModels.cancel(request.payload.modelId);
      return undefined;
    case 'promptTemplates:list':
      return services.promptTemplates.list();
    case 'promptTemplates:save':
      return services.promptTemplates.save(request.payload);
    case 'promptTemplates:delete':
      await services.promptTemplates.delete(request.payload.id);
      return undefined;
    case 'files:selectImage':
      return services.files.selectImage();
    case 'files:selectAudio':
      return services.files.selectAudio();
    case 'files:authorizeDroppedImage':
      return services.files.authorizeDroppedImage(request.payload.path);
    case 'files:authorizeDroppedAudio':
      return services.files.authorizeDroppedAudio(request.payload.path);
    case 'files:mediaUrl':
      return services.files.mediaUrl(request.payload.path);
    case 'files:openFolder':
      await services.files.openFolder(request.payload.path);
      return undefined;
    case 'recordings:save':
      return services.recordings.save(request.payload);
    case 'recordings:discard':
      await services.recordings.discard(request.payload.path);
      return undefined;
    case 'llm:saveProfile':
      await services.llmConfig.saveProfile(request.payload);
      return undefined;
    case 'llm:getProfile': {
      return services.llmConfig.getProfile();
    }
    case 'llm:listModels':
      return services.llm.listModels(
        await services.llmConfig.resolveConnection(request.payload),
      );
    case 'llm:testModel':
      return services.llm.testModel(
        await services.llmConfig.resolveCredentials(request.payload),
      );
    case 'llm:polish': {
      const credentials = await services.llmConfig.getCredentials();
      if (credentials === null) {
        throw new Error('LLM profile is not configured');
      }
      return services.skills.polish(credentials, request.payload);
    }
    case 'sanmao:getProfile':
      return services.sanmaoConfig.getProfile();
    case 'sanmao:saveProfile':
      await services.sanmaoConfig.saveProfile(request.payload);
      return undefined;
    case 'sanmao:testConnection':
      return services.sanmao.testConnection(
        await services.sanmaoConfig.resolveCredentials(request.payload),
      );
    case 'sanmao:listModels':
      return services.sanmao.listModels(
        await services.sanmaoConfig.resolveConnection(request.payload),
      );
    case 'sanmao:listConversations':
      return services.sanmao.listConversations();
    case 'sanmao:getConversation':
      return services.sanmao.getConversation(request.payload.conversationId);
    case 'sanmao:saveDraft':
      return services.sanmao.saveDraft(request.payload);
    case 'sanmao:deleteConversation':
      services.sanmao.deleteConversation(request.payload.conversationId);
      return undefined;
    case 'sanmao:selectAttachments':
      return services.sanmao.selectAttachments(
        request.payload.conversationId,
        request.payload.existingIds,
      );
    case 'sanmao:authorizeDroppedAttachments':
      return services.sanmao.authorizeDroppedAttachments(
        request.payload.paths,
        request.payload.conversationId,
        request.payload.existingIds,
      );
    case 'sanmao:send': {
      const { conversationId, replyId, text, effort, attachments } = request.payload;
      try {
        const result = await services.sanmao.send({
          conversationId,
          replyId,
          text,
          effort,
          attachments,
          onText: (delta) => context.emit('sanmao:stream', {
            conversationId,
            replyId,
            kind: 'delta',
            text: delta,
          }),
          onTool: (text) => context.emit('sanmao:stream', {
            conversationId,
            replyId,
            kind: 'tool',
            text,
          }),
        });
        context.emit('sanmao:stream', {
          conversationId,
          replyId,
          kind: 'done',
          text: result.text,
        });
        return { ok: true };
      } catch (error) {
        context.emit('sanmao:stream', {
          conversationId,
          replyId,
          kind: 'error',
          text: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
    case 'sanmao:cancel':
      services.sanmao.cancel(request.payload.replyId);
      return undefined;
    case 'avatars:list':
      return services.store.listAvatars();
    case 'avatars:create':
      return services.avatars.createAvatar(request.payload);
    case 'avatars:update':
      return services.avatars.updateAvatar(request.payload.id, {
        name: request.payload.name,
      });
    case 'avatars:delete':
      await services.avatars.deleteAvatar(request.payload.id);
      return undefined;
    case 'assets:list':
      return services.assets.listMediaAssets(request.payload.kind);
    case 'assets:import':
      return services.assets.importMediaAssets(request.payload);
    case 'assets:rename':
      return services.assets.renameMediaAsset(
        request.payload.id,
        request.payload.name,
      );
    case 'assets:delete':
      await services.assets.deleteMediaAsset(request.payload.id);
      return { id: request.payload.id };
    case 'works:list':
      return services.store.listWorks();
    case 'works:delete':
      await services.deleteWork(request.payload.id);
      return undefined;
    case 'works:download':
      return services.downloadWork(request.payload.id);
    case 'works:rename':
      return services.store.renameWork(request.payload.id, request.payload.title);
    case 'works:setFavorite':
      return services.setFavorite(request.payload.id, request.payload.favorite);
    case 'works:reveal':
      await services.revealWork(request.payload.id);
      return undefined;
    case 'comfy:health':
      return services.comfy.health();
    case 'comfy:start':
      return services.startComfy();
    case 'comfy:open':
      await services.openComfy();
      return undefined;
    case 'environment:getState':
      return services.environment.getState();
    case 'environment:selectExistingRoot':
      return services.environment.selectExistingRoot();
    case 'environment:import':
      return services.environment.importExisting(request.payload);
    case 'environment:detect':
      return services.environment.detect(request.payload.installRoot);
    case 'environment:start':
      return services.environment.start(request.payload);
    case 'environment:retry':
      return services.environment.retry(request.payload);
    case 'environment:cancel':
      return services.environment.cancel();
    case 'environment:validate':
      return services.environment.validate();
    case 'hardware:detect':
      return services.hardware.detect();
    case 'hardware:recommend':
      return services.hardware.recommend(request.payload);
    case 'hardware:reset':
      return services.hardware.reset(request.payload.mode);
    case 'hardware:apply':
      return services.hardware.apply(request.payload);
  }
}

export function registerIpc(
  services: IpcServices,
  registry: IpcHandlerRegistry = electronIpcRegistry,
): void {
  const schema = createIpcSchema();

  for (const channel of IPC_CHANNELS) {
    registry.handle(channel, async (
      payload: unknown,
      context?: IpcHandlerContext,
    ) => {
      const request = schema.parse({ channel, payload });
      return dispatch(request, services, context);
    });
  }
}
