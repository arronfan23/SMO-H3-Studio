import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Check, FileImage, Music, Search, Upload, X } from 'lucide-react';
import type { MediaAsset, MediaAssetKind } from '../shared/types';
import { errorMessage } from './ui';
import { useMediaUrl } from './useMediaUrl';

const PICKER_COPY = {
  image: {
    title: '图像素材',
    empty: '素材库中还没有可选择的图像。',
  },
  audio: {
    title: '音频素材',
    empty: '素材库中还没有可选择的音频。',
  },
} as const;

export interface MediaAssetPickerDialogProps {
  kind: MediaAssetKind;
  onSelect: (path: string) => void;
  onClose: () => void;
}

function canReceiveFocus(element: HTMLElement | null): element is HTMLElement {
  if (
    !element?.isConnected ||
    element.tabIndex < 0 ||
    element.closest('[hidden], [aria-hidden="true"], .modal-overlay, .window-titlebar') !== null
  ) {
    return false;
  }
  return !(
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement) &&
    element.disabled
  );
}

function restoreFocus(
  origin: HTMLElement | null,
  fallback: HTMLElement | null,
  root: HTMLElement | null,
): void {
  const focusableSelector = 'button, input, select, textarea, [tabindex]';
  const localControls = root?.isConnected
    ? Array.from(root.querySelectorAll<HTMLElement>(focusableSelector))
    : [];
  const businessRoot = document.querySelector<HTMLElement>(
    '[data-media-picker-global-root]',
  );
  const globalScope: ParentNode = businessRoot ?? document;
  const candidates = [
    origin,
    fallback,
    ...localControls,
    ...Array.from(globalScope.querySelectorAll<HTMLElement>(focusableSelector)),
  ];
  for (const candidate of candidates) {
    if (!canReceiveFocus(candidate)) continue;
    candidate.focus();
    if (document.activeElement === candidate) return;
  }
}

function keepTabInDialog(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'Tab') return;
  const controls = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      'input, button, audio[controls]',
    ),
  ).filter((control) => {
    if (control.tabIndex === -1 || control.hidden) return false;
    return !(control instanceof HTMLButtonElement && control.disabled);
  });
  if (controls.length === 0) {
    event.preventDefault();
    return;
  }
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function MediaAssetChoice({
  asset,
  onSelect,
}: {
  asset: MediaAsset;
  onSelect: (asset: MediaAsset) => void;
}) {
  const { url, error } = useMediaUrl(asset.path);

  return (
    <li className="media-asset-picker-item">
      <div className={`media-asset-picker-preview media-asset-picker-preview-${asset.kind}`}>
        {url ? (
          asset.kind === 'image' ? (
            <img src={url} alt={asset.name} />
          ) : (
            <audio
              aria-label={`试听 ${asset.name}`}
              controls
              preload="metadata"
              src={url}
            />
          )
        ) : (
          <span role={error ? 'alert' : 'status'}>{error ?? '正在读取…'}</span>
        )}
      </div>
      <div className="media-asset-picker-item-copy">
        <strong>{asset.name}</strong>
        <span title={asset.path}>{asset.originalName}</span>
      </div>
      <button
        className="button button-secondary media-asset-picker-select"
        type="button"
        aria-label={`选择 ${asset.name}`}
        onClick={() => onSelect(asset)}
      >
        <Check size={16} aria-hidden="true" />
        选择
      </button>
    </li>
  );
}

export function MediaAssetPickerDialog({
  kind,
  onSelect,
  onClose,
}: MediaAssetPickerDialogProps) {
  const copy = PICKER_COPY[kind];
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const fallbackFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusRootRef = useRef<HTMLElement | null>(null);
  onCloseRef.current = onClose;

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', closeOnEscape, true);
    return () => document.removeEventListener('keydown', closeOnEscape, true);
  }, []);

  useEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    returnFocusRootRef.current = returnFocusRef.current?.closest<HTMLElement>(
      '[data-media-picker-root]',
    ) ?? null;
    fallbackFocusRef.current = returnFocusRootRef.current?.querySelector<HTMLElement>(
      '[data-media-picker-fallback]',
    ) ?? null;
    searchRef.current?.focus();
    return () => {
      restoreFocus(
        returnFocusRef.current,
        fallbackFocusRef.current,
        returnFocusRootRef.current,
      );
    };
  }, []);

  useEffect(() => {
    let active = true;
    setAssets([]);
    setLoading(true);
    setLoadError(null);
    void window.smo.assets.list({ kind })
      .then((result) => {
        if (active) {
          setAssets(result.filter((asset) => asset.kind === kind));
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(errorMessage(error));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [kind]);

  const filteredAssets = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized.length === 0) return assets;
    return assets.filter((asset) =>
      `${asset.name}\n${asset.originalName}`.toLocaleLowerCase().includes(normalized),
    );
  }, [assets, query]);

  const selectAsset = (asset: MediaAsset): void => {
    onSelect(asset.path);
    onClose();
  };

  const openImportPage = (): void => {
    onClose();
    // The app shell owns asset imports and refreshes the shared library.
    document.getElementById(`media-asset-${kind}-button`)?.click();
    window.requestAnimationFrame(() => {
      const panel = document.getElementById(`media-assets-${kind}-panel`);
      const search = panel?.querySelector<HTMLElement>('.media-asset-search input') ?? null;
      if (canReceiveFocus(search)) {
        search.focus();
      }
    });
  };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`选择${copy.title}`}
      tabIndex={-1}
      onMouseDown={(event) => {
        if (!(event.target instanceof Element)) return;
        const interactive = event.target.closest(
          'button, input, select, textarea, audio[controls], [contenteditable="true"]',
        );
        if (interactive === null) {
          event.preventDefault();
          event.currentTarget.focus();
        }
      }}
      onKeyDown={keepTabInDialog}
    >
      <div className="modal-card media-asset-picker-modal">
        <header className="media-asset-picker-header">
          <h3>选择{copy.title}</h3>
          <button
            className="button button-icon"
            type="button"
            aria-label="关闭素材选择器"
            title="关闭素材选择器"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="media-asset-search media-asset-picker-search">
          <Search size={16} aria-hidden="true" />
          <label className="sr-only" htmlFor={`media-asset-picker-search-${kind}`}>
            搜索{copy.title}
          </label>
          <input
            ref={searchRef}
            id={`media-asset-picker-search-${kind}`}
            type="text"
            value={query}
            autoComplete="off"
            placeholder={`搜索${copy.title}`}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="media-asset-picker-content">
          {loading ? (
            <div className="page-state" role="status">正在读取{copy.title}…</div>
          ) : loadError !== null ? (
            <p className="form-error media-asset-picker-message" role="alert">
              素材读取失败：{loadError}
            </p>
          ) : filteredAssets.length === 0 ? (
            <div className="empty-state media-asset-picker-empty">
              {kind === 'image' ? (
                <FileImage size={30} aria-hidden="true" />
              ) : (
                <Music size={30} aria-hidden="true" />
              )}
              {query.trim().length > 0 && assets.length > 0 ? (
                <>
                  <h3>没有匹配的{copy.title}</h3>
                  <p>换一个关键词，或清除当前搜索。</p>
                  <button
                    className="button button-secondary"
                    type="button"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                  >
                    <X size={16} aria-hidden="true" />
                    清除搜索
                  </button>
                </>
              ) : (
                <>
                  <h3>暂无{copy.title}</h3>
                  <p>{copy.empty}</p>
                  <button className="button button-secondary" type="button" onClick={openImportPage}>
                    <Upload size={16} aria-hidden="true" />
                    先去导入素材
                  </button>
                </>
              )}
            </div>
          ) : (
            <ul className="media-asset-picker-list" aria-label={`可选${copy.title}`}>
              {filteredAssets.map((asset) => (
                <MediaAssetChoice key={asset.id} asset={asset} onSelect={selectAsset} />
              ))}
            </ul>
          )}
        </div>
        <div className="modal-actions media-asset-picker-actions">
          <button className="button button-secondary" type="button" onClick={onClose}>
            <X size={16} aria-hidden="true" />
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
