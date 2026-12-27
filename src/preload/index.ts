import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { SmoApi } from '../shared/ipc';
import { parseSanmaoStreamEvent } from '../shared/sanmao';

const api: SmoApi = {
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion', {}),
  },
  avatars: {
    list: () => ipcRenderer.invoke('avatars:list', {}),
    create: (input) => ipcRenderer.invoke('avatars:create', input),
    update: (input) => ipcRenderer.invoke('avatars:update', input),
    delete: (id) => ipcRenderer.invoke('avatars:delete', { id }),
  },
  assets: {
    list: (input) => ipcRenderer.invoke('assets:list', input ?? {}),
    import: (input) => ipcRenderer.invoke('assets:import', input),
    rename: (input) => ipcRenderer.invoke('assets:rename', input),
    delete: (input) => ipcRenderer.invoke('assets:delete', input),
  },
  jobs: {
    start: (request) => ipcRenderer.invoke('jobs:start', request),
    retry: (id) => ipcRenderer.invoke('jobs:retry', { id }),
    cancel: (id) => ipcRenderer.invoke('jobs:cancel', id === undefined ? {} : { id }),
    getState: () => ipcRenderer.invoke('jobs:getState', {}),
  },
  speech: {
    getCapabilities: (speechMode) =>
      ipcRenderer.invoke('speech:getCapabilities', { speechMode }),
  },
  components: {
    getState: (id) => ipcRenderer.invoke('components:getState', { id }),
    restore: (id) => ipcRenderer.invoke('components:restore', { id }),
    install: (id) => ipcRenderer.invoke('components:install', { id }),
    cancel: async (id) => {
      await ipcRenderer.invoke('components:cancel', { id });
    },
  },
  imageModels: {
    list: () => ipcRenderer.invoke('imageModels:list', {}),
    getState: (modelId) => ipcRenderer.invoke('imageModels:getState', { modelId }),
    install: (modelId) => ipcRenderer.invoke('imageModels:install', { modelId }),
    cancel: async (modelId) => {
      await ipcRenderer.invoke('imageModels:cancel', { modelId });
    },
  },
  promptTemplates: {
    list: () => ipcRenderer.invoke('promptTemplates:list', {}),
    save: (input) => ipcRenderer.invoke('promptTemplates:save', input),
    delete: async (id) => {
      await ipcRenderer.invoke('promptTemplates:delete', { id });
    },
  },
  files: {
    selectImage: () => ipcRenderer.invoke('files:selectImage', {}),
    selectAudio: () => ipcRenderer.invoke('files:selectAudio', {}),
    authorizeDroppedImage: (file) =>
      ipcRenderer.invoke('files:authorizeDroppedImage', {
        // webUtils only accepts a real File from a drop event, which keeps
        // the renderer from authorizing arbitrary string paths.
        path: webUtils.getPathForFile(
          file as Parameters<typeof webUtils.getPathForFile>[0],
        ),
      }),
    authorizeDroppedAudio: (file) =>
      ipcRenderer.invoke('files:authorizeDroppedAudio', {
        path: webUtils.getPathForFile(
          file as Parameters<typeof webUtils.getPathForFile>[0],
        ),
      }),
    mediaUrl: (path) => ipcRenderer.invoke('files:mediaUrl', { path }),
    openFolder: (path) => ipcRenderer.invoke('files:openFolder', { path }),
  },
  recordings: {
    save: async (blob) =>
      ipcRenderer.invoke('recordings:save', {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        mimeType: blob.type,
      }),
    discard: (path) => ipcRenderer.invoke('recordings:discard', { path }),
  },
  llm: {
    saveProfile: (input) => ipcRenderer.invoke('llm:saveProfile', input),
    getProfile: () => ipcRenderer.invoke('llm:getProfile', {}),
    listModels: (input) => ipcRenderer.invoke('llm:listModels', input),
    testModel: (input) => ipcRenderer.invoke('llm:testModel', input),
    polish: (request) => ipcRenderer.invoke('llm:polish', request),
  },
  sanmao: {
    getProfile: () => ipcRenderer.invoke('sanmao:getProfile', {}),
    saveProfile: (input) => ipcRenderer.invoke('sanmao:saveProfile', input),
    testConnection: (input) => ipcRenderer.invoke('sanmao:testConnection', input),
    listModels: (input) => ipcRenderer.invoke('sanmao:listModels', input),
    listConversations: () => ipcRenderer.invoke('sanmao:listConversations', {}),
    getConversation: (conversationId) => ipcRenderer.invoke(
      'sanmao:getConversation',
      { conversationId },
    ),
    saveDraft: (input) => ipcRenderer.invoke('sanmao:saveDraft', input),
    deleteConversation: (conversationId) => ipcRenderer.invoke(
      'sanmao:deleteConversation',
      { conversationId },
    ),
    selectAttachments: (conversationId, existingIds) => ipcRenderer.invoke(
      'sanmao:selectAttachments',
      { conversationId, existingIds },
    ),
    authorizeDroppedAttachments: (files, conversationId, existingIds) => ipcRenderer.invoke(
      'sanmao:authorizeDroppedAttachments',
      {
        paths: files.map((file) => webUtils.getPathForFile(
          file as Parameters<typeof webUtils.getPathForFile>[0],
        )),
        conversationId,
        existingIds,
      },
    ),
    send: (input) => ipcRenderer.invoke('sanmao:send', {
      ...input,
      attachments: input.attachments?.map(({ id }) => ({ id })),
    }),
    cancel: (replyId) => ipcRenderer.invoke('sanmao:cancel', { replyId }),
    subscribe: (listener) => {
      const receive = (_event: unknown, payload: unknown) => {
        listener(parseSanmaoStreamEvent(payload));
      };
      ipcRenderer.on('sanmao:stream', receive);
      return () => ipcRenderer.off('sanmao:stream', receive);
    },
  },
  comfy: {
    health: () => ipcRenderer.invoke('comfy:health', {}),
    start: () => ipcRenderer.invoke('comfy:start', {}),
    open: () => ipcRenderer.invoke('comfy:open', {}),
  },
  environment: {
    getState: () => ipcRenderer.invoke('environment:getState', {}),
    selectExistingRoot: () =>
      ipcRenderer.invoke('environment:selectExistingRoot', {}),
    importExisting: (input) => ipcRenderer.invoke('environment:import', input),
    detect: (installRoot) =>
      ipcRenderer.invoke(
        'environment:detect',
        installRoot === undefined ? {} : { installRoot },
      ),
    start: (input) => ipcRenderer.invoke('environment:start', input),
    retry: (input) => ipcRenderer.invoke('environment:retry', input),
    cancel: () => ipcRenderer.invoke('environment:cancel', {}),
    validate: () => ipcRenderer.invoke('environment:validate', {}),
  },
  hardware: {
    detect: () => ipcRenderer.invoke('hardware:detect', {}),
    recommend: (input) => ipcRenderer.invoke('hardware:recommend', input),
    reset: (mode) => ipcRenderer.invoke('hardware:reset', { mode }),
    apply: (request) => ipcRenderer.invoke('hardware:apply', request),
  },
  works: {
    delete: (id) => ipcRenderer.invoke('works:delete', { id }),
    download: (id) => ipcRenderer.invoke('works:download', { id }),
    list: () => ipcRenderer.invoke('works:list', {}),
    rename: (input) => ipcRenderer.invoke('works:rename', input),
    reveal: async (input) => {
      await ipcRenderer.invoke('works:reveal', input ?? {});
    },
    setFavorite: (id, favorite) =>
      ipcRenderer.invoke('works:setFavorite', { id, favorite }),
  },
  window: {
    minimize: () => ipcRenderer.invoke('window:minimize', {}),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize', {}),
    close: () => ipcRenderer.invoke('window:close', {}),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized', {}),
    beginResize: (direction, cursor) =>
      ipcRenderer.invoke(
        'window:begin-resize',
        cursor ? { direction, cursor } : { direction },
      ),
    resize: (direction, cursor) =>
      ipcRenderer.invoke(
        'window:resize',
        cursor ? { direction, cursor } : { direction },
      ),
    endResize: () => ipcRenderer.invoke('window:end-resize', {}),
  },
};

for (const domain of Object.values(api)) {
  Object.freeze(domain);
}
Object.freeze(api);

contextBridge.exposeInMainWorld('smo', api);
