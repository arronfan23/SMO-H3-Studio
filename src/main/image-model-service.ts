import { downloadFile as defaultDownloadFile } from './download';
import type { ImageRuntimeInspection } from './environment-setup';
import {
  MediaComponentService,
  type ImageRuntimeInspectionContext,
} from './media-components';
import {
  IMAGE_MODEL_IDS,
  loadImageModelRegistry,
  type ImageModelDefinition,
  type ImageModelId,
  type ImageModelState,
} from '../shared/image-models';
import type { MediaComponentState } from '../shared/media-components';

type ComponentAdapter = Pick<
  MediaComponentService,
  'getState' | 'restore' | 'install' | 'cancel'
>;
type DownloadFile = typeof defaultDownloadFile;

interface InstallFlight {
  controller: AbortController;
  started: boolean;
  promise?: Promise<ImageModelState>;
}

export interface ImageModelServiceOptions {
  dataDirectory: string;
  mediaComponents: ComponentAdapter;
  modelDirectory: string | (() => string);
  inspectImageRuntime: (
    definition: ImageModelDefinition,
    context: ImageRuntimeInspectionContext,
  ) => ImageRuntimeInspection | Promise<ImageRuntimeInspection>;
  definitions?: ImageModelDefinition[];
  downloadFile?: DownloadFile;
  downloadRetryDelay?: (attempt: number) => Promise<void>;
}

export class ImageModelService {
  private readonly definitions: ImageModelDefinition[];
  private readonly adapters = new Map<ImageModelId, ComponentAdapter>();
  private readonly installFlights = new Map<ImageModelId, InstallFlight>();
  private externalInstallTail: Promise<void> = Promise.resolve();

  constructor(options: ImageModelServiceOptions) {
    const definitions = options.definitions ?? loadImageModelRegistry();
    if (
      definitions.length !== IMAGE_MODEL_IDS.length ||
      IMAGE_MODEL_IDS.some((id, index) => definitions[index]?.id !== id)
    ) {
      throw new Error('Image model definitions must match the supported registry order');
    }
    this.definitions = definitions;

    for (const definition of definitions) {
      if (definition.id === 'qwen-image-2.1') {
        this.adapters.set(definition.id, options.mediaComponents);
        continue;
      }
      this.adapters.set(
        definition.id,
        new MediaComponentService({
          dataDirectory: options.dataDirectory,
          modelDirectory: options.modelDirectory,
          manifest: {
            version: 1,
            components: {
              image: {
                id: 'image',
                target: 'comfy-models',
                revisions: { [definition.source]: definition.revision },
                files: definition.files,
                totalBytes: definition.totalBytes,
              },
            },
          },
          inspectImageRuntime: (context) =>
            options.inspectImageRuntime(definition, context),
          downloadSourcePolicy: 'official-only',
          ...(options.downloadFile ? { downloadFile: options.downloadFile } : {}),
          ...(options.downloadRetryDelay
            ? { downloadRetryDelay: options.downloadRetryDelay }
            : {}),
        }),
      );
    }
  }

  list(): ImageModelDefinition[] {
    return this.definitions.map((definition) => ({
      ...definition,
      tags: [...definition.tags],
      requiredNodes: [...definition.requiredNodes],
      files: definition.files.map((file) => ({ ...file })),
    }));
  }

  getState(modelId: ImageModelId): ImageModelState {
    const state = this.snapshot(modelId, this.adapter(modelId).getState('image'));
    const flight = this.installFlights.get(modelId);
    if (flight && !flight.started) {
      if (flight.controller.signal.aborted) {
        return {
          ...state,
          status: 'missing',
          downloadedBytes: 0,
          currentFile: null,
          error: null,
          active: false,
        };
      }
      return {
        ...state,
        status: 'installing',
        downloadedBytes: 0,
        currentFile: null,
        error: null,
        active: true,
      };
    }
    return state;
  }

  async restore(modelId: ImageModelId): Promise<ImageModelState> {
    const flight = this.installFlights.get(modelId);
    if (flight?.promise) await flight.promise.catch(() => undefined);
    const state = await this.adapter(modelId).restore('image');
    return this.snapshot(modelId, state);
  }

  async install(modelId: ImageModelId): Promise<ImageModelState> {
    if (modelId !== 'qwen-image-2.1') return this.installExternal(modelId);
    return this.installQwen(modelId);
  }

  cancel(modelId: ImageModelId): void {
    const flight = this.installFlights.get(modelId);
    if (flight) {
      flight.controller.abort(
        new Error(`Image model ${modelId} installation cancelled`),
      );
      if (flight.started) this.adapter(modelId).cancel('image');
      return;
    }
    this.adapter(modelId).cancel('image');
  }

  cancelAll(): void {
    for (const modelId of IMAGE_MODEL_IDS) {
      const hasInstallFlight = this.installFlights.has(modelId);
      const adapterState = this.adapter(modelId).getState('image');
      // Preserve the legacy Qwen close hook; idle external adapters need no signal.
      if (
        modelId === 'qwen-image-2.1' ||
        hasInstallFlight ||
        adapterState.active ||
        adapterState.status === 'checking'
      ) {
        this.cancel(modelId);
        const flight = this.installFlights.get(modelId);
        if (
          flight &&
          !flight.started &&
          adapterState.status === 'checking'
        ) {
          this.adapter(modelId).cancel('image');
        }
      }
    }
  }

  private adapter(modelId: ImageModelId): ComponentAdapter {
    const adapter = this.adapters.get(modelId);
    if (!adapter) throw new Error(`Unknown image model: ${modelId}`);
    return adapter;
  }

  private snapshot(
    modelId: ImageModelId,
    state: MediaComponentState,
  ): ImageModelState {
    return { ...state, modelId };
  }

  private installQwen(modelId: 'qwen-image-2.1'): Promise<ImageModelState> {
    if (this.installFlights.has(modelId)) {
      throw new Error(`Image model ${modelId} is already installing`);
    }
    const flight: InstallFlight = {
      controller: new AbortController(),
      started: true,
    };
    this.installFlights.set(modelId, flight);
    const operation = (async () => {
      try {
        const state = await this.adapter(modelId).install('image');
        return this.snapshot(modelId, state);
      } finally {
        if (this.installFlights.get(modelId) === flight) {
          this.installFlights.delete(modelId);
        }
      }
    })();
    flight.promise = operation;
    return operation;
  }

  private installExternal(
    modelId: Exclude<ImageModelId, 'qwen-image-2.1'>,
  ): Promise<ImageModelState> {
    if (this.installFlights.has(modelId)) {
      throw new Error(`Image model ${modelId} is already installing`);
    }
    const previous = this.externalInstallTail;
    let release!: () => void;
    const turn = new Promise<void>((resolveTurn) => {
      release = resolveTurn;
    });
    this.externalInstallTail = previous.then(() => turn);
    const flight: InstallFlight = {
      controller: new AbortController(),
      started: false,
    };
    this.installFlights.set(modelId, flight);
    const operation = (async () => {
      try {
        // The existing downloader writes source/ledger metadata outside downloadFile.
        // Serialize complete Krea/Anima installs so shared VAE artifacts are covered.
        await this.waitForTurn(previous, flight.controller.signal);
        flight.controller.signal.throwIfAborted();
        flight.started = true;
        const state = await this.adapter(modelId).install('image');
        return this.snapshot(modelId, state);
      } finally {
        release();
        if (this.installFlights.get(modelId) === flight) {
          this.installFlights.delete(modelId);
        }
      }
    })();
    flight.promise = operation;
    return operation;
  }

  private async waitForTurn(
    previous: Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('Download cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([previous, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
