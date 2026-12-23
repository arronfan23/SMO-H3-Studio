import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  FolderOpen,
  Image as ImageIcon,
  Library,
  RotateCcw,
  Star,
} from 'lucide-react';
import {
  parseImageReuseParameters,
  type ImageReuseParameters,
} from '../shared/image-reuse';
import type { Work } from '../shared/types';
import { StatusBadge } from './JobStatus';
import { errorMessage, fileName } from './ui';
import { useMediaUrl } from './useMediaUrl';

interface RecentImageItemProps {
  work: Work;
  favoritePending: boolean;
  onFavorite: (work: Work) => void;
  onReuse: (work: Work) => void;
}

function RecentImageItem({
  work,
  favoritePending,
  onFavorite,
  onReuse,
}: RecentImageItemProps) {
  const outputPath = work.status === 'done' ? work.outputPath : null;
  const { url, error: mediaError } = useMediaUrl(outputPath);
  const favorite = work.metadata?.favorite === true;
  const request = work.metadata?.request;
  const modelId = work.metadata?.modelId ??
    (request?.mode === 'image' ? request.modelId : undefined) ??
    '旧版图像';
  const title = work.title?.trim() || '图像作品';

  return (
    <li className="recent-image-item">
      <div className="recent-image-thumbnail">
        {url !== null ? (
          <img src={url} alt={`作品 ${work.id}`} />
        ) : (
          <ImageIcon size={22} aria-hidden="true" />
        )}
      </div>
      <div className="recent-image-copy">
        <div className="recent-image-heading">
          <strong title={title}>{title}</strong>
          <StatusBadge status={work.status} />
        </div>
        <code title={work.id}>{work.id}</code>
        <span className="recent-image-model">{modelId}</span>
        {mediaError && <p className="form-error" role="alert">{mediaError}</p>}
        <div className="recent-image-actions">
          <button
            className="button button-secondary"
            type="button"
            disabled={favoritePending}
            onClick={() => onFavorite(work)}
          >
            <Star size={14} fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />
            {favorite ? '取消收藏' : '收藏'}
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={() => onReuse(work)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            复用参数
          </button>
          {outputPath !== null && url !== null && (
            <a
              className="button button-secondary"
              href={url}
              download={fileName(outputPath)}
            >
              <Download size={14} aria-hidden="true" />
              下载
            </a>
          )}
        </div>
      </div>
    </li>
  );
}

export function RecentImagesPanel({
  active = true,
  syncRevision = 0,
  onReuse,
  onOpenWorks,
}: {
  active?: boolean;
  syncRevision?: number;
  onReuse: (parameters: ImageReuseParameters) => void;
  onOpenWorks: () => void;
}) {
  const [works, setWorks] = useState<Work[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'recent' | 'favorite'>('recent');
  const [documentVisible, setDocumentVisible] = useState(!document.hidden);
  const [favoritePending, setFavoritePending] = useState<Set<string>>(new Set());
  const mountedRef = useRef(false);
  const latestRequestRef = useRef(0);
  const pendingListRequestsRef = useRef(0);
  const refreshActive = active && documentVisible && !document.hidden;
  const activeRef = useRef(refreshActive);
  activeRef.current = refreshActive;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      latestRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const handleVisibility = (): void => setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!activeRef.current || document.hidden) return;
    const requestId = ++latestRequestRef.current;
    pendingListRequestsRef.current += 1;
    try {
      const result = await window.smo.works.list();
      if (
        mountedRef.current &&
        activeRef.current &&
        !document.hidden &&
        latestRequestRef.current === requestId
      ) {
        setWorks(result.filter((work) => work.mode === 'image'));
        setError(null);
      }
    } catch (refreshError) {
      if (
        mountedRef.current &&
        activeRef.current &&
        latestRequestRef.current === requestId
      ) {
        setError(errorMessage(refreshError));
      }
    } finally {
      pendingListRequestsRef.current = Math.max(0, pendingListRequestsRef.current - 1);
      if (mountedRef.current && latestRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    latestRequestRef.current += 1;
    if (refreshActive) {
      void refresh();
    } else {
      setLoading(false);
    }
    return () => {
      latestRequestRef.current += 1;
    };
  }, [refresh, refreshActive, syncRevision]);

  const hasActiveWork = works.some(
    (work) => work.status === 'pending' || work.status === 'running',
  );
  useEffect(() => {
    if (!refreshActive || !hasActiveWork) return;
    const timer = window.setTimeout(() => void refresh(), 500);
    return () => window.clearTimeout(timer);
  }, [hasActiveWork, refresh, refreshActive, works]);

  const visibleWorks = useMemo(
    () => works
      .filter((work) => filter === 'recent' || work.metadata?.favorite === true)
      .slice(0, 12),
    [filter, works],
  );

  const toggleFavorite = async (work: Work): Promise<void> => {
    if (favoritePending.has(work.id)) return;
    const invalidatedList = pendingListRequestsRef.current > 0;
    latestRequestRef.current += 1;
    setError(null);
    setFavoritePending((current) => new Set(current).add(work.id));
    try {
      const updated = await window.smo.works.setFavorite(
        work.id,
        work.metadata?.favorite !== true,
      );
      if (mountedRef.current && activeRef.current) {
        const refreshRequired = invalidatedList || pendingListRequestsRef.current > 0;
        setWorks((current) => current.map((candidate) =>
          candidate.id === work.id
            ? {
                ...candidate,
                metadata: {
                  ...candidate.metadata,
                  favorite: updated.metadata?.favorite === true,
                },
              }
            : candidate,
        ));
        if (refreshRequired) void refresh();
      }
    } catch (favoriteError) {
      if (mountedRef.current && activeRef.current) {
        setError(errorMessage(favoriteError));
      }
    } finally {
      if (mountedRef.current) {
        setFavoritePending((current) => {
          const next = new Set(current);
          next.delete(work.id);
          return next;
        });
      }
    }
  };

  const reuse = (work: Work): void => {
    try {
      setError(null);
      onReuse(parseImageReuseParameters(work));
    } catch (reuseError) {
      setError(errorMessage(reuseError));
    }
  };

  const revealOutputDirectory = async (): Promise<void> => {
    try {
      setError(null);
      await window.smo.works.reveal();
    } catch (revealError) {
      if (mountedRef.current && activeRef.current) {
        setError(errorMessage(revealError));
      }
    }
  };

  return (
    <section className="recent-images" aria-label="最近图像">
      <div className="recent-images-header">
        <h3>最近图像</h3>
        <div className="recent-images-filters" role="group" aria-label="最近图像筛选">
          <button
            type="button"
            className={filter === 'recent' ? 'button button-primary' : 'button button-secondary'}
            aria-pressed={filter === 'recent'}
            onClick={() => setFilter('recent')}
          >
            最近
          </button>
          <button
            type="button"
            className={filter === 'favorite' ? 'button button-primary' : 'button button-secondary'}
            aria-pressed={filter === 'favorite'}
            onClick={() => setFilter('favorite')}
          >
            已收藏
          </button>
        </div>
      </div>
      <div className="recent-images-toolbar">
        <button
          className="button button-secondary"
          type="button"
          onClick={() => void revealOutputDirectory()}
        >
          <FolderOpen size={14} aria-hidden="true" />
          打开输出目录
        </button>
        <button className="button button-secondary" type="button" onClick={onOpenWorks}>
          <Library size={14} aria-hidden="true" />
          进入全部作品
        </button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {loading && works.length === 0 ? (
        <p className="recent-images-empty" role="status">正在读取最近图像…</p>
      ) : visibleWorks.length === 0 ? (
        <p className="recent-images-empty">
          {filter === 'favorite' ? '暂无收藏图像' : '暂无最近图像'}
        </p>
      ) : (
        <ol className="recent-images-list">
          {visibleWorks.map((work) => (
            <RecentImageItem
              key={work.id}
              work={work}
              favoritePending={favoritePending.has(work.id)}
              onFavorite={(target) => void toggleFavorite(target)}
              onReuse={reuse}
            />
          ))}
        </ol>
      )}
    </section>
  );
}
