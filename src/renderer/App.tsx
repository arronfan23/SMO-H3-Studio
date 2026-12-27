import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clapperboard,
  FolderOpen,
  Image,
  Library,
  Mic,
  MessageCircle,
  Music,
  Settings,
  Users,
  Video,
} from 'lucide-react';
import type {
  Avatar,
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
  Work,
} from '../shared/types';
import type { ImageReuseParameters } from '../shared/image-reuse';
import { AvatarsPage } from './AvatarsPage';
import { EnvironmentWizard } from './EnvironmentWizard';
import { MediaAssetsPage } from './MediaAssetsPage';
import { SettingsPage } from './SettingsPage';
import { StudioPage } from './StudioPage';
import { useEnvironment } from './useEnvironment';
import { WindowResizeHandles } from './WindowResizeHandles';
import { WindowTitlebar } from './WindowTitlebar';
import { WorksPage } from './WorksPage';
import { SanmaoPage } from './SanmaoPage';
import { ReleaseNotesDialog } from './ReleaseNotesDialog';
import { errorMessage } from './ui';

const NAVIGATION = [
  { id: 'studio', label: '制作台', icon: Clapperboard },
  { id: 'sanmao', label: '三脚猫', icon: MessageCircle },
  { id: 'assets', label: '数字资产', icon: Library },
  { id: 'works', label: '我的作品', icon: FolderOpen },
  { id: 'settings', label: '设置', icon: Settings },
] as const;

type PageId = 'studio' | 'sanmao' | 'avatars' | 'asset-image' | 'asset-audio' | 'works' | 'settings';
export type StudioMode = 'speech' | 'image' | 'video';

const STUDIO_NAVIGATION = [
  { mode: 'speech', label: '语音', icon: Mic },
  { mode: 'image', label: '图像', icon: Image },
  { mode: 'video', label: '视频', icon: Video },
] as const;

function handleDirectoryKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  const target = event.target instanceof HTMLElement
    ? event.target.closest<HTMLButtonElement>('.nav-item')
    : null;
  if (target?.hasAttribute('aria-expanded')) {
    if (event.key === 'ArrowRight' && target.getAttribute('aria-expanded') === 'false') {
      event.preventDefault();
      target.click();
      return;
    }
    if (event.key === 'ArrowLeft' && target.getAttribute('aria-expanded') === 'true') {
      event.preventDefault();
      target.click();
      return;
    }
  } else if (event.key === 'ArrowLeft' && target !== null) {
    event.preventDefault();
    event.currentTarget.querySelector<HTMLButtonElement>(':scope > .nav-item')?.focus();
    return;
  }

  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('.nav-item'),
  ).filter((button) => button.tabIndex !== -1 && !button.disabled && !button.closest('[hidden]'));
  if (buttons.length === 0) return;
  event.preventDefault();
  const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let nextIndex = 0;
  if (event.key === 'End') nextIndex = buttons.length - 1;
  if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1 + buttons.length) % buttons.length;
  if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
  buttons[nextIndex].focus();
}

export type StudioIntent = {
  token: number;
  mode: 'video';
  videoMode: 'audio';
  audioPath: string;
};

export type ImageStudioIntent = {
  token: number;
  parameters: ImageReuseParameters;
};

interface StudioApplicationProps {
  initialModelDirectory: string;
}

function StudioApplication({ initialModelDirectory }: StudioApplicationProps) {
  const [page, setPage] = useState<PageId>('studio');
  const [sanmaoVisited, setSanmaoVisited] = useState(false);
  const [avatarsVisited, setAvatarsVisited] = useState(false);
  const [imageAssetsVisited, setImageAssetsVisited] = useState(false);
  const [audioAssetsVisited, setAudioAssetsVisited] = useState(false);
  const [settingsService, setSettingsService] = useState<'polish' | 'sanmao'>('polish');
  const [studioMode, setStudioMode] = useState<StudioMode>('video');
  const [studioExpanded, setStudioExpanded] = useState(true);
  const [assetsExpanded, setAssetsExpanded] = useState(true);
  const [avatars, setAvatars] = useState<Avatar[]>([]);
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>([]);
  const [mediaAssetsLoading, setMediaAssetsLoading] = useState(true);
  const [mediaAssetsError, setMediaAssetsError] = useState<string | null>(null);
  const [selectedAvatarId, setSelectedAvatarId] = useState<string | null>(null);
  const [avatarsLoading, setAvatarsLoading] = useState(true);
  const [avatarsError, setAvatarsError] = useState<string | null>(null);
  const [modelDirectory, setModelDirectory] = useState(initialModelDirectory);
  const [studioIntent, setStudioIntent] = useState<StudioIntent | null>(null);
  const [imageIntent, setImageIntent] = useState<ImageStudioIntent | null>(null);
  const studioIntentTokenRef = useRef(0);
  const mediaAssetsRequestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    if (page === 'sanmao') setSanmaoVisited(true);
    if (page === 'avatars') setAvatarsVisited(true);
    if (page === 'asset-image') setImageAssetsVisited(true);
    if (page === 'asset-audio') setAudioAssetsVisited(true);
  }, [page]);

  const refreshAvatars = useCallback(async (preferredId?: string): Promise<void> => {
    try {
      const result = await window.smo.avatars.list();
      if (!mountedRef.current) {
        return;
      }
      setAvatars(result);
      setSelectedAvatarId((current) => {
        if (preferredId && result.some((avatar) => avatar.id === preferredId)) {
          return preferredId;
        }
        if (current && result.some((avatar) => avatar.id === current)) {
          return current;
        }
        return result[0]?.id ?? null;
      });
      setAvatarsError(null);
    } catch (error) {
      if (mountedRef.current) {
        setAvatarsError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setAvatarsLoading(false);
      }
    }
  }, []);

  const refreshMediaAssets = useCallback(async (): Promise<void> => {
    const requestId = ++mediaAssetsRequestRef.current;
    setMediaAssetsLoading(true);
    try {
      const result = await window.smo.assets.list();
      if (mountedRef.current && mediaAssetsRequestRef.current === requestId) {
        setMediaAssets(result);
        setMediaAssetsError(null);
      }
    } catch (error) {
      if (mountedRef.current && mediaAssetsRequestRef.current === requestId) {
        setMediaAssetsError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current && mediaAssetsRequestRef.current === requestId) {
        setMediaAssetsLoading(false);
      }
    }
  }, []);

  const importMediaAssets = useCallback(async (
    kind: MediaAssetKind,
    files: File[],
  ): Promise<MediaAssetImportResult[]> => {
    const results: Array<MediaAssetImportResult | null> = files.map(() => null);
    const authorized: Array<{ index: number; path: string }> = [];
    await Promise.all(files.map(async (file, index) => {
      try {
        const path = kind === 'image'
          ? await window.smo.files.authorizeDroppedImage(file)
          : await window.smo.files.authorizeDroppedAudio(file);
        authorized.push({ index, path });
      } catch (error) {
        results[index] = {
          asset: null,
          sourcePath: file.name,
          error: errorMessage(error),
          duplicate: false,
        };
      }
    }));
    authorized.sort((left, right) => left.index - right.index);

    if (authorized.length > 0) {
      try {
        const imported = await window.smo.assets.import({
          kind,
          filePaths: authorized.map((item) => item.path),
        });
        authorized.forEach((item, index) => {
          results[item.index] = imported[index] ?? {
            asset: null,
            sourcePath: item.path,
            error: '导入服务未返回此文件的结果',
            duplicate: false,
          };
        });
      } catch (error) {
        authorized.forEach((item) => {
          results[item.index] = {
            asset: null,
            sourcePath: item.path,
            error: errorMessage(error),
            duplicate: false,
          };
        });
      }
      await refreshMediaAssets();
    }

    return results.map((result, index) => result ?? {
      asset: null,
      sourcePath: files[index].name,
      error: '未获得文件导入结果',
      duplicate: false,
    });
  }, [refreshMediaAssets]);

  const renameMediaAsset = useCallback(async (id: string, name: string): Promise<void> => {
    const renamed = await window.smo.assets.rename({ id, name });
    if (mountedRef.current) {
      setMediaAssets((current) =>
        current.map((asset) => asset.id === id ? renamed : asset),
      );
    }
    await refreshMediaAssets();
  }, [refreshMediaAssets]);

  const deleteMediaAsset = useCallback(async (id: string): Promise<void> => {
    const deleted = await window.smo.assets.delete({ id });
    if (mountedRef.current) {
      setMediaAssets((current) => current.filter((asset) => asset.id !== deleted.id));
    }
    await refreshMediaAssets();
  }, [refreshMediaAssets]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshAvatars();
    void refreshMediaAssets();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshAvatars, refreshMediaAssets]);

  const avatarCreated = async (avatar: Avatar): Promise<void> => {
    setAvatars((current) => [avatar, ...current.filter((item) => item.id !== avatar.id)]);
    setSelectedAvatarId(avatar.id);
    await refreshAvatars(avatar.id);
  };

  const importImageAsAvatar = async (work: Work): Promise<void> => {
    if (work.outputPath === null) {
      return;
    }
    const avatar = await window.smo.avatars.create({
      name: work.title?.trim() || work.id.slice(0, 8),
      photoPath: work.outputPath,
    });
    await avatarCreated(avatar);
    if (mountedRef.current) {
      setPage('avatars');
    }
  };

  const selectedAvatar = avatars.find((avatar) => avatar.id === selectedAvatarId) ?? null;

  const useSpeechInAudioDigitalHuman = (audioPath: string): void => {
    const token = ++studioIntentTokenRef.current;
    setStudioIntent({ token, mode: 'video', videoMode: 'audio', audioPath });
    setStudioMode('video');
    setPage('studio');
  };

  const reuseImageParameters = (parameters: ImageReuseParameters): void => {
    const token = ++studioIntentTokenRef.current;
    setImageIntent({ token, parameters });
    setStudioMode('image');
    setPage('studio');
  };

  const selectStudioMode = (mode: StudioMode): void => {
    setPage('studio');
    setStudioMode(mode);
  };
  const assetDirectoryActive = page === 'avatars' || page === 'asset-image' || page === 'asset-audio';

  return (
    <div className="app-frame">
      <WindowTitlebar />
      <WindowResizeHandles />
      <div className="app-shell">
        <aside className="sidebar">
          <div className="brand-lockup">
            <img src="./brand/icon.png" alt="SMO.H3 Studio 标志" width="42" height="42" />
            <div>
              <h1>SMO.H3 Studio</h1>
              <span>数字人制作台</span>
            </div>
          </div>
          <nav className="main-nav" aria-label="主导航">
            {NAVIGATION.map(({ id, label, icon: Icon }) =>
              id === 'studio' ? (
                <div key={id} className="nav-directory" onKeyDown={handleDirectoryKeyDown}>
                  <button
                    id="studio-nav-button"
                    type="button"
                    className={page === id ? 'nav-item nav-item-active' : 'nav-item'}
                    aria-current={page === id ? 'page' : undefined}
                    aria-expanded={studioExpanded}
                    aria-controls="studio-mode-navigation"
                    onClick={() => setStudioExpanded((expanded) => !expanded)}
                  >
                    <Icon size={18} aria-hidden="true" />
                    <span>{label}</span>
                    {studioExpanded ? (
                      <ChevronDown className="nav-chevron" size={16} aria-hidden="true" />
                    ) : (
                      <ChevronRight className="nav-chevron" size={16} aria-hidden="true" />
                    )}
                  </button>
                  <div
                    id="studio-mode-navigation"
                    className="nav-submenu"
                    role="group"
                    aria-label="制作模式"
                    hidden={!studioExpanded}
                  >
                    {STUDIO_NAVIGATION.map(({ mode, label: modeLabel, icon: ModeIcon }) => {
                      const active = page === 'studio' && studioMode === mode;
                      return (
                        <button
                          key={mode}
                          id={`studio-${mode}-button`}
                          type="button"
                          className={active ? 'nav-item nav-item-active' : 'nav-item'}
                          aria-current={active ? 'page' : undefined}
                          aria-controls={`${mode}-main-panel`}
                          tabIndex={studioExpanded ? 0 : -1}
                          onClick={() => selectStudioMode(mode)}
                        >
                          <ModeIcon size={17} aria-hidden="true" />
                          <span>{modeLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : id === 'assets' ? (
                <div key={id} className="nav-directory" onKeyDown={handleDirectoryKeyDown}>
                  <button
                    id="media-assets-nav-button"
                    type="button"
                    className={assetDirectoryActive ? 'nav-item nav-item-active' : 'nav-item'}
                    aria-current={assetDirectoryActive ? 'page' : undefined}
                    aria-expanded={assetsExpanded}
                    aria-controls="media-asset-navigation"
                    onClick={() => setAssetsExpanded((expanded) => !expanded)}
                  >
                    <Icon size={18} aria-hidden="true" />
                    <span>{label}</span>
                    {assetsExpanded ? (
                      <ChevronDown className="nav-chevron" size={16} aria-hidden="true" />
                    ) : (
                      <ChevronRight className="nav-chevron" size={16} aria-hidden="true" />
                    )}
                  </button>
                  <div
                    id="media-asset-navigation"
                    className="nav-submenu"
                    role="group"
                    aria-label="数字资产类型"
                    hidden={!assetsExpanded}
                  >
                    <button
                      id="media-asset-avatars-button"
                      type="button"
                      className={page === 'avatars' ? 'nav-item nav-item-active' : 'nav-item'}
                      aria-current={page === 'avatars' ? 'page' : undefined}
                      tabIndex={assetsExpanded ? 0 : -1}
                      onClick={() => setPage('avatars')}
                    >
                      <Users size={17} aria-hidden="true" />
                      <span>数字模特</span>
                    </button>
                    {([
                      { page: 'asset-image', kind: 'image', label: '图像素材', icon: Image },
                      { page: 'asset-audio', kind: 'audio', label: '音频素材', icon: Music },
                    ] as const).map(({ page: assetPage, kind, label: assetLabel, icon: AssetIcon }) => (
                      <button
                        key={assetPage}
                        id={`media-asset-${kind}-button`}
                        type="button"
                        className={page === assetPage ? 'nav-item nav-item-active' : 'nav-item'}
                        aria-current={page === assetPage ? 'page' : undefined}
                        aria-controls={`media-assets-${kind}-panel`}
                        tabIndex={assetsExpanded ? 0 : -1}
                        onClick={() => setPage(assetPage)}
                      >
                        <AssetIcon size={17} aria-hidden="true" />
                        <span>{assetLabel}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <button
                  key={id}
                  type="button"
                  className={page === id ? 'nav-item nav-item-active' : 'nav-item'}
                  aria-current={page === id ? 'page' : undefined}
                  onClick={() => setPage(id)}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ),
            )}
          </nav>
        </aside>
        <main className="main-content" data-media-picker-global-root>
          <div hidden={page !== 'studio'}>
            <StudioPage
              avatar={selectedAvatar}
              loading={avatarsLoading}
              error={avatarsError}
              modelDirectory={modelDirectory}
              onCreateAvatar={() => setPage('avatars')}
              onOpenWorks={() => setPage('works')}
              pageActive={page === 'studio'}
              intent={studioIntent}
              imageIntent={imageIntent}
              mode={studioMode}
              onModeChange={setStudioMode}
            />
          </div>
          {sanmaoVisited && (
            <div className="sanmao-page-host" hidden={page !== 'sanmao'}>
              <SanmaoPage
                active={page === 'sanmao'}
                onOpenSettings={() => {
                  setSettingsService('sanmao');
                  setPage('settings');
                }}
              />
            </div>
          )}
          {avatarsVisited && (
            <div id="media-assets-avatars-panel" hidden={page !== 'avatars'}>
              <AvatarsPage
                avatars={avatars}
                selectedAvatarId={selectedAvatarId}
                error={avatarsError}
                onSelect={setSelectedAvatarId}
                onCreated={avatarCreated}
                onChanged={refreshAvatars}
              />
            </div>
          )}
          {imageAssetsVisited && (
            <div id="media-assets-image-panel" hidden={page !== 'asset-image'}>
              <MediaAssetsPage
                kind="image"
                assets={mediaAssets.filter((asset) => asset.kind === 'image')}
                active={page === 'asset-image'}
                loading={mediaAssetsLoading}
                error={mediaAssetsError}
                onImport={(files) => importMediaAssets('image', files)}
                onRename={renameMediaAsset}
                onDelete={deleteMediaAsset}
              />
            </div>
          )}
          {audioAssetsVisited && (
            <div id="media-assets-audio-panel" hidden={page !== 'asset-audio'}>
              <MediaAssetsPage
                kind="audio"
                assets={mediaAssets.filter((asset) => asset.kind === 'audio')}
                active={page === 'asset-audio'}
                loading={mediaAssetsLoading}
                error={mediaAssetsError}
                onImport={(files) => importMediaAssets('audio', files)}
                onRename={renameMediaAsset}
                onDelete={deleteMediaAsset}
              />
            </div>
          )}
          {page === 'works' && (
            <WorksPage
              avatars={avatars}
              onUseSpeech={useSpeechInAudioDigitalHuman}
              onImportImage={importImageAsAvatar}
              onReuseImage={reuseImageParameters}
            />
          )}
          {page === 'settings' && (
            <SettingsPage
              modelDirectory={modelDirectory}
              onModelDirectoryChange={setModelDirectory}
              service={settingsService}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export function App() {
  const environment = useEnvironment();
  const config = environment.state?.config;

  if (config?.status === 'ready' && environment.state?.healthy) {
    return (
      <>
        <StudioApplication initialModelDirectory={config.modelDirectory} />
        <ReleaseNotesDialog />
      </>
    );
  }

  return (
    <>
      <EnvironmentWizard environment={environment} />
      <ReleaseNotesDialog />
    </>
  );
}
