import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ImageForm } from '../../src/renderer/ImageForm';
import type { SmoApi } from '../../src/shared/ipc';
import {
  loadImageModelRegistry,
  type ImageModelId,
  type ImageModelState,
} from '../../src/shared/image-models';

const definitions = loadImageModelRegistry();

function modelState(
  modelId: ImageModelId,
  overrides: Partial<ImageModelState> = {},
): ImageModelState {
  const definition = definitions.find((model) => model.id === modelId)!;
  return {
    id: 'image',
    modelId,
    status: 'ready',
    downloadedBytes: definition.totalBytes,
    totalBytes: definition.totalBytes,
    currentFile: null,
    error: null,
    active: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const smo = {
  imageModels: {
    list: vi.fn(),
    getState: vi.fn(),
    install: vi.fn(),
    cancel: vi.fn(),
  },
  jobs: { start: vi.fn(), getState: vi.fn(), cancel: vi.fn() },
  files: {
    selectImage: vi.fn(),
    authorizeDroppedImage: vi.fn(),
    mediaUrl: vi.fn(),
  },
  works: { list: vi.fn() },
};

async function renderImageForm(props: { busy?: boolean } = {}) {
  const view = render(<ImageForm busy={props.busy} />);
  await screen.findByRole('option', { name: 'Anima Turbo' });
  return view;
}

async function selectModel(modelId: ImageModelId) {
  fireEvent.change(screen.getByLabelText('当前模型'), {
    target: { value: modelId },
  });
  await waitFor(() =>
    expect(smo.imageModels.getState).toHaveBeenCalledWith(modelId),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.imageModels.list.mockResolvedValue(definitions);
  smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
    modelState(modelId),
  );
  smo.imageModels.install.mockImplementation(async (modelId: ImageModelId) =>
    modelState(modelId),
  );
  smo.imageModels.cancel.mockResolvedValue(undefined);
  smo.jobs.start.mockResolvedValue({ id: 'image-job-1' });
  smo.jobs.getState.mockResolvedValue({ activeId: null });
  smo.jobs.cancel.mockResolvedValue(undefined);
  smo.files.selectImage.mockResolvedValue(null);
  smo.files.authorizeDroppedImage.mockImplementation(
    async (file: { name: string }) => `G:\\dropped\\${file.name}`,
  );
  smo.files.mediaUrl.mockImplementation(
    async (path: string) => `smo-media://media/${encodeURIComponent(path)}`,
  );
  smo.works.list.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('图像模型选择器', () => {
  test('点击才安装所选模型，未自定义步数时切换模型采用推荐值并保留提示词', async () => {
    const installGate = deferred<ImageModelState>();
    smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
      modelState(modelId, modelId === 'anima-turbo'
        ? { status: 'missing', downloadedBytes: 0 }
        : {}),
    );
    smo.imageModels.install.mockReturnValue(installGate.promise);
    await renderImageForm();
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '保留这段提示词' },
    });

    await selectModel('anima-turbo');
    expect(screen.getByText('Anima Turbo')).toBeInTheDocument();
    expect(smo.imageModels.install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '下载并安装' }));
    expect(smo.imageModels.install).toHaveBeenCalledWith('anima-turbo');
    expect(screen.getByRole('button', { name: '生成图像' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('当前模型'), {
      target: { value: 'krea2-turbo' },
    });
    expect(screen.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(8);
    expect(screen.getByLabelText('图像提示词')).toHaveValue('保留这段提示词');
  });

  test('用户通过加减或输入自定义步数后跨模型保留', async () => {
    await renderImageForm();
    const steps = screen.getByRole('spinbutton', { name: '采样步数' });
    fireEvent.click(screen.getByRole('button', { name: '增加步数' }));
    expect(steps).toHaveValue(26);

    await selectModel('krea2-turbo');
    expect(steps).toHaveValue(26);
    fireEvent.change(steps, { target: { value: '12' } });
    await selectModel('anima-turbo');
    expect(steps).toHaveValue(12);
    await selectModel('qwen-image-2.1');
    expect(steps).toHaveValue(12);
  });

  test('显示当前模型的中文用途、官方来源、下载大小、显存规划与许可', async () => {
    await renderImageForm();
    expect(screen.getByText('通用生图与参考图编辑')).toBeInTheDocument();
    expect(screen.getByText('Comfy-Org/Qwen-Image-2.1')).toBeInTheDocument();
    expect(screen.getByText('16.1 GB')).toBeInTheDocument();
    expect(screen.getByText('qwen-research')).toBeInTheDocument();
    expect(screen.getByText(/推荐显存/)).toHaveTextContent('16 GiB');
    expect(screen.getByText(/推荐显存/)).toHaveTextContent('规划参考');

    await selectModel('krea2-turbo');
    expect(screen.getByText('快速写实与通用画面')).toBeInTheDocument();
    expect(screen.getByText('Comfy-Org/Krea-2')).toBeInTheDocument();
    expect(screen.getByText('17.4 GB')).toBeInTheDocument();
    expect(screen.getByText('krea-2-community-license')).toBeInTheDocument();

    await selectModel('anima-turbo');
    expect(screen.getByText('动漫与插画创作')).toBeInTheDocument();
    expect(screen.getByText('circlestone-labs/Anima')).toBeInTheDocument();
    expect(screen.getByText('5.2 GB')).toBeInTheDocument();
    expect(screen.getByText('circlestone-labs-non-commercial-license')).toBeInTheDocument();
  });

  test('下载中展示字节、百分比、当前文件和进度，取消后重新读取状态', async () => {
    let animaState = modelState('anima-turbo', {
      status: 'installing',
      downloadedBytes: 512,
      totalBytes: 1024,
      currentFile: 'diffusion_models/anima-turbo-v1.2b.safetensors',
      active: true,
    });
    smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
      modelId === 'anima-turbo' ? animaState : modelState(modelId),
    );
    await renderImageForm();
    await selectModel('anima-turbo');

    expect(await screen.findByText('50%')).toBeInTheDocument();
    expect(screen.getByText('512 B / 1.0 KB')).toBeInTheDocument();
    expect(screen.getByText('diffusion_models/anima-turbo-v1.2b.safetensors'))
      .toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '模型下载进度' }))
      .toHaveAttribute('value', '512');
    expect(smo.imageModels.install).not.toHaveBeenCalled();

    const readsBeforeCancel = smo.imageModels.getState.mock.calls.length;
    animaState = modelState('anima-turbo', { status: 'missing', downloadedBytes: 0 });
    fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
    await waitFor(() =>
      expect(smo.imageModels.cancel).toHaveBeenCalledWith('anima-turbo'),
    );
    await waitFor(() =>
      expect(smo.imageModels.getState.mock.calls.length).toBeGreaterThan(readsBeforeCancel),
    );
    expect(await screen.findByRole('button', { name: '下载并安装' })).toBeInTheDocument();
  });

  test('失败状态显示 alert，并通过下载按钮显式重试安装', async () => {
    smo.imageModels.getState.mockResolvedValue(modelState('qwen-image-2.1', {
      status: 'failed',
      downloadedBytes: 0,
      error: '模型文件校验失败',
    }));
    await renderImageForm();

    expect(await screen.findByRole('alert')).toHaveTextContent('模型文件校验失败');
    expect(smo.imageModels.install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '下载并安装' }));
    await waitFor(() =>
      expect(smo.imageModels.install).toHaveBeenCalledWith('qwen-image-2.1'),
    );
  });

  test('检查中的轮询读取错误通过 alert 显示且不会触发安装', async () => {
    smo.imageModels.getState
      .mockResolvedValueOnce(modelState('qwen-image-2.1', {
        status: 'checking',
        downloadedBytes: 0,
      }))
      .mockRejectedValue(new Error('模型检查中断'));
    await renderImageForm();

    expect(await screen.findByRole('alert')).toHaveTextContent('模型检查中断');
    expect(screen.getByText('正在检查模型文件…')).toBeInTheDocument();
    expect(smo.imageModels.install).not.toHaveBeenCalled();
  });

  test('外部模型禁用参考生图及键盘导航，但保留参考图和参考提示词草稿', async () => {
    smo.files.selectImage.mockResolvedValue('G:\\refs\\kept-reference.png');
    await renderImageForm();
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '文字草稿' },
    });
    fireEvent.click(screen.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '参考提示词草稿' },
    });
    fireEvent.click(screen.getByRole('button', { name: '选择参考图' }));
    expect(await screen.findByText('kept-reference.png')).toBeInTheDocument();

    await selectModel('krea2-turbo');
    const referenceTab = screen.getByRole('tab', { name: '参考生图' });
    expect(screen.getByRole('tab', { name: '文字生图' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(referenceTab).toBeDisabled();
    expect(referenceTab).toHaveAttribute('tabindex', '-1');
    expect(referenceTab).toHaveAttribute('title', expect.stringContaining('仅支持文字生图'));
    expect(screen.getByLabelText('图像提示词')).toHaveValue('文字草稿');
    fireEvent.keyDown(screen.getByRole('tablist', { name: '图像模式' }), { key: 'End' });
    expect(referenceTab).toHaveAttribute('aria-selected', 'false');
    expect(referenceTab).not.toHaveFocus();

    await selectModel('qwen-image-2.1');
    fireEvent.click(screen.getByRole('tab', { name: '参考生图' }));
    expect(screen.getByLabelText('图像提示词')).toHaveValue('参考提示词草稿');
    expect(screen.getByText('kept-reference.png')).toBeInTheDocument();
  });

  test('提交携带当前 modelId，忙碌时禁用安装和模型切换但保留提示词编辑', async () => {
    smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
      modelState(modelId, modelId === 'krea2-turbo'
        ? { status: 'missing', downloadedBytes: 0 }
        : {}),
    );
    const view = await renderImageForm();
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '默认模型任务' },
    });
    fireEvent.click(screen.getByRole('button', { name: '生成图像' }));
    await waitFor(() =>
      expect(smo.jobs.start).toHaveBeenCalledWith(expect.objectContaining({
        modelId: 'qwen-image-2.1',
      })),
    );

    await selectModel('krea2-turbo');
    view.rerender(<ImageForm busy />);
    expect(await screen.findByRole('button', { name: '下载并安装' })).toBeDisabled();
    expect(screen.getByLabelText('当前模型')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '忙碌时继续编辑' },
    });
    expect(screen.getByLabelText('图像提示词')).toHaveValue('忙碌时继续编辑');
  });

  test('模型切换使旧读取响应失效，不用旧 ready 状态启用生成', async () => {
    const qwenRead = deferred<ImageModelState>();
    smo.imageModels.getState.mockImplementation((modelId: ImageModelId) =>
      modelId === 'qwen-image-2.1'
        ? qwenRead.promise
        : Promise.resolve(modelState(modelId, {
            status: 'missing',
            downloadedBytes: 0,
          })),
    );
    await renderImageForm();
    await selectModel('krea2-turbo');
    expect(await screen.findByRole('button', { name: '下载并安装' })).toBeInTheDocument();

    await act(async () => {
      qwenRead.resolve(modelState('qwen-image-2.1'));
      await qwenRead.promise;
    });
    expect(screen.getByLabelText('当前模型')).toHaveValue('krea2-turbo');
    expect(screen.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下载并安装' })).toBeInTheDocument();
  });
});
