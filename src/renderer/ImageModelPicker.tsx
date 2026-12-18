import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, RotateCcw, X } from 'lucide-react';
import {
  type ImageModelDefinition,
  type ImageModelId,
  type ImageModelState,
} from '../shared/image-models';
import { errorMessage } from './ui';

const MODEL_NAMES: Record<ImageModelId, string> = {
  'qwen-image-2.1': 'Qwen Image 2.1',
  'krea2-turbo': 'Krea 2 Turbo',
  'anima-turbo': 'Anima Turbo',
};

const MODEL_PURPOSES: Record<ImageModelDefinition['family'], string> = {
  qwen: '通用生图与参考图编辑',
  krea: '快速写实与通用画面',
  anima: '动漫与插画创作',
};

type ModelOperation = 'install' | 'cancel' | null;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unitIndex = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** unitIndex;
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

export function useImageModelCatalog(
  modelId: ImageModelId,
  active: boolean,
  generationBusy: boolean,
) {
  const [models, setModels] = useState<ImageModelDefinition[]>([]);
  const [state, setState] = useState<ImageModelState | null>(null);
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [operation, setOperation] = useState<ModelOperation>(null);
  const [retryRevision, setRetryRevision] = useState(0);
  const [catalogReloadRevision, setCatalogReloadRevision] = useState(0);
  const mountedRef = useRef(false);
  const activeRef = useRef(active);
  const busyRef = useRef(generationBusy);
  const modelIdRef = useRef(modelId);
  const catalogRequestRef = useRef(0);
  const readRequestRef = useRef(0);
  const pollRequestRef = useRef(0);
  const operationRequestRef = useRef(0);
  const activeOperationRef = useRef<ModelOperation>(null);
  activeRef.current = active;
  busyRef.current = generationBusy;
  modelIdRef.current = modelId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      catalogRequestRef.current += 1;
      readRequestRef.current += 1;
      pollRequestRef.current += 1;
      operationRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!active) {
      catalogRequestRef.current += 1;
      return;
    }
    const requestId = ++catalogRequestRef.current;
    setCatalogError(null);
    void window.smo.imageModels.list()
      .then((nextModels) => {
        if (
          mountedRef.current &&
          activeRef.current &&
          requestId === catalogRequestRef.current
        ) {
          setModels(nextModels);
        }
      })
      .catch((loadError: unknown) => {
        if (
          mountedRef.current &&
          activeRef.current &&
          requestId === catalogRequestRef.current
        ) {
          setCatalogError(errorMessage(loadError));
        }
      });
  }, [active, retryRevision, catalogReloadRevision]);

  const refresh = useCallback(async (): Promise<void> => {
    if (!activeRef.current) return;
    const requestedModelId = modelId;
    const requestId = ++readRequestRef.current;
    pollRequestRef.current += 1;
    setLoading(true);
    setStateError(null);
    try {
      const next = await window.smo.imageModels.getState(requestedModelId);
      if (
        mountedRef.current &&
        activeRef.current &&
        modelIdRef.current === requestedModelId &&
        requestId === readRequestRef.current
      ) {
        pollRequestRef.current += 1;
        setState(next);
      }
    } catch (loadError) {
      if (
        mountedRef.current &&
        activeRef.current &&
        modelIdRef.current === requestedModelId &&
        requestId === readRequestRef.current
      ) {
        setStateError(errorMessage(loadError));
      }
    } finally {
      if (
        mountedRef.current &&
        modelIdRef.current === requestedModelId &&
        requestId === readRequestRef.current
      ) {
        setLoading(false);
      }
    }
  }, [modelId]);

  useEffect(() => {
    readRequestRef.current += 1;
    pollRequestRef.current += 1;
    operationRequestRef.current += 1;
    activeOperationRef.current = null;
    setOperation(null);
    setState(null);
    if (!active) {
      setLoading(false);
      return;
    }
    void refresh();
  }, [active, modelId, retryRevision, refresh]);

  useEffect(() => {
    if (
      !active ||
      state?.modelId !== modelId ||
      (state.status !== 'checking' && state.status !== 'installing')
    ) {
      return;
    }
    let current = true;
    let timer: number | null = null;
    const poll = async (): Promise<void> => {
      if (!activeRef.current || modelIdRef.current !== modelId) return;
      const pollId = ++pollRequestRef.current;
      try {
        const next = await window.smo.imageModels.getState(modelId);
        if (
          current &&
          mountedRef.current &&
          activeRef.current &&
          modelIdRef.current === modelId &&
          pollId === pollRequestRef.current
        ) {
          setState(next);
          setStateError(null);
        }
      } catch (pollError) {
        if (
          current &&
          mountedRef.current &&
          activeRef.current &&
          modelIdRef.current === modelId &&
          pollId === pollRequestRef.current
        ) {
          setStateError(errorMessage(pollError));
        }
      } finally {
        if (
          current &&
          mountedRef.current &&
          activeRef.current &&
          modelIdRef.current === modelId
        ) {
          timer = window.setTimeout(() => void poll(), 250);
        }
      }
    };
    void poll();
    return () => {
      current = false;
      pollRequestRef.current += 1;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [active, modelId, state?.modelId, state?.status]);

  const install = useCallback(async (requestedModelId: ImageModelId): Promise<void> => {
    if (
      !activeRef.current ||
      busyRef.current ||
      modelIdRef.current !== requestedModelId ||
      activeOperationRef.current !== null
    ) {
      return;
    }
    const operationId = ++operationRequestRef.current;
    activeOperationRef.current = 'install';
    readRequestRef.current += 1;
    pollRequestRef.current += 1;
    setOperation('install');
    setStateError(null);
    setState((previous) =>
      previous?.modelId === requestedModelId
        ? { ...previous, status: 'installing', active: true, error: null }
        : previous,
    );
    const isCurrent = (): boolean =>
      mountedRef.current &&
      activeRef.current &&
      modelIdRef.current === requestedModelId &&
      operationId === operationRequestRef.current;
    try {
      const next = await window.smo.imageModels.install(requestedModelId);
      if (isCurrent()) {
        pollRequestRef.current += 1;
        setState(next);
      }
    } catch (installError) {
      if (isCurrent()) {
        setStateError(errorMessage(installError));
        try {
          const latest = await window.smo.imageModels.getState(requestedModelId);
          if (isCurrent()) {
            pollRequestRef.current += 1;
            setState(latest);
          }
        } catch {
          // Keep the install error visible when the follow-up read also fails.
        }
      }
    } finally {
      if (isCurrent()) {
        activeOperationRef.current = null;
        setOperation(null);
      }
    }
  }, []);

  const cancel = useCallback(async (requestedModelId: ImageModelId): Promise<void> => {
    if (
      !activeRef.current ||
      modelIdRef.current !== requestedModelId ||
      activeOperationRef.current === 'cancel'
    ) {
      return;
    }
    const operationId = ++operationRequestRef.current;
    activeOperationRef.current = 'cancel';
    setOperation('cancel');
    setStateError(null);
    const isCurrent = (): boolean =>
      mountedRef.current &&
      activeRef.current &&
      modelIdRef.current === requestedModelId &&
      operationId === operationRequestRef.current;
    try {
      await window.smo.imageModels.cancel(requestedModelId);
      const latest = await window.smo.imageModels.getState(requestedModelId);
      if (isCurrent()) {
        pollRequestRef.current += 1;
        setState(latest);
      }
    } catch (cancelError) {
      if (isCurrent()) setStateError(errorMessage(cancelError));
    } finally {
      if (isCurrent()) {
        activeOperationRef.current = null;
        setOperation(null);
      }
    }
  }, []);

  const retry = useCallback((): void => {
    if (activeRef.current) setRetryRevision((revision) => revision + 1);
  }, []);

  const reloadCatalog = useCallback((): void => {
    if (activeRef.current) {
      setCatalogReloadRevision((revision) => revision + 1);
    }
  }, []);

  return {
    models,
    state,
    loading:
      loading ||
      (active && state?.modelId !== modelId && stateError === null),
    catalogError,
    stateError,
    operation,
    install,
    cancel,
    retry,
    reloadCatalog,
  };
}

export function ImageModelPicker({
  modelId,
  models,
  state,
  loading,
  catalogError,
  stateError,
  operation,
  disabled,
  onModelChange,
  install,
  cancel,
  retry,
  reloadCatalog,
}: {
  modelId: ImageModelId;
  models: ImageModelDefinition[];
  state: ImageModelState | null;
  loading: boolean;
  catalogError: string | null;
  stateError: string | null;
  operation: ModelOperation;
  disabled: boolean;
  onModelChange: (modelId: ImageModelId) => void;
  install: (modelId: ImageModelId) => Promise<void>;
  cancel: (modelId: ImageModelId) => Promise<void>;
  retry: () => void;
  reloadCatalog: () => void;
}) {
  const definition = models.find((model) => model.id === modelId) ?? null;
  const currentState = state?.modelId === modelId ? state : null;
  const displayName = definition?.displayName ?? MODEL_NAMES[modelId];
  const selectableModels = models.some((model) => model.id === modelId)
    ? models
    : [{ id: modelId, displayName }, ...models];
  const displayError = stateError ?? currentState?.error ?? null;

  return (
    <section className="image-model-picker" aria-label="图像模型">
      <div className="field">
        <label htmlFor="image-model">当前模型</label>
        <select
          id="image-model"
          value={modelId}
          disabled={disabled || models.length === 0}
          onChange={(event) => onModelChange(event.target.value as ImageModelId)}
        >
          {selectableModels.map((model) => (
            <option key={model.id} value={model.id}>{model.displayName}</option>
          ))}
        </select>
      </div>

      {definition ? (
        <div className="image-model-details">
          <p className="image-model-purpose">{MODEL_PURPOSES[definition.family]}</p>
          <dl className="image-model-metadata">
            <div>
              <dt>官方来源</dt>
              <dd title={definition.sourceUrl}>{definition.source}</dd>
            </div>
            <div>
              <dt>总下载大小</dt>
              <dd>{formatBytes(definition.totalBytes)}</dd>
            </div>
            <div>
              <dt>显存规划</dt>
              <dd>推荐显存：{definition.recommendedVramGiB} GiB（规划参考）</dd>
            </div>
            <div>
              <dt>许可</dt>
              <dd title={definition.licenseUrl}>{definition.license}</dd>
            </div>
          </dl>
        </div>
      ) : (
        <p className="skill-description" role="status">
          {catalogError ? '模型列表读取失败，请重试。' : '正在读取模型信息…'}
        </p>
      )}
      {catalogError && (
        <div className="image-model-download">
          <p className="form-error" role="alert">模型列表读取失败：{catalogError}</p>
          <div className="component-gate-actions">
            <button
              className="button button-secondary"
              type="button"
              disabled={disabled}
              onClick={reloadCatalog}
            >
              <RotateCcw size={16} aria-hidden="true" />
              重试模型列表
            </button>
          </div>
        </div>
      )}

      {currentState?.status === 'ready' ? (
        <div className="component-ready image-model-ready" role="status">
          <CheckCircle2 size={17} aria-hidden="true" />
          {displayName} 已就绪
        </div>
      ) : currentState?.status === 'checking' ? (
        <div className="image-model-download">
          <div className="image-model-status" role="status" aria-busy="true">
            <RotateCcw size={17} aria-hidden="true" />
            <div>
              <strong>正在检查模型文件…</strong>
              <p>正在核对本地文件，无需重复下载。</p>
            </div>
          </div>
          {displayError && <p className="form-error" role="alert">{displayError}</p>}
        </div>
      ) : currentState?.status === 'installing' ? (
        <div className="image-model-download" aria-busy="true">
          <div className="image-model-status" role="status">
            <Download size={17} aria-hidden="true" />
            <div>
              <strong>{operation === 'cancel' ? '正在取消下载…' : '正在下载模型…'}</strong>
              <p>下载完成后会自动校验本地文件。</p>
            </div>
          </div>
          <div className="component-progress-copy">
            <span>
              {currentState.totalBytes > 0
                ? `${formatBytes(currentState.downloadedBytes)} / ${formatBytes(currentState.totalBytes)}`
                : `已下载 ${formatBytes(currentState.downloadedBytes)}，总大小未知`}
            </span>
            {currentState.totalBytes > 0 && (
              <span>
                {Math.min(100, Math.floor(
                  (currentState.downloadedBytes / currentState.totalBytes) * 100,
                ))}%
              </span>
            )}
          </div>
          <progress
            className="component-progress"
            aria-label="模型下载进度"
            max={currentState.totalBytes > 0 ? currentState.totalBytes : 1}
            value={currentState.totalBytes > 0 ? currentState.downloadedBytes : undefined}
          />
          <p
            className="image-model-current-file"
            title={currentState.currentFile ?? undefined}
          >
            {currentState.currentFile ?? '正在准备下载…'}
          </p>
          {displayError && <p className="form-error" role="alert">{displayError}</p>}
          <div className="component-gate-actions">
            <button
              className="button button-secondary"
              type="button"
              disabled={disabled || operation === 'cancel'}
              onClick={() => void cancel(modelId)}
            >
              <X size={16} aria-hidden="true" />
              {operation === 'cancel' ? '正在取消…' : '取消下载'}
            </button>
          </div>
        </div>
      ) : currentState?.status === 'missing' || currentState?.status === 'failed' ? (
        <div className="image-model-download">
          <div className="image-model-status" role="status">
            {currentState.status === 'failed'
              ? <RotateCcw size={17} aria-hidden="true" />
              : <Download size={17} aria-hidden="true" />}
            <div>
              <strong>
                {currentState.status === 'failed' ? '模型下载或检查失败' : '需要下载模型'}
              </strong>
              <p>
                {currentState.status === 'failed'
                  ? '可重试安装，已下载文件会按现有状态继续处理。'
                  : '点击下载并安装后才会获取模型文件。'}
              </p>
            </div>
          </div>
          {displayError && <p className="form-error" role="alert">{displayError}</p>}
          {disabled && <p className="component-hint">当前任务完成后才能安装或切换模型。</p>}
          <div className="component-gate-actions">
            <button
              className="button button-secondary"
              type="button"
              disabled={disabled || operation !== null}
              onClick={() => void install(modelId)}
            >
              {currentState.status === 'failed'
                ? <RotateCcw size={16} aria-hidden="true" />
                : <Download size={16} aria-hidden="true" />}
              下载并安装
            </button>
          </div>
        </div>
      ) : (
        <div className="image-model-download">
          <div className="image-model-status" role="status" aria-busy={loading}>
            <Download size={17} aria-hidden="true" />
            <div>
              <strong>{loading ? '正在读取模型状态…' : '无法读取模型状态'}</strong>
              <p>生成前需要确认所选模型已经就绪。</p>
            </div>
          </div>
          {displayError && <p className="form-error" role="alert">{displayError}</p>}
          {!loading && (
            <div className="component-gate-actions">
              <button
                className="button button-secondary"
                type="button"
                disabled={disabled}
                onClick={retry}
              >
                <RotateCcw size={16} aria-hidden="true" />
                重试检查
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
