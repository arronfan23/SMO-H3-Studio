import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import {
  ASPECT_RATIO_OPTIONS,
  type AspectRatio,
} from '../shared/generation-options';
import {
  DEFAULT_IMAGE_OPTIONS,
  DEFAULT_IMAGE_RESOLUTION_MP,
  IMAGE_RESOLUTION_OPTIONS,
  type ImageResolutionMegapixels,
} from '../shared/image-options';
import type { ImageModelId } from '../shared/image-models';
import type { ImageReuseParameters } from '../shared/image-reuse';
import {
  resolveH3Resolution,
  resolveResolutionForDimensions,
  type H3Resolution,
} from '../shared/resolution';
import { ImageModelPicker, useImageModelCatalog } from './ImageModelPicker';
import { JobStatus } from './JobStatus';
import { PromptTemplatePicker } from './PromptTemplatePicker';
import { ReferenceImagePicker } from './ReferenceImagePicker';
import { StepNumberField } from './StepNumberField';
import { GenerationResultPreview } from './GenerationResultPreview';
import { RecentImagesPanel } from './RecentImagesPanel';
import { StudioWorkspace } from './StudioWorkspace';
import { errorMessage } from './ui';
import { useMediaUrl } from './useMediaUrl';

const JOB_SYNC_ERROR = '任务状态同步失败，正在等待活动任务状态，请勿重复提交。';
type ImageMode = 'text' | 'reference';

function isValidImageResolution({ width, height }: H3Resolution): boolean {
  return [width, height].every((dimension) =>
    Number.isInteger(dimension) &&
    dimension >= 256 &&
    dimension <= 4096 &&
    dimension % 32 === 0
  );
}

function invalidImageResolutionMessage(
  { width, height }: H3Resolution,
  megapixels: number,
): string {
  return `输出尺寸无效：当前 ${megapixels} MP 为 ${width} × ${height} px。每边须为 256–4096 的整数，且为 32 的倍数，请调整分辨率或首图。`;
}

export function ImageForm({
  active = true,
  pageActive = true,
  busy = false,
  onOpenWorks,
  syncRevision = 0,
  onJobStarted,
  reuseIntent = null,
}: {
  active?: boolean;
  pageActive?: boolean;
  busy?: boolean;
  onOpenWorks?: () => void;
  syncRevision?: number;
  onJobStarted?: () => Promise<boolean | void>;
  reuseIntent?: { token: number; parameters: ImageReuseParameters } | null;
}) {
  const [imageMode, setImageMode] = useState<ImageMode>('text');
  const [referenceImagePaths, setReferenceImagePaths] = useState<string[]>([]);
  const [referenceSelectionVersion, setReferenceSelectionVersion] = useState(0);
  const [textPrompt, setTextPrompt] = useState('');
  const [referencePrompt, setReferencePrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('1:1 (Square)');
  const [megapixels, setMegapixels] = useState<ImageResolutionMegapixels>(
    DEFAULT_IMAGE_RESOLUTION_MP,
  );
  const [seed, setSeed] = useState<number>(DEFAULT_IMAGE_OPTIONS.seed);
  const [steps, setSteps] = useState<number>(DEFAULT_IMAGE_OPTIONS.steps);
  const [batchCount, setBatchCount] = useState(1);
  const [seedMode, setSeedMode] = useState<'increment' | 'random'>('increment');
  const [modelId, setModelId] = useState<ImageModelId>('qwen-image-2.1');
  const [resolutionOverrideState, setResolutionOverrideState] = useState<{
    mode: ImageMode;
    width: number;
    height: number;
  } | null>(null);
  const stepsCustomizedRef = useRef(false);
  const handledReuseTokenRef = useRef<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [referenceDimensions, setReferenceDimensions] = useState<{
    path: string;
    version: number;
    naturalWidth: number;
    naturalHeight: number;
  } | null>(null);
  const firstReferencePath = referenceImagePaths[0] ?? null;
  const resolutionOverride = resolutionOverrideState?.mode === imageMode
    ? resolutionOverrideState
    : null;
  const referenceContextRef = useRef({
    imageMode,
    firstReferencePath,
    referenceSelectionVersion,
  });
  referenceContextRef.current = { imageMode, firstReferencePath, referenceSelectionVersion };
  const { url: firstReferenceUrl, error: firstReferenceError } = useMediaUrl(
    imageMode === 'reference' ? firstReferencePath : null,
    referenceSelectionVersion,
  );
  const currentReferenceDimensions =
    referenceDimensions?.path === firstReferencePath &&
    referenceDimensions.version === referenceSelectionVersion
    ? referenceDimensions
    : null;
  const referenceResolution = imageMode === 'reference'
    ? resolutionOverride ?? (currentReferenceDimensions !== null
      ? resolveResolutionForDimensions(
          currentReferenceDimensions.naturalWidth,
          currentReferenceDimensions.naturalHeight,
          megapixels,
        )
      : null)
    : null;
  const prompt = imageMode === 'text' ? textPrompt : referencePrompt;
  const referenceResolutionError = referenceResolution !== null &&
    !isValidImageResolution(referenceResolution)
    ? invalidImageResolutionMessage(referenceResolution, megapixels)
    : null;
  const interactionActive = active && pageActive;
  const interactionActiveRef = useRef(interactionActive);
  interactionActiveRef.current = interactionActive;
  const syncRevisionRef = useRef(syncRevision);
  syncRevisionRef.current = syncRevision;
  const mountedRef = useRef(false);
  const generationRef = useRef(false);
  const awaitingSynchronizationRef = useRef<number | null>(null);
  const textImageTabRef = useRef<HTMLButtonElement>(null);
  const referenceImageTabRef = useRef<HTMLButtonElement>(null);
  const {
    models: imageModels,
    state: imageModel,
    loading: imageModelLoading,
    catalogError: imageModelCatalogError,
    stateError: imageModelError,
    operation: imageModelOperation,
    install: installImageModel,
    cancel: cancelImageModel,
    retry: retryImageModel,
    reloadCatalog: reloadImageModelCatalog,
  } = useImageModelCatalog(modelId, interactionActive, submitting || busy);
  const currentImageModel = imageModels.find((model) => model.id === modelId) ?? null;
  const currentModelReady =
    imageModel?.modelId === modelId && imageModel.status === 'ready';
  const supportsReferenceImages = modelId === 'qwen-image-2.1';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const awaitedRevision = awaitingSynchronizationRef.current;
    if (awaitedRevision === null || syncRevision <= awaitedRevision) {
      return;
    }
    awaitingSynchronizationRef.current = null;
    generationRef.current = false;
    setSubmitting(false);
    setError((current) => current === JOB_SYNC_ERROR ? null : current);
  }, [syncRevision]);

  const applyReuseParameters = useCallback((parameters: ImageReuseParameters): void => {
    const nextMode: ImageMode = parameters.referenceImagePaths.length > 0 ? 'reference' : 'text';
    stepsCustomizedRef.current = true;
    setModelId(parameters.modelId);
    setImageMode(nextMode);
    if (nextMode === 'reference') {
      setReferencePrompt(parameters.prompt);
    } else {
      setTextPrompt(parameters.prompt);
    }
    setReferenceSelectionVersion((version) => version + 1);
    setReferenceImagePaths([...parameters.referenceImagePaths]);
    setReferenceDimensions(null);
    setResolutionOverrideState({
      mode: nextMode,
      width: parameters.width,
      height: parameters.height,
    });
    setSeed(parameters.seed);
    setSteps(parameters.steps);
    setBatchCount(parameters.batchCount);
    setSeedMode(parameters.seedMode);
    setError(null);
  }, []);

  useEffect(() => {
    if (reuseIntent === null) return;
    const handledToken = handledReuseTokenRef.current;
    if (handledToken !== null && reuseIntent.token <= handledToken) return;
    handledReuseTokenRef.current = reuseIntent.token;
    applyReuseParameters(reuseIntent.parameters);
  }, [applyReuseParameters, reuseIntent]);

  useEffect(() => {
    if (imageMode === 'reference' && firstReferenceError !== null) {
      setError(`参考图无法使用：${firstReferenceError}。请重新选择参考图。`);
    }
  }, [firstReferenceError, imageMode]);

  const generationDisabled =
    !interactionActive ||
    submitting ||
    busy ||
    !currentModelReady ||
    imageModelOperation !== null ||
    (imageMode === 'reference' &&
      (referenceImagePaths.length === 0 ||
        firstReferenceUrl === null ||
        firstReferenceError !== null ||
        referenceResolution === null ||
        referenceResolutionError !== null));

  const readFirstReferenceDimensions = (image: HTMLImageElement): void => {
    const path = firstReferencePath;
    const version = referenceSelectionVersion;
    const current = referenceContextRef.current;
    if (
      path === null ||
      current.imageMode !== 'reference' ||
      current.firstReferencePath !== path ||
      current.referenceSelectionVersion !== version
    ) {
      return;
    }
    const { naturalWidth, naturalHeight } = image;
    if (naturalWidth <= 0 || naturalHeight <= 0) {
      setReferenceDimensions(null);
      setError('无法读取首图自然尺寸，请重新选择参考图。');
      return;
    }
    setReferenceDimensions({ path, version, naturalWidth, naturalHeight });
  };

  const changeReferenceImages = (paths: string[]): void => {
    setReferenceSelectionVersion((version) => version + 1);
    setReferenceImagePaths(paths);
    setReferenceDimensions(null);
    setResolutionOverrideState(null);
  };

  const startGeneration = async (): Promise<void> => {
    if (
      !interactionActiveRef.current ||
      generationRef.current ||
      busy ||
      !currentModelReady ||
      imageModelOperation !== null
    ) {
      return;
    }
    if (imageMode === 'reference' && referenceImagePaths.length === 0) {
      setError('请至少添加 1 张参考图。');
      return;
    }
    if (imageMode === 'reference' && firstReferenceError !== null) {
      setError(`参考图无法使用：${firstReferenceError}。请重新选择参考图。`);
      return;
    }
    if (imageMode === 'reference' && firstReferenceUrl === null) {
      setError('参考图尚未完成读取和授权验证，请稍候或重新选择。');
      return;
    }
    const text = prompt.trim();
    if (text.length === 0) {
      setError('请填写图像提示词。');
      return;
    }
    if (!Number.isSafeInteger(seed) || seed < 0) {
      setError('随机种子必须是非负安全整数。');
      return;
    }
    if (!Number.isInteger(steps) || steps < 1 || steps > 100) {
      setError('采样步数必须是 1–100 之间的整数。');
      return;
    }
    if (!Number.isInteger(batchCount) || batchCount < 1 || batchCount > 20) {
      setError('生成数量必须是 1–20 之间的整数。');
      return;
    }
    if (
      seedMode === 'increment' &&
      seed > Number.MAX_SAFE_INTEGER - (batchCount - 1)
    ) {
      setError('递增种子会超出非负安全整数范围，请减少数量或调整种子。');
      return;
    }

    const resolution = resolutionOverride ?? (imageMode === 'reference'
      ? referenceResolution
      : resolveH3Resolution(aspectRatio, megapixels));
    if (resolution === null) {
      setError('首图尺寸尚未读取完成，请稍候再生成。');
      return;
    }
    if (!isValidImageResolution(resolution)) {
      setError(invalidImageResolutionMessage(resolution, megapixels));
      return;
    }
    const { width, height } = resolution;
    generationRef.current = true;
    awaitingSynchronizationRef.current = null;
    setSubmitting(true);
    setError(null);
    setJobId(null);
    let releaseSubmissionLock = true;
    try {
      const result = await window.smo.jobs.start({
        mode: 'image',
        modelId,
        prompt: text,
        width,
        height,
        seed,
        steps,
        batchCount,
        seedMode,
        referenceImagePaths: imageMode === 'reference' ? [...referenceImagePaths] : [],
      });
      if (!mountedRef.current) {
        return;
      }
      setJobId(result.id);
      if (onJobStarted !== undefined) {
        const revisionBeforeRefresh = syncRevisionRef.current;
        let synchronized = false;
        try {
          synchronized = (await onJobStarted()) !== false;
        } catch {
          synchronized = false;
        }
        if (!synchronized && syncRevisionRef.current === revisionBeforeRefresh) {
          releaseSubmissionLock = false;
          awaitingSynchronizationRef.current = revisionBeforeRefresh;
          if (mountedRef.current) {
            setError(JOB_SYNC_ERROR);
          }
        }
      }
    } catch (startError) {
      if (mountedRef.current) {
        setError(errorMessage(startError));
      }
    } finally {
      if (releaseSubmissionLock) {
        awaitingSynchronizationRef.current = null;
        generationRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  };

  const resolutionField = (
    <div className="field">
      <label htmlFor="image-resolution">分辨率</label>
      <select
        id="image-resolution"
        value={resolutionOverride !== null ? 'reuse' : String(megapixels)}
        disabled={submitting || busy}
        onChange={(event) => {
          setResolutionOverrideState(null);
          if (event.target.value === 'reuse') return;
          setMegapixels(Number(event.target.value) as ImageResolutionMegapixels);
          setError(null);
        }}
      >
        {resolutionOverride !== null && (
          <option value="reuse">
            {resolutionOverride.width} × {resolutionOverride.height} px（复用）
          </option>
        )}
        {IMAGE_RESOLUTION_OPTIONS.map((option) => {
          const resolution = imageMode === 'reference'
            ? currentReferenceDimensions === null
              ? null
              : resolveResolutionForDimensions(
                  currentReferenceDimensions.naturalWidth,
                  currentReferenceDimensions.naturalHeight,
                  option.value,
                )
            : resolveH3Resolution(aspectRatio, option.value);
          const valid = resolution === null || isValidImageResolution(resolution);
          return (
            <option
              key={option.value}
              value={String(option.value)}
              disabled={!valid}
            >
              {resolution === null
                ? `${option.value} MP（等待首图尺寸）`
                : `${resolution.width} × ${resolution.height} px${valid ? '' : '（不可用）'}`}
            </option>
          );
        })}
      </select>
    </div>
  );

  const focusImageMode = (nextMode: ImageMode): void => {
    if (nextMode === 'reference' && !supportsReferenceImages) return;
    setImageMode(nextMode);
    (nextMode === 'text' ? textImageTabRef : referenceImageTabRef).current?.focus();
  };

  const handleImageModeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    let nextMode: ImageMode | null = null;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      nextMode = supportsReferenceImages && imageMode === 'text' ? 'reference' : 'text';
    } else if (event.key === 'Home') {
      nextMode = 'text';
    } else if (event.key === 'End') {
      nextMode = supportsReferenceImages ? 'reference' : 'text';
    }
    if (nextMode !== null) {
      event.preventDefault();
      focusImageMode(nextMode);
    }
  };

  const changeModel = (nextModelId: ImageModelId): void => {
    if (submitting || busy || nextModelId === modelId) return;
    const nextModel = imageModels.find((model) => model.id === nextModelId);
    if (!stepsCustomizedRef.current && nextModel) {
      setSteps(nextModel.defaultSteps);
    }
    setModelId(nextModelId);
    if (nextModelId !== 'qwen-image-2.1') setImageMode('text');
    setError(null);
  };

  const changeSteps = (value: number): void => {
    stepsCustomizedRef.current = true;
    setSteps(value);
  };

  const applyPromptTemplate = (templatePrompt: string): void => {
    if (imageMode === 'text') {
      setTextPrompt(templatePrompt);
    } else {
      setReferencePrompt(templatePrompt);
    }
  };

  return (
    <section className="image-workspace" aria-label="图像制作">
      <StudioWorkspace
        editor={
          <form
            className="generation-form"
            noValidate
            aria-busy={submitting || busy}
            onSubmit={(event) => {
              event.preventDefault();
              void startGeneration();
            }}
          >
        <ImageModelPicker
          modelId={modelId}
          models={imageModels}
          state={imageModel}
          loading={imageModelLoading}
          catalogError={imageModelCatalogError}
          stateError={imageModelError}
          operation={imageModelOperation}
          disabled={!interactionActive || submitting || busy}
          onModelChange={changeModel}
          install={installImageModel}
          cancel={cancelImageModel}
          retry={retryImageModel}
          reloadCatalog={reloadImageModelCatalog}
        />
        <div
          className="tab-list"
          role="tablist"
          aria-label="图像模式"
          onKeyDown={handleImageModeKeyDown}
        >
          <button
            ref={textImageTabRef}
            id="text-image-tab"
            type="button"
            role="tab"
            aria-selected={imageMode === 'text'}
            aria-controls="text-image-panel"
            tabIndex={imageMode === 'text' ? 0 : -1}
            onClick={() => focusImageMode('text')}
          >
            文字生图
          </button>
          <button
            ref={referenceImageTabRef}
            id="reference-image-tab"
            type="button"
            role="tab"
            aria-selected={imageMode === 'reference'}
            aria-controls="reference-image-panel"
            tabIndex={imageMode === 'reference' && supportsReferenceImages ? 0 : -1}
            disabled={!supportsReferenceImages}
            title={supportsReferenceImages
              ? undefined
              : '当前模型仅支持文字生图；参考图与参考提示词草稿会保留。'}
            onClick={() => focusImageMode('reference')}
          >
            参考生图
          </button>
        </div>
        {!supportsReferenceImages && (
          <p className="skill-description image-reference-notice" role="status">
            当前模型仅支持文字生图，参考图和参考提示词草稿已保留。
          </p>
        )}

        <div className="field">
          <label htmlFor={imageMode === 'text' ? 'text-image-prompt' : 'reference-image-prompt'}>
            图像提示词
          </label>
          <textarea
            id={imageMode === 'text' ? 'text-image-prompt' : 'reference-image-prompt'}
            rows={7}
            value={prompt}
            placeholder="描述主体、环境、构图、光线和色彩"
            onChange={(event) => {
              if (imageMode === 'text') {
                setTextPrompt(event.target.value);
              } else {
                setReferencePrompt(event.target.value);
              }
            }}
          />
          <PromptTemplatePicker
            prompt={prompt}
            active={interactionActive}
            onApply={applyPromptTemplate}
          />
        </div>

        <div
          id="text-image-panel"
          className={imageMode === 'text' ? 'generation-form' : undefined}
          role="tabpanel"
          aria-labelledby="text-image-tab"
          hidden={imageMode !== 'text'}
        >
          {imageMode === 'text' && (
            <div className="form-row image-option-row studio-parameter-grid">
              <div className="field">
                <label htmlFor="image-aspect">图像比例</label>
                <select
                  id="image-aspect"
                  value={aspectRatio}
                  disabled={submitting || busy}
                  onChange={(event) => {
                    setResolutionOverrideState(null);
                    setAspectRatio(event.target.value as AspectRatio);
                  }}
                >
                  {ASPECT_RATIO_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              {resolutionField}
            </div>
          )}
        </div>
        <div
          id="reference-image-panel"
          className={imageMode === 'reference' ? 'generation-form' : undefined}
          role="tabpanel"
          aria-labelledby="reference-image-tab"
          hidden={imageMode !== 'reference'}
        >
          {imageMode === 'reference' && (
            <>
              {firstReferenceUrl !== null && (
                <img
                  key={`${referenceSelectionVersion}:${firstReferencePath}:${firstReferenceUrl}`}
                  data-testid="reference-image-dimensions"
                  src={firstReferenceUrl}
                  alt=""
                  aria-hidden="true"
                  hidden
                  onLoad={(event) => readFirstReferenceDimensions(event.currentTarget)}
                />
              )}
              <ReferenceImagePicker
                paths={referenceImagePaths}
                max={4}
                disabled={submitting || busy}
                onChange={changeReferenceImages}
                onError={setError}
              />
              <div className="form-row image-option-row studio-parameter-grid">{resolutionField}</div>
            </>
          )}
        </div>

        <div className="form-row image-parameter-row studio-parameter-grid">
          <div className="field">
            <label htmlFor="image-seed">随机种子</label>
            <input
              id="image-seed"
              type="number"
              min={0}
              max={Number.MAX_SAFE_INTEGER}
              step={1}
              value={Number.isNaN(seed) ? '' : seed}
              disabled={submitting || busy}
              onChange={(event) => setSeed(event.target.valueAsNumber)}
            />
          </div>
          <StepNumberField
            id="image-steps"
            label="采样步数"
            value={steps}
            recommended={currentImageModel?.defaultSteps ?? DEFAULT_IMAGE_OPTIONS.steps}
            min={1}
            max={100}
            disabled={submitting || busy}
            onChange={changeSteps}
          />
        </div>

        <div className="form-row image-parameter-row studio-parameter-grid">
          <div className="field">
            <label htmlFor="image-batch-count">生成数量</label>
            <input
              id="image-batch-count"
              type="number"
              min={1}
              max={20}
              step={1}
              value={Number.isNaN(batchCount) ? '' : batchCount}
              disabled={submitting || busy}
              onChange={(event) => setBatchCount(event.target.valueAsNumber)}
            />
          </div>
          <div className="field">
            <label htmlFor="image-seed-mode">种子方式</label>
            <select
              id="image-seed-mode"
              value={seedMode}
              disabled={submitting || busy}
              onChange={(event) =>
                setSeedMode(event.target.value as 'increment' | 'random')
              }
            >
              <option value="increment">递增</option>
              <option value="random">随机</option>
            </select>
          </div>
        </div>

        {busy && !submitting && (
          <p className="form-notice" role="status">当前有生成任务，完成后才能生成图像。</p>
        )}
        {imageMode === 'reference' && (
          <p className="form-notice" role="status">
            {referenceImagePaths.length === 0
              ? '请至少添加 1 张参考图后再生成。'
              : referenceResolutionError !== null
                ? referenceResolutionError
                : referenceResolution === null
                  ? firstReferenceError ?? '正在读取首图尺寸，完成后才能生成图像。'
                  : resolutionOverride !== null
                    ? `输出 ${referenceResolution.width} × ${referenceResolution.height} px（复用精确尺寸）。`
                  : currentReferenceDimensions !== null
                    ? `首图 ${currentReferenceDimensions.naturalWidth} × ${currentReferenceDimensions.naturalHeight} px，输出 ${referenceResolution.width} × ${referenceResolution.height} px。`
                    : ''}
          </p>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button
          className="button button-generate"
          type="submit"
          disabled={generationDisabled}
        >
          <ImageIcon size={17} aria-hidden="true" />
          {submitting ? '正在提交…' : '生成图像'}
        </button>
          </form>
        }
        output={<>
          <JobStatus jobId={jobId} active={active && pageActive} allowCancel />
          <GenerationResultPreview jobId={jobId} onOpenWorks={onOpenWorks ?? (() => undefined)} />
          <RecentImagesPanel
            active={active && pageActive}
            syncRevision={syncRevision}
            onReuse={applyReuseParameters}
            onOpenWorks={onOpenWorks ?? (() => undefined)}
          />
        </>}
      />
    </section>
  );
}
