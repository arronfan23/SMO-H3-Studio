import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  FileImage,
  FolderOpen,
  Music,
  Pencil,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
} from '../shared/types';
import { useMediaUrl } from './useMediaUrl';
import { errorMessage, fileName, parentPath } from './ui';

const PAGE_COPY = {
  image: {
    title: '图像素材',
    item: '图像',
    accept: '.png,.jpg,.jpeg,.webp',
    empty: '导入或拖放图像后，会在这里统一显示。',
  },
  audio: {
    title: '音频素材',
    item: '音频',
    accept: '.wav,.mp3,.flac,.ogg,.m4a',
    empty: '导入或拖放音频后，会在这里统一显示。',
  },
} as const;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes;
  let unit: (typeof units)[number] = 'KB';
  for (const nextUnit of units) {
    value /= 1024;
    unit = nextUnit;
    if (value < 1024) break;
  }
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${unit}`;
}

function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const wholeSeconds = Math.floor(seconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const remainder = wholeSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function trapDialogTabKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'Tab') return;
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      'input, button',
    ),
  ).filter((control) => !control.disabled && control.tabIndex !== -1);
  if (controls.length === 0) {
    event.preventDefault();
    return;
  }
  const first = controls[0];
  const last = controls[controls.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

interface AssetItemProps {
  asset: MediaAsset;
  duration?: number;
  onPreview: (asset: MediaAsset, url: string, trigger: HTMLButtonElement) => void;
  onRename: (asset: MediaAsset, trigger: HTMLButtonElement) => void;
  onDelete: (asset: MediaAsset, trigger: HTMLButtonElement) => void;
  onOpenFolder: (asset: MediaAsset) => void;
  onDuration: (id: string, duration: number) => void;
}

function AssetAudio({
  asset,
  url,
  onDuration,
}: {
  asset: MediaAsset;
  url: string;
  onDuration: (id: string, duration: number) => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.pause();
  }, []);

  return (
    <audio
      ref={audioRef}
      aria-label={`试听 ${asset.name}`}
      controls
      preload="metadata"
      src={url}
      onLoadedMetadata={(event) => {
        if (Number.isFinite(event.currentTarget.duration)) {
          onDuration(asset.id, event.currentTarget.duration);
        }
      }}
    />
  );
}

function AssetItem({
  asset,
  duration,
  onPreview,
  onRename,
  onDelete,
  onOpenFolder,
  onDuration,
}: AssetItemProps) {
  const { url, error } = useMediaUrl(asset.path);
  const isImage = asset.kind === 'image';

  return (
    <article className={isImage ? 'media-asset-item' : 'media-asset-item media-asset-audio-item'}>
      {isImage && (
        <div className="media-asset-image-frame">
          {error ? (
            <p className="form-error" role="alert">图像读取失败：{error}</p>
          ) : url === null ? (
            <div className="media-asset-media-loading">
              <FileImage size={22} aria-hidden="true" />
              <span>正在读取图像…</span>
            </div>
          ) : (
            <button
              className="media-asset-preview-button"
              type="button"
              aria-label={`放大预览 ${asset.name}`}
              title="放大预览"
              onClick={(event) => onPreview(asset, url, event.currentTarget)}
            >
              <img className="media-asset-image" src={url} alt={asset.name} />
            </button>
          )}
        </div>
      )}
      <div className="media-asset-copy">
        <h3>{asset.name}</h3>
        <div className="media-asset-meta">
          {!isImage && <span>{formatDuration(duration)}</span>}
          <span>{formatBytes(asset.sizeBytes)}</span>
          <time dateTime={asset.createdAt}>
            {new Date(asset.createdAt).toLocaleDateString('zh-CN')}
          </time>
        </div>
      </div>
      {!isImage && (
        <div className="media-asset-audio-player">
          {error ? (
            <p className="form-error" role="alert">音频读取失败：{error}</p>
          ) : url === null ? (
            <div className="media-asset-media-loading">正在读取音频…</div>
          ) : (
            <AssetAudio asset={asset} url={url} onDuration={onDuration} />
          )}
        </div>
      )}
      <div className="media-asset-actions">
        <button
          className="button button-secondary button-icon"
          type="button"
          aria-label={`打开目录 ${asset.name}`}
          title="打开受管目录"
          onClick={() => onOpenFolder(asset)}
        >
          <FolderOpen size={16} aria-hidden="true" />
        </button>
        <button
          className="button button-secondary button-icon"
          type="button"
          aria-label={`重命名 ${asset.name}`}
          title="重命名"
          onClick={(event) => onRename(asset, event.currentTarget)}
        >
          <Pencil size={16} aria-hidden="true" />
        </button>
        <button
          className="button button-secondary button-icon"
          type="button"
          aria-label={`删除 ${asset.name}`}
          title="删除"
          onClick={(event) => onDelete(asset, event.currentTarget)}
        >
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}

interface MediaAssetsPageProps {
  kind: MediaAssetKind;
  assets: MediaAsset[];
  active?: boolean;
  loading?: boolean;
  error?: string | null;
  onImport: (files: File[]) => Promise<MediaAssetImportResult[]>;
  onRename: (id: string, name: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function MediaAssetsPage({
  kind,
  assets,
  active = true,
  loading = false,
  error: listError = null,
  onImport,
  onRename,
  onDelete,
}: MediaAssetsPageProps) {
  const copy = PAGE_COPY[kind];
  const [query, setQuery] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResults, setImportResults] = useState<MediaAssetImportResult[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [preview, setPreview] = useState<{ asset: MediaAsset; url: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<MediaAsset | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<MediaAsset | null>(null);
  const [mutationLoading, setMutationLoading] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const renameTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const importRequestRef = useRef(0);
  const mountedRef = useRef(true);

  const pauseAudio = (): void => {
    pageRef.current?.querySelectorAll('audio').forEach((audio) => audio.pause());
  };

  useEffect(() => {
    if (!active) pauseAudio();
  }, [active]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pageRef.current?.querySelectorAll('audio').forEach((audio) => audio.pause());
    };
  }, []);

  const filteredAssets = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized.length === 0) return assets;
    return assets.filter((asset) => asset.name.toLocaleLowerCase().includes(normalized));
  }, [assets, query]);

  const runImport = async (files: File[]): Promise<void> => {
    if (files.length === 0 || importing) return;
    const requestId = ++importRequestRef.current;
    setImporting(true);
    setImportError(null);
    setImportResults([]);
    try {
      const results = await onImport(files);
      if (mountedRef.current && importRequestRef.current === requestId) {
        setImportResults(results);
      }
    } catch (error) {
      if (mountedRef.current && importRequestRef.current === requestId) {
        setImportError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current && importRequestRef.current === requestId) {
        setImporting(false);
      }
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDropActive(false);
    if (!importing) void runImport(Array.from(event.dataTransfer.files));
  };

  const openPreview = (
    asset: MediaAsset,
    url: string,
    trigger: HTMLButtonElement,
  ): void => {
    previewTriggerRef.current = trigger;
    setPreview({ asset, url });
  };

  const closePreview = (): void => {
    setPreview(null);
    previewTriggerRef.current?.focus();
    previewTriggerRef.current = null;
  };

  const openRename = (asset: MediaAsset, trigger: HTMLButtonElement): void => {
    renameTriggerRef.current = trigger;
    setRenameTarget(asset);
    setRenameValue(asset.name);
    setMutationError(null);
  };

  const closeRename = (): void => {
    setRenameTarget(null);
    setMutationError(null);
    const trigger = renameTriggerRef.current;
    renameTriggerRef.current = null;
    if (trigger?.isConnected) {
      trigger.focus();
    } else if (searchInputRef.current !== null) {
      searchInputRef.current.focus();
    } else {
      pageRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
  };

  const saveRename = async (): Promise<void> => {
    if (renameTarget === null || mutationLoading) return;
    const name = renameValue.trim();
    if (name.length === 0) {
      setMutationError('素材名称不能为空');
      return;
    }
    setMutationLoading(true);
    setMutationError(null);
    try {
      await onRename(renameTarget.id, name);
      if (mountedRef.current) closeRename();
    } catch (error) {
      if (mountedRef.current) setMutationError(errorMessage(error));
    } finally {
      if (mountedRef.current) setMutationLoading(false);
    }
  };

  const openDelete = (asset: MediaAsset, trigger: HTMLButtonElement): void => {
    deleteTriggerRef.current = trigger;
    setDeleteTarget(asset);
    setMutationError(null);
  };

  const closeDelete = (): void => {
    setDeleteTarget(null);
    setMutationError(null);
    const trigger = deleteTriggerRef.current;
    deleteTriggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
    else pageRef.current?.focus();
  };

  const confirmDelete = async (): Promise<void> => {
    if (deleteTarget === null || mutationLoading) return;
    setMutationLoading(true);
    setMutationError(null);
    try {
      await onDelete(deleteTarget.id);
      if (mountedRef.current) closeDelete();
    } catch (error) {
      if (mountedRef.current) setMutationError(errorMessage(error));
    } finally {
      if (mountedRef.current) setMutationLoading(false);
    }
  };

  const openFolder = async (asset: MediaAsset): Promise<void> => {
    setActionError(null);
    try {
      await window.smo.files.openFolder(parentPath(asset.path));
    } catch (error) {
      if (mountedRef.current) {
        setActionError(`无法打开${asset.name}所在目录：${errorMessage(error)}`);
      }
    }
  };

  const handleMutationDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!mutationLoading) {
        if (renameTarget !== null) closeRename();
        if (deleteTarget !== null) closeDelete();
      }
      return;
    }
    trapDialogTabKeyDown(event);
  };

  return (
    <div className="standard-page media-assets-page" ref={pageRef} tabIndex={-1}>
      <header className="page-header media-assets-header">
        <div>
          <span className="page-kicker">数字资产</span>
          <h2>{copy.title}</h2>
        </div>
        <div className="media-assets-header-actions">
          {listError === null && <span>{assets.length} 项</span>}
          <button
            className="button button-primary"
            type="button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={16} aria-hidden="true" />
            {importing ? '正在导入…' : `导入${copy.item}`}
          </button>
          <input
            ref={fileInputRef}
            className="sr-only"
            type="file"
            accept={copy.accept}
            multiple
            tabIndex={-1}
            aria-label={`选择要导入的${copy.title}`}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              void runImport(files);
            }}
          />
        </div>
      </header>

      <div className="media-assets-toolbar">
        <div
          className="media-asset-dropzone"
          role="group"
          aria-label={`${copy.title}拖放区`}
          aria-disabled={importing}
          data-drop-active={dropActive}
          onDragOver={(event) => {
            event.preventDefault();
            if (!importing) setDropActive(true);
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (!(next instanceof Node && event.currentTarget.contains(next))) {
              setDropActive(false);
            }
          }}
          onDrop={handleDrop}
        >
          <Upload size={20} aria-hidden="true" />
          <span>拖放{copy.title}到这里</span>
          <small>{importing ? '正在处理本批文件' : '可一次导入多个文件'}</small>
        </div>
        <div className="media-asset-search">
          <Search size={16} aria-hidden="true" />
          <label className="sr-only" htmlFor={`media-asset-search-${kind}`}>
            搜索{copy.title}
          </label>
          <input
            ref={searchInputRef}
            id={`media-asset-search-${kind}`}
            type="text"
            value={query}
            autoComplete="off"
            placeholder={`搜索${copy.title}`}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {listError && (
        <p className="form-error media-asset-list-message" role="alert">
          <strong>素材读取失败</strong>：{listError}
        </p>
      )}
      {actionError && <p className="form-error media-asset-list-message" role="alert">{actionError}</p>}
      {importError && <p className="form-error media-asset-list-message" role="alert">{importError}</p>}
      {importResults.length > 0 && (
        <div className="media-asset-import-results" aria-live="polite">
          {importResults.map((result, index) => {
            const name = fileName(result.sourcePath);
            return result.error !== null ? (
              <p className="form-error" role="alert" key={`${result.sourcePath}-${index}`}>
                {name}：{result.error}
              </p>
            ) : (
              <p className="form-notice" key={`${result.sourcePath}-${index}`}>
                {name}：{result.duplicate ? '已存在，未重复添加' : '已导入'}
              </p>
            );
          })}
        </div>
      )}

      {listError !== null && assets.length === 0 ? null : loading && assets.length === 0 ? (
        <div className="page-state">正在读取{copy.title}…</div>
      ) : filteredAssets.length === 0 ? (
        <div className="empty-state media-asset-empty">
          {kind === 'image' ? (
            <FileImage size={30} aria-hidden="true" />
          ) : (
            <Music size={30} aria-hidden="true" />
          )}
          {query.trim().length > 0 && assets.length > 0 ? (
            <>
              <h3>没有匹配的{copy.title}</h3>
              <p>换一个关键词，或清除当前搜索。</p>
              <button className="button button-secondary" type="button" onClick={() => setQuery('')}>
                <X size={16} aria-hidden="true" /> 清除搜索
              </button>
            </>
          ) : (
            <>
              <h3>暂无{copy.title}</h3>
              <p>{copy.empty}</p>
            </>
          )}
        </div>
      ) : (
        <section
          className={kind === 'image' ? 'media-asset-image-grid' : 'media-asset-audio-list'}
          aria-label={`${copy.title}列表`}
        >
          {filteredAssets.map((asset) => (
            <AssetItem
              key={asset.id}
              asset={asset}
              duration={durations[asset.id]}
              onPreview={openPreview}
              onRename={openRename}
              onDelete={openDelete}
              onOpenFolder={(item) => void openFolder(item)}
              onDuration={(id, duration) =>
                setDurations((current) => ({ ...current, [id]: duration }))
              }
            />
          ))}
        </section>
      )}

      {preview !== null && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`预览 ${preview.asset.name}`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closePreview();
              return;
            }
            trapDialogTabKeyDown(event);
          }}
        >
          <div className="modal-card media-asset-preview-card">
            <div className="media-asset-preview-heading">
              <h3>{preview.asset.name}</h3>
              <button
                className="button button-secondary button-icon"
                type="button"
                aria-label="关闭预览"
                title="关闭预览"
                autoFocus
                onClick={closePreview}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <img
              className="media-asset-preview-image"
              src={preview.url}
              alt={`大图预览 ${preview.asset.name}`}
            />
          </div>
        </div>
      )}

      {renameTarget !== null && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="重命名素材"
          onKeyDown={handleMutationDialogKeyDown}
        >
          <div className="modal-card">
            <h3>重命名素材</h3>
            <div className="field">
              <label htmlFor={`media-asset-rename-${kind}`}>素材名称</label>
              <input
                id={`media-asset-rename-${kind}`}
                value={renameValue}
                maxLength={120}
                autoFocus
                disabled={mutationLoading}
                onChange={(event) => setRenameValue(event.target.value)}
              />
            </div>
            {mutationError && <p className="form-error" role="alert">{mutationError}</p>}
            <div className="modal-actions">
              <button
                className="button button-secondary"
                type="button"
                disabled={mutationLoading}
                onClick={closeRename}
              >
                <X size={16} aria-hidden="true" /> 取消
              </button>
              <button
                className="button button-primary"
                type="button"
                disabled={mutationLoading}
                onClick={() => void saveRename()}
              >
                {mutationLoading ? '正在保存…' : '保存名称'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget !== null && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="删除素材"
          onKeyDown={handleMutationDialogKeyDown}
        >
          <div className="modal-card">
            <h3>删除素材</h3>
            <p className="media-asset-delete-description">
              确定要删除“{deleteTarget.name}”吗？受管副本将一并删除，此操作不可撤销。
            </p>
            {mutationError && <p className="form-error" role="alert">{mutationError}</p>}
            <div className="modal-actions">
              <button
                className="button button-secondary"
                type="button"
                autoFocus
                disabled={mutationLoading}
                onClick={closeDelete}
              >
                <X size={16} aria-hidden="true" /> 取消
              </button>
              <button
                className="button button-danger"
                type="button"
                disabled={mutationLoading}
                onClick={() => void confirmDelete()}
              >
                {mutationLoading ? '正在删除…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
