import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ImageForm } from '../../src/renderer/ImageForm';
import { StudioPage } from '../../src/renderer/StudioPage';
import { DEFAULT_MODEL_DIRECTORY } from '../../src/shared/generation-options';
import type { SmoApi } from '../../src/shared/ipc';
import type { MediaComponentId, MediaComponentState } from '../../src/shared/media-components';
import {
  loadImageModelRegistry,
  type ImageModelId,
  type ImageModelState,
} from '../../src/shared/image-models';
import type { Avatar, PromptTemplate } from '../../src/shared/types';

const avatar: Avatar = {
  id: 'avatar-1',
  name: '图像测试模特',
  photoPath: 'G:\\SMO-H3-Data\\avatars\\avatar-1.png',
  createdAt: '2026-11-10T08:00:00.000Z',
};

const imagePromptTemplates: PromptTemplate[] = [
  {
    id: 'portrait',
    name: '人像特写',
    prompt: '自然光人像，主体居中，柔和背景虚化，细腻皮肤质感，真实镜头感',
    category: 'portrait',
    builtIn: true,
  },
  {
    id: 'product',
    name: '产品主图',
    prompt: '简洁背景的产品商业摄影，主体完整，材质清晰，柔和棚拍光，构图留白',
    category: 'product',
    builtIn: true,
  },
  {
    id: 'anime-portrait',
    name: '动漫人像',
    prompt: '精致的动漫人物半身像，清晰线稿，柔和赛璐璐上色，角色表情自然，背景简洁',
    category: 'anime-portrait',
    builtIn: true,
  },
  {
    id: 'layout',
    name: '海报构图',
    prompt: '清晰的版式层级，主体突出，标题与辅助文字区域留白，网格对齐，适合后期排版',
    category: 'layout',
    builtIn: true,
  },
];

function componentState(
  id: MediaComponentId,
  overrides: Partial<MediaComponentState> = {},
): MediaComponentState {
  return {
    id,
    status: 'ready',
    downloadedBytes: 2048,
    totalBytes: 2048,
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

const imageModelDefinitions = loadImageModelRegistry();

function imageModelState(
  modelId: ImageModelId = 'qwen-image-2.1',
  overrides: Partial<ImageModelState> = {},
): ImageModelState {
  const definition = imageModelDefinitions.find((model) => model.id === modelId)!;
  return {
    ...componentState('image'),
    modelId,
    downloadedBytes: definition.totalBytes,
    totalBytes: definition.totalBytes,
    ...overrides,
  };
}

const smo = {
  speech: { getCapabilities: vi.fn() },
  components: { getState: vi.fn(), restore: vi.fn(), install: vi.fn(), cancel: vi.fn() },
  imageModels: {
    list: vi.fn(),
    getState: vi.fn(),
    install: vi.fn(),
    cancel: vi.fn(),
  },
  jobs: { start: vi.fn(), getState: vi.fn(), cancel: vi.fn() },
  promptTemplates: { list: vi.fn(), save: vi.fn(), delete: vi.fn() },
  files: {
    selectAudio: vi.fn(),
    authorizeDroppedAudio: vi.fn(),
    selectImage: vi.fn(),
    authorizeDroppedImage: vi.fn(),
    mediaUrl: vi.fn(),
  },
  works: { list: vi.fn(), setFavorite: vi.fn(), reveal: vi.fn() },
};

async function renderImage(selectedAvatar: Avatar | null = null) {
  const onCreateAvatar = vi.fn();
  const view = render(
    <StudioPage
      avatar={selectedAvatar}
      loading={false}
      error={null}
      modelDirectory={DEFAULT_MODEL_DIRECTORY}
      onCreateAvatar={onCreateAvatar}
    />,
  );
  fireEvent.click(screen.getByRole('tab', { name: '图像' }));
  const panel = screen.getByRole('tabpanel', { name: '图像' });
  await waitFor(() =>
    expect(smo.imageModels.getState).toHaveBeenCalledWith('qwen-image-2.1'),
  );
  return { panel: within(panel), onCreateAvatar, view };
}

async function waitForImageReady() {
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '生成图像' })).toBeEnabled(),
  );
}

async function addReference(panel: ReturnType<typeof within>, path: string) {
  smo.files.selectImage.mockResolvedValueOnce(path);
  fireEvent.click(panel.getByRole('button', { name: '选择参考图' }));
  expect(await panel.findByText(path.split('\\').pop() as string)).toBeInTheDocument();
}

async function loadFirstReference(
  panel: ReturnType<typeof within>,
  naturalWidth: number,
  naturalHeight: number,
) {
  const image = await panel.findByTestId('reference-image-dimensions');
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  });
  fireEvent.load(image);
  return image;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.speech.getCapabilities.mockImplementation(async (mode: 'custom' | 'clone') => ({
    speakers: mode === 'custom' ? ['Vivian'] : [],
    languages: ['Auto', 'Chinese'],
  }));
  smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
    componentState(id),
  );
  smo.components.restore.mockImplementation(async (id: MediaComponentId) =>
    componentState(id),
  );
  smo.components.install.mockImplementation(async (id: MediaComponentId) =>
    componentState(id),
  );
  smo.components.cancel.mockResolvedValue(undefined);
  smo.imageModels.list.mockResolvedValue(imageModelDefinitions);
  smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
    imageModelState(modelId),
  );
  smo.imageModels.install.mockImplementation(async (modelId: ImageModelId) =>
    imageModelState(modelId),
  );
  smo.imageModels.cancel.mockResolvedValue(undefined);
  smo.jobs.start.mockResolvedValue({ id: 'image-job-1' });
  smo.jobs.getState.mockResolvedValue({ activeId: null });
  smo.jobs.cancel.mockResolvedValue(undefined);
  smo.promptTemplates.list.mockImplementation(async () =>
    imagePromptTemplates.map((template) => ({ ...template })),
  );
  smo.promptTemplates.save.mockImplementation(async ({ name, prompt }) => ({
    id: 'image-custom-template',
    name,
    prompt,
    category: 'custom',
    builtIn: false,
  }));
  smo.promptTemplates.delete.mockResolvedValue(undefined);
  smo.files.selectAudio.mockResolvedValue(null);
  smo.files.authorizeDroppedAudio.mockImplementation(
    async (file: { name: string }) => `G:\\dropped\\${file.name}`,
  );
  smo.files.selectImage.mockResolvedValue(null);
  smo.files.authorizeDroppedImage.mockImplementation(
    async (file: { name: string }) => `G:\\dropped\\${file.name}`,
  );
  smo.files.mediaUrl.mockImplementation(
    async (path: string) => `smo-media://media/${encodeURIComponent(path)}`,
  );
  smo.works.list.mockResolvedValue([]);
  smo.works.reveal.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('图像工作区', () => {
  test('图像编辑与任务结果接入共享工作区', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    const panelElement = document.getElementById('image-main-panel') as HTMLElement;
    const editor = panelElement.querySelector('.studio-editor-pane');
    expect(editor).not.toBeNull();
    const output = within(panelElement).getByRole('complementary', { name: '任务与结果' });
    expect(within(editor as HTMLElement).getByRole('button', { name: '生成图像' })).toBeInTheDocument();
    expect(editor?.nextElementSibling).toBe(output);
    expect(output.closest('form')).toBeNull();
    expect(within(output).getByRole('region', { name: '生成结果预览' })).toHaveTextContent(
      '完成生成后在这里预览',
    );
    expect(panel.getByLabelText('图像比例').closest('.studio-parameter-grid')).not.toBeNull();
    expect(panel.getByLabelText('分辨率').closest('.studio-parameter-grid')).not.toBeNull();
    expect(panel.getByLabelText('随机种子').closest('.studio-parameter-grid')).not.toBeNull();
    expect(panel.getByRole('spinbutton', { name: '采样步数' }).closest('.studio-parameter-grid')).not.toBeNull();

    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '共享工作区图像任务' },
    });
    fireEvent.click(within(editor as HTMLElement).getByRole('button', { name: '生成图像' }));

    await waitFor(() =>
      expect(within(output).getByRole('region', { name: '任务状态' })).toBeInTheDocument(),
    );
    expect(within(output).getByRole('region', { name: '生成结果预览' })).toHaveTextContent(
      '完成生成后在这里预览',
    );
    expect(within(output).queryByLabelText('生成图像结果')).not.toBeInTheDocument();
  });

  test('文字生图与参考生图切换对应控件', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();

    const textTab = panel.getByRole('tab', { name: '文字生图' });
    const referenceTab = panel.getByRole('tab', { name: '参考生图' });
    expect(textTab).toHaveAttribute('aria-selected', 'true');
    expect(referenceTab).toHaveAttribute('aria-selected', 'false');
    expect(textTab).toHaveAttribute('tabindex', '0');
    expect(referenceTab).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(panel.getByRole('tablist', { name: '图像模式' }), {
      key: 'ArrowRight',
    });
    expect(referenceTab).toHaveAttribute('aria-selected', 'true');
    expect(referenceTab).toHaveFocus();
    expect(panel.getByRole('group', { name: '参考图拖放区' })).toBeInTheDocument();
    expect(panel.queryByLabelText('图像比例')).not.toBeInTheDocument();

    fireEvent.click(textTab);
    expect(textTab).toHaveAttribute('aria-selected', 'true');
    expect(panel.getByLabelText('图像比例')).toBeInTheDocument();
    expect(panel.queryByRole('group', { name: '参考图拖放区' })).not.toBeInTheDocument();
  });

  test('两个图像模式 panel 始终存在且仅当前 panel 可见', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();

    const textPanel = document.getElementById('text-image-panel');
    const referencePanel = document.getElementById('reference-image-panel');
    expect(textPanel).toBeVisible();
    expect(referencePanel).not.toBeVisible();
    expect(panel.getByRole('tab', { name: '文字生图' })).toHaveAttribute(
      'aria-controls',
      'text-image-panel',
    );
    expect(panel.getByRole('tab', { name: '参考生图' })).toHaveAttribute(
      'aria-controls',
      'reference-image-panel',
    );
    expect(document.querySelectorAll('#image-resolution')).toHaveLength(1);

    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    expect(textPanel).not.toBeVisible();
    expect(referencePanel).toBeVisible();
    expect(document.querySelectorAll('#image-resolution')).toHaveLength(1);

    fireEvent.click(panel.getByRole('tab', { name: '文字生图' }));
    expect(textPanel).toBeVisible();
    expect(referencePanel).not.toBeVisible();
    expect(document.querySelectorAll('#image-resolution')).toHaveLength(1);
  });

  test('文字生图与参考生图的提示词独立保留并分别提交', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();

    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '文字模式提示词 A' },
    });
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));

    const referencePrompt = panel.getByLabelText('图像提示词');
    expect(referencePrompt).toHaveValue('');
    expect(referencePrompt).toHaveAttribute('id', 'reference-image-prompt');
    fireEvent.change(referencePrompt, {
      target: { value: '参考模式提示词 B' },
    });
    await addReference(panel, 'G:\\refs\\independent-prompt.png');
    await loadFirstReference(panel, 1920, 1080);
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '参考模式提示词 B' }),
    ));

    fireEvent.click(panel.getByRole('tab', { name: '文字生图' }));
    const textPrompt = panel.getByLabelText('图像提示词');
    expect(textPrompt).toHaveValue('文字模式提示词 A');
    expect(textPrompt).toHaveAttribute('id', 'text-image-prompt');
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '文字模式提示词 A' }),
    ));

    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    expect(panel.getByLabelText('图像提示词')).toHaveValue('参考模式提示词 B');
  });

  test('应用模板只替换当前参考提示词并保留模型、参数、参考图和文字草稿', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    const referencePath = 'G:\\refs\\template-reference.png';

    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '保留这段文字草稿' },
    });
    fireEvent.change(panel.getByLabelText('随机种子'), { target: { value: '456' } });
    fireEvent.change(panel.getByLabelText('采样步数'), { target: { value: '37' } });
    fireEvent.change(panel.getByLabelText('生成数量'), { target: { value: '4' } });
    fireEvent.change(panel.getByLabelText('种子方式'), { target: { value: 'random' } });
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, referencePath);
    await loadFirstReference(panel, 1344, 768);
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '旧参考提示词' },
    });

    fireEvent.change(await panel.findByRole('combobox', { name: '选择模板' }), {
      target: { value: 'anime-portrait' },
    });
    fireEvent.click(panel.getByRole('button', { name: '应用模板' }));

    expect(panel.getByLabelText('图像提示词')).toHaveValue(
      imagePromptTemplates.find((template) => template.id === 'anime-portrait')?.prompt,
    );
    expect(panel.getByRole('tab', { name: '参考生图' })).toHaveAttribute('aria-selected', 'true');
    expect(panel.getByLabelText('当前模型')).toHaveValue('qwen-image-2.1');
    expect(panel.getByLabelText('随机种子')).toHaveValue(456);
    expect(panel.getByLabelText('采样步数')).toHaveValue(37);
    expect(panel.getByLabelText('生成数量')).toHaveValue(4);
    expect(panel.getByLabelText('种子方式')).toHaveValue('random');
    expect(panel.getByText('template-reference.png')).toBeInTheDocument();
    expect(smo.jobs.start).not.toHaveBeenCalled();

    fireEvent.click(panel.getByRole('tab', { name: '文字生图' }));
    expect(panel.getByLabelText('图像提示词')).toHaveValue('保留这段文字草稿');
  });

  test('保存模板读取当前提示词但不会启动生成', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '  当前图像草稿  ' },
    });

    fireEvent.change(await panel.findByLabelText('模板名称'), {
      target: { value: '  我的图像模板  ' },
    });
    fireEvent.click(panel.getByRole('button', { name: '保存当前提示词' }));

    await waitFor(() => expect(smo.promptTemplates.save).toHaveBeenCalledWith({
      name: '我的图像模板',
      prompt: '当前图像草稿',
    }));
    expect(panel.getByLabelText('图像提示词')).toHaveValue('  当前图像草稿  ');
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('参考生图没有参考图时说明原因且不能提交', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '没有参考图也不能提交' },
    });
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));

    const submit = panel.getByRole('button', { name: '生成图像' });
    expect(submit).toBeDisabled();
    expect(panel.getByText(/至少.*1.*参考图/)).toHaveAttribute('role', 'status');
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('参考生图添加首图后等待自然尺寸读取', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));

    await addReference(panel, 'G:\\refs\\landscape.png');

    expect(panel.queryByText('0 / 4')).not.toBeInTheDocument();
    expect(panel.getByText('1 / 4')).toBeInTheDocument();
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(panel.getByText(/正在读取首图尺寸/)).toHaveAttribute('role', 'status');
  });

  test('参考生图按横向首图自然比例提交 1MP 尺寸和路径', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '  根据首图延伸画面  ' },
    });
    await addReference(panel, 'G:\\refs\\landscape.png');
    await loadFirstReference(panel, 1920, 1080);

    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled());
    expect(panel.getByLabelText('分辨率')).toHaveValue('1');
    expect(panel.getByText(/输出 1376 × 768 px/)).toHaveAttribute('role', 'status');
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith({
      mode: 'image',
      modelId: 'qwen-image-2.1',
      prompt: '根据首图延伸画面',
      width: 1376,
      height: 768,
      seed: 42,
      steps: 25,
      batchCount: 1,
      seedMode: 'increment',
      referenceImagePaths: ['G:\\refs\\landscape.png'],
    }));
  });

  test('参考生图按竖向首图自然比例提交尺寸', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '竖图参考生图' },
    });
    await addReference(panel, 'G:\\refs\\portrait.png');
    await loadFirstReference(panel, 1200, 1600);
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ width: 896, height: 1184 }),
    ));
  });

  test.each([
    [2, 1920, 1088],
    [4, 2720, 1536],
  ])('参考生图横向首图 %iMP 使用首图比例和具体像素', async (mp, width, height) => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: `${mp}MP 参考生图` },
    });
    await addReference(panel, 'G:\\refs\\landscape.png');
    await loadFirstReference(panel, 1920, 1080);

    const resolution = panel.getByLabelText('分辨率');
    fireEvent.change(resolution, { target: { value: String(mp) } });
    expect(resolution).toHaveDisplayValue(`${width} × ${height} px`);
    expect(within(resolution).getAllByRole('option').every(
      (option) => /^\d+ × \d+ px$/.test(option.textContent ?? ''),
    )).toBe(true);
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ width, height }),
    ));
  });

  test.each([
    { naturalWidth: 10000, naturalHeight: 1, width: 102400, height: 0 },
    { naturalWidth: 100000, naturalHeight: 1000, width: 10240, height: 96 },
  ])('极端首图 $naturalWidth × $naturalHeight 的无效输出被禁止', async ({
    naturalWidth,
    naturalHeight,
    width,
    height,
  }) => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '极端比例不能提交' },
    });
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, 'G:\\refs\\extreme.png');
    await loadFirstReference(panel, naturalWidth, naturalHeight);

    const submit = panel.getByRole('button', { name: '生成图像' });
    expect(submit).toBeDisabled();
    expect(panel.getByText(/输出尺寸无效/)).toHaveTextContent(/256.*4096.*32/);
    const resolution = panel.getByLabelText('分辨率');
    expect(within(resolution).getByRole('option', {
      name: new RegExp(`${width} × ${height} px`),
    })).toBeDisabled();

    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('无效 MP 可改回有效档位并恢复提交', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '调整 MP 恢复提交' },
    });
    await addReference(panel, 'G:\\refs\\wide.png');
    await loadFirstReference(panel, 10000, 1000);

    const resolution = panel.getByLabelText('分辨率');
    fireEvent.change(resolution, { target: { value: '0.3' } });
    const submit = panel.getByRole('button', { name: '生成图像' });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    expect(await panel.findByRole('alert')).toHaveTextContent('输出尺寸无效');
    expect(smo.jobs.start).not.toHaveBeenCalled();

    fireEvent.change(resolution, { target: { value: '1' } });
    expect(panel.queryByRole('alert')).not.toBeInTheDocument();
    expect(panel.getByText(/输出 3232 × 320 px/)).toBeInTheDocument();
    expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled();
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ width: 3232, height: 320 }),
    ));
  });

  test('参考生图按选择顺序提交 4 张参考图路径', async () => {
    const paths = Array.from({ length: 4 }, (_, index) => `G:\\refs\\ordered-${index + 1}.png`);
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '四张参考图保持顺序' },
    });
    for (const path of paths) {
      await addReference(panel, path);
    }
    await loadFirstReference(panel, 1000, 1000);

    const items = within(panel.getByRole('list', { name: '已选参考图' }))
      .getAllByRole('listitem');
    expect(items).toHaveLength(4);
    items.forEach((item, index) => {
      expect(item).toHaveTextContent(`${index + 1}`);
      expect(item).toHaveTextContent(`ordered-${index + 1}.png`);
    });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({ referenceImagePaths: paths }),
    ));
  });

  test('删除首图后旧 mediaUrl 响应不能替换新首图', async () => {
    const oldPath = 'G:\\refs\\old-first.png';
    const newPath = 'G:\\refs\\new-first.png';
    const newUrl = 'smo-media://media/new-first.png';
    const oldMedia = deferred<string>();
    const newMedia = deferred<string>();
    smo.files.mediaUrl.mockImplementation(async (path: string) => {
      if (path === oldPath) return oldMedia.promise;
      if (path === newPath) return newMedia.promise;
      return `smo-media://media/${encodeURIComponent(path)}`;
    });
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, oldPath);
    await addReference(panel, newPath);
    await waitFor(() => expect(smo.files.mediaUrl).toHaveBeenCalledWith(oldPath));

    fireEvent.click(panel.getByRole('button', { name: '删除参考图 1' }));
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(panel.getByText(/正在读取首图尺寸/)).toBeInTheDocument();
    await act(async () => {
      newMedia.resolve(newUrl);
      await newMedia.promise;
    });
    await loadFirstReference(panel, 1200, 1600);
    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled());
    expect(panel.getByText(/输出 896 × 1184 px/)).toBeInTheDocument();

    await act(async () => {
      oldMedia.resolve('smo-media://media/old-first.png');
      await oldMedia.promise;
    });
    expect(panel.getByTestId('reference-image-dimensions')).toHaveAttribute('src', newUrl);
    expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled();
    expect(panel.getByText(/输出 896 × 1184 px/)).toBeInTheDocument();

    fireEvent.click(panel.getByRole('button', { name: '删除参考图 1' }));
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(panel.getByText(/至少.*1.*参考图/)).toBeInTheDocument();
  });

  test('同路径删除重选使旧尺寸失效并创建新 probe', async () => {
    const path = 'G:\\refs\\same-path.png';
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, path);
    const oldImage = await loadFirstReference(panel, 1920, 1080);
    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled());

    fireEvent.click(panel.getByRole('button', { name: '删除参考图 1' }));
    await addReference(panel, path);
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(panel.getByText(/正在读取首图尺寸/)).toBeInTheDocument();

    const newImage = await loadFirstReference(panel, 1200, 1600);
    expect(newImage).not.toBe(oldImage);
    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled());
    expect(panel.getByText(/输出 896 × 1184 px/)).toBeInTheDocument();
  });

  test('同路径重选时旧 mediaUrl 响应不能替换新代次', async () => {
    const path = 'G:\\refs\\same-path-race.png';
    const newUrl = 'smo-media://media/same-path-new.png';
    const oldMedia = deferred<string>();
    const newMedia = deferred<string>();
    let selectingNew = false;
    smo.files.mediaUrl.mockImplementation(async (mediaPath: string) => {
      if (mediaPath !== path) {
        return `smo-media://media/${encodeURIComponent(mediaPath)}`;
      }
      return selectingNew ? newMedia.promise : oldMedia.promise;
    });
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, path);
    await waitFor(() => expect(smo.files.mediaUrl).toHaveBeenCalledWith(path));

    fireEvent.click(panel.getByRole('button', { name: '删除参考图 1' }));
    selectingNew = true;
    await addReference(panel, path);
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    await act(async () => {
      newMedia.resolve(newUrl);
      await newMedia.promise;
    });
    await loadFirstReference(panel, 1200, 1600);
    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled());
    expect(panel.getByText(/输出 896 × 1184 px/)).toBeInTheDocument();

    await act(async () => {
      oldMedia.resolve('smo-media://media/same-path-old.png');
      await oldMedia.promise;
    });
    expect(panel.getByTestId('reference-image-dimensions')).toHaveAttribute('src', newUrl);
    expect(panel.getByText(/输出 896 × 1184 px/)).toBeInTheDocument();
    expect(panel.queryByText(/输出 1376 × 768 px/)).not.toBeInTheDocument();
  });

  test('切换模式保留参考图草稿且文字生图始终提交空路径数组', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '模式切换保留草稿' },
    });
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, 'G:\\refs\\draft.png');
    await loadFirstReference(panel, 1920, 1080);

    fireEvent.click(panel.getByRole('tab', { name: '文字生图' }));
    expect(panel.queryByRole('group', { name: '参考图拖放区' })).not.toBeInTheDocument();
    expect(panel.queryByAltText('参考图 1：draft.png')).not.toBeInTheDocument();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    expect(panel.getByText('draft.png')).toBeInTheDocument();
    expect(panel.getByText(/输出 1376 × 768 px/)).toBeInTheDocument();

    fireEvent.click(panel.getByRole('tab', { name: '文字生图' }));
    fireEvent.change(panel.getByLabelText('图像比例'), {
      target: { value: '16:9 (Widescreen)' },
    });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 1376,
        height: 768,
        referenceImagePaths: [],
      }),
    ));
  });

  test('参考生图 busy 禁用参考图和参数控件但保留提示词编辑', async () => {
    const view = render(<ImageForm active pageActive />);
    const panel = within(screen.getByRole('region', { name: '图像制作' }));
    await waitForImageReady();
    fireEvent.click(panel.getByRole('tab', { name: '参考生图' }));
    await addReference(panel, 'G:\\refs\\busy.png');
    await loadFirstReference(panel, 1000, 1000);

    view.rerender(<ImageForm active pageActive busy />);

    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(panel.getByRole('button', { name: '选择参考图' })).toBeDisabled();
    expect(panel.getByRole('button', { name: '删除参考图 1' })).toBeDisabled();
    expect(panel.getByRole('group', { name: '参考图拖放区' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(panel.getByLabelText('分辨率')).toBeDisabled();
    expect(panel.getByLabelText('随机种子')).toBeDisabled();
    expect(panel.getByRole('spinbutton', { name: '采样步数' })).toBeDisabled();
    expect(panel.getByLabelText('生成数量')).toBeDisabled();
    expect(panel.getByLabelText('种子方式')).toBeDisabled();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: 'busy 参考图草稿' },
    });
    expect(panel.getByLabelText('图像提示词')).toHaveValue('busy 参考图草稿');
  });

  test('图像 jobs:start 后等待活动任务同步成功才解除本地提交锁', async () => {
    const refreshGate = deferred<{ activeId: string | null }>();
    smo.jobs.getState
      .mockResolvedValueOnce({ activeId: null })
      .mockImplementationOnce(() => refreshGate.promise)
      .mockResolvedValue({ activeId: 'image-job-1' });
    const { panel } = await renderImage();
    await waitForImageReady();
    await waitFor(() => expect(smo.jobs.getState).toHaveBeenCalledTimes(1));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '等待任务状态同步的图像' },
    });

    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    const submitting = await panel.findByRole('button', { name: '正在提交…' });
    expect(submitting).toBeDisabled();
    fireEvent.submit(submitting.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      refreshGate.resolve({ activeId: 'image-job-1' });
      await refreshGate.promise;
    });
    expect(await panel.findByRole('button', { name: '生成图像' })).toBeDisabled();
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);
  });

  test('图像活动任务同步失败保持禁用，后续 activeId 到达后恢复且不重复提交', async () => {
    smo.jobs.getState
      .mockResolvedValueOnce({ activeId: null })
      .mockRejectedValueOnce(new Error('任务状态读取失败'))
      .mockResolvedValue({ activeId: 'image-job-1' });
    const { panel } = await renderImage();
    await waitForImageReady();
    await waitFor(() => expect(smo.jobs.getState).toHaveBeenCalledTimes(1));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '同步失败后不能重复提交的图像' },
    });

    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    expect(await panel.findByRole('alert')).toHaveTextContent(/任务状态同步失败/);
    const submitting = panel.getByRole('button', { name: '正在提交…' });
    expect(submitting).toBeDisabled();
    fireEvent.submit(submitting.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(panel.queryByText(/任务状态同步失败/)).not.toBeInTheDocument();
      expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    }, { timeout: 3_000 });
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);
  });

  test('图像同步失败后成功查询 null 也解除等待且不重复提交', async () => {
    smo.jobs.getState
      .mockResolvedValueOnce({ activeId: null })
      .mockRejectedValueOnce(new Error('任务状态读取失败'))
      .mockResolvedValue({ activeId: null });
    const { panel } = await renderImage();
    await waitForImageReady();
    await waitFor(() => expect(smo.jobs.getState).toHaveBeenCalledTimes(1));
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '任务已结束但状态同步成功的图像' },
    });

    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    expect(await panel.findByRole('alert')).toHaveTextContent(/任务状态同步失败/);
    const submitting = panel.getByRole('button', { name: '正在提交…' });
    expect(submitting).toBeDisabled();
    fireEvent.submit(submitting.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(panel.queryByText(/任务状态同步失败/)).not.toBeInTheDocument();
      expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled();
    }, { timeout: 3_000 });
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);
  });

  test('图像模型慢响应轮询串行调度并最终更新进度，卸载后不再读取', async () => {
    vi.useFakeTimers();
    const slowPoll = deferred<ImageModelState>();
    smo.imageModels.getState
      .mockResolvedValueOnce(imageModelState('qwen-image-2.1', {
        status: 'installing',
        downloadedBytes: 256,
        totalBytes: 1024,
        currentFile: 'qwen-image.safetensors',
        active: true,
      }))
      .mockReturnValueOnce(slowPoll.promise)
      .mockResolvedValue(imageModelState('qwen-image-2.1', {
        status: 'installing',
        downloadedBytes: 768,
        totalBytes: 1024,
        currentFile: 'qwen-image.safetensors',
        active: true,
      }));
    const view = render(<ImageForm active pageActive />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(2);

    await act(async () => {
      slowPoll.resolve(imageModelState('qwen-image-2.1', {
        status: 'installing',
        downloadedBytes: 512,
        totalBytes: 1024,
        currentFile: 'qwen-image.safetensors',
        active: true,
      }));
      await slowPoll.promise;
    });
    expect(screen.getByRole('progressbar', { name: '模型下载进度' }))
      .toHaveAttribute('value', '512');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('progressbar', { name: '模型下载进度' }))
      .toHaveAttribute('value', '768');

    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(3);
  });

  test('图像 active=false 或 pageActive=false 时不读取组件，激活后才读取', async () => {
    const view = render(<ImageForm active={false} pageActive={false} />);
    expect(smo.imageModels.getState).not.toHaveBeenCalled();
    expect(smo.imageModels.list).not.toHaveBeenCalled();

    view.rerender(<ImageForm active pageActive={false} />);
    expect(smo.imageModels.getState).not.toHaveBeenCalled();
    expect(smo.imageModels.list).not.toHaveBeenCalled();
    view.rerender(<ImageForm active={false} pageActive />);
    expect(smo.imageModels.getState).not.toHaveBeenCalled();
    expect(smo.imageModels.list).not.toHaveBeenCalled();

    view.rerender(<ImageForm active pageActive />);
    await waitFor(() =>
      expect(smo.imageModels.getState).toHaveBeenCalledWith('qwen-image-2.1'),
    );
    expect(smo.imageModels.getState).toHaveBeenCalledTimes(1);
    expect(smo.imageModels.list).toHaveBeenCalledTimes(1);
  });

  test('图像隐藏时禁止安装并停止轮询，过期结果在恢复后不会覆盖最新状态', async () => {
    const installGate = deferred<ImageModelState>();
    let imageState = imageModelState('qwen-image-2.1', {
      status: 'missing',
      downloadedBytes: 0,
    });
    let installStarted = false;
    smo.imageModels.getState.mockImplementation(async () => imageState);
    smo.imageModels.install.mockImplementation(() => {
      installStarted = true;
      return installGate.promise;
    });
    const view = render(<ImageForm active pageActive />);
    const installButton = await screen.findByRole('button', { name: '下载并安装' });

    view.rerender(<ImageForm active={false} pageActive />);
    fireEvent.click(installButton);
    expect(smo.imageModels.install).not.toHaveBeenCalled();

    view.rerender(<ImageForm active pageActive />);
    fireEvent.click(await screen.findByRole('button', { name: '下载并安装' }));
    await waitFor(() => expect(installStarted).toBe(true));
    await waitFor(() =>
      expect(smo.imageModels.getState.mock.calls.length).toBeGreaterThanOrEqual(3),
    );

    view.rerender(<ImageForm active={false} pageActive />);
    const readsAtHide = smo.imageModels.getState.mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(smo.imageModels.getState.mock.calls.length).toBe(readsAtHide);

    imageState = imageModelState();
    await act(async () => {
      installGate.resolve(imageState);
      await installGate.promise;
    });
    expect(screen.queryByText('Qwen Image 2.1 已就绪')).not.toBeInTheDocument();

    view.rerender(<ImageForm active pageActive />);
    expect(await screen.findByText('Qwen Image 2.1 已就绪')).toBeInTheDocument();
  });

  test('图像无需数字模特，提供实际像素和默认参数且不含视频专属控件', async () => {
    const { panel, onCreateAvatar } = await renderImage();
    await waitForImageReady();

    expect(screen.queryByRole('heading', { name: '还没有数字模特' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '当前人物预览' })).not.toBeInTheDocument();
    expect(onCreateAvatar).not.toHaveBeenCalled();
    expect(panel.getByLabelText('图像提示词').tagName).toBe('TEXTAREA');
    expect(panel.getByLabelText('图像比例')).toHaveValue('1:1 (Square)');

    const resolution = panel.getByLabelText('分辨率');
    expect(resolution).toHaveValue('1');
    expect(within(resolution).getAllByRole('option').map((option) => [
      option.getAttribute('value'),
      option.textContent,
    ])).toEqual([
      ['0.3', '576 × 576 px'],
      ['0.4', '640 × 640 px'],
      ['0.55', '768 × 768 px'],
      ['0.7', '864 × 864 px'],
      ['0.85', '960 × 960 px'],
      ['1', '1024 × 1024 px'],
      ['1.2', '1120 × 1120 px'],
      ['2', '1440 × 1440 px'],
      ['4', '2048 × 2048 px'],
    ]);
    expect(within(resolution).getByRole('option', { name: '1024 × 1024 px' })).toBeInTheDocument();
    expect(within(resolution).getAllByRole('option').every(
      (option) => /^\d+ × \d+ px$/.test(option.textContent ?? ''),
    )).toBe(true);
    expect(panel.getByLabelText('随机种子')).toHaveValue(42);
    expect(panel.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(25);
    expect(panel.getByLabelText('生成数量')).toHaveValue(1);
    expect(panel.getByLabelText('种子方式')).toHaveValue('increment');
    expect(within(panel.getByLabelText('种子方式')).getByRole('option', { name: '递增' }))
      .toBeInTheDocument();
    expect(within(panel.getByLabelText('种子方式')).getByRole('option', { name: '随机' }))
      .toBeInTheDocument();
    expect(panel.queryByText(/AI 润色|图片编辑|参考人物|当前模特/)).not.toBeInTheDocument();
    expect(panel.queryByRole('group', { name: '参考图拖放区' })).not.toBeInTheDocument();
    expect(panel.queryByLabelText('H3 模型')).not.toBeInTheDocument();
    expect(panel.queryByLabelText('视频时长（秒）')).not.toBeInTheDocument();

    fireEvent.change(panel.getByLabelText('图像比例'), {
      target: { value: '16:9 (Widescreen)' },
    });
    expect(panel.getByLabelText('分辨率')).toHaveDisplayValue('1376 × 768 px');
  });

  test('图像采样步数支持加减、直接输入和推荐值提示', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    const input = panel.getByRole('spinbutton', { name: '采样步数' });

    fireEvent.click(panel.getByRole('button', { name: '增加步数' }));
    expect(input).toHaveValue(26);
    expect(document.getElementById('image-steps-hint')).toHaveAttribute('aria-live', 'polite');
    expect(panel.getByText('高于推荐值会增加耗时')).toBeInTheDocument();

    fireEvent.click(panel.getByRole('button', { name: '减少步数' }));
    expect(input).toHaveValue(25);
    expect(panel.queryByText('高于推荐值会增加耗时')).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '30' } });
    expect(input).toHaveValue(30);
  });

  test('图像 jobs:start 包含批次参数、实际宽高、种子和步数并刷新 busy', async () => {
    smo.jobs.getState.mockImplementation(async () => ({
      activeId: smo.jobs.start.mock.calls.length > 0 ? 'image-job-1' : null,
    }));
    const { panel } = await renderImage();
    await waitForImageReady();

    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '  清晨山谷中的红色木屋  ' },
    });
    fireEvent.change(panel.getByLabelText('图像比例'), {
      target: { value: '16:9 (Widescreen)' },
    });
    fireEvent.change(panel.getByLabelText('分辨率'), { target: { value: '1' } });
    fireEvent.change(panel.getByLabelText('随机种子'), { target: { value: '123456' } });
    fireEvent.change(panel.getByRole('spinbutton', { name: '采样步数' }), {
      target: { value: '30' },
    });
    fireEvent.change(panel.getByLabelText('生成数量'), { target: { value: '3' } });
    fireEvent.change(panel.getByLabelText('种子方式'), { target: { value: 'random' } });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    await waitFor(() =>
      expect(smo.jobs.start).toHaveBeenCalledWith({
        mode: 'image',
        modelId: 'qwen-image-2.1',
        prompt: '清晨山谷中的红色木屋',
        width: 1376,
        height: 768,
        seed: 123456,
        steps: 30,
        batchCount: 3,
        seedMode: 'random',
        referenceImagePaths: [],
      }),
    );
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('avatarId');
    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled());
  });

  test('图像模型未 ready 只禁用图像，不影响语音和视频生成入口', async () => {
    smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
      imageModelState(modelId, { status: 'missing', downloadedBytes: 0 }),
    );
    const { panel } = await renderImage(avatar);

    expect(await panel.findByRole('button', { name: '下载并安装' })).toBeEnabled();
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();

    fireEvent.click(screen.getByRole('tab', { name: '语音' }));
    smo.files.selectAudio.mockResolvedValueOnce('G:\\references\\speech-reference.wav');
    fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
    const speechPanel = screen.getByRole('region', { name: '语音制作' });
    expect(await within(speechPanel).findByText('speech-reference.wav')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: '生成语音' })).toBeEnabled());
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(screen.queryByRole('region', { name: '当前人物预览' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
  });

  test('图像模型检查时轮询、隐藏安装入口并禁用生成', async () => {
    smo.imageModels.getState.mockImplementation(async (modelId: ImageModelId) =>
      imageModelState(modelId, {
        status: 'checking',
        downloadedBytes: 0,
        active: false,
      }),
    );
    const { panel } = await renderImage();

    expect(await panel.findByText('正在检查模型文件…')).toBeInTheDocument();
    expect(panel.getByText('正在核对本地文件，无需重复下载。')).toBeInTheDocument();
    expect(panel.queryByRole('button', { name: '下载并安装' })).not.toBeInTheDocument();
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();
    await waitFor(() =>
      expect(smo.imageModels.getState.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
  });

  test('图像模型状态读取失败后通过重试检查重新读取', async () => {
    smo.imageModels.getState
      .mockRejectedValueOnce(new Error('Qwen 状态读取失败'))
      .mockResolvedValue(imageModelState());
    const { panel } = await renderImage();

    expect(await panel.findByText('无法读取模型状态')).toBeInTheDocument();
    expect(await panel.findByRole('alert')).toHaveTextContent('Qwen 状态读取失败');
    fireEvent.click(panel.getByRole('button', { name: '重试检查' }));

    await waitFor(() => expect(smo.imageModels.getState).toHaveBeenCalledTimes(2));
    expect(await panel.findByText('Qwen Image 2.1 已就绪')).toBeInTheDocument();
  });

  test('图像模型安装显示进度并在 ready 后恢复生成', async () => {
    const installGate = deferred<void>();
    let imageState = imageModelState('qwen-image-2.1', {
      status: 'missing',
      downloadedBytes: 0,
      totalBytes: 2048,
    });
    smo.imageModels.getState.mockImplementation(async () => imageState);
    smo.imageModels.install.mockImplementation(async () => {
      imageState = imageModelState('qwen-image-2.1', {
        status: 'installing',
        downloadedBytes: 1024,
        totalBytes: 2048,
        currentFile: 'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
        active: true,
      });
      await installGate.promise;
      imageState = imageModelState();
      return imageState;
    });
    const { panel } = await renderImage();

    fireEvent.click(await panel.findByRole('button', { name: '下载并安装' }));
    expect(await panel.findByText('50%')).toBeInTheDocument();
    expect(panel.getByRole('progressbar', { name: '模型下载进度' })).toHaveAttribute(
      'value',
      '1024',
    );
    expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled();

    await act(async () => installGate.resolve());
    expect(await panel.findByText('Qwen Image 2.1 已就绪')).toBeInTheDocument();
    await waitForImageReady();
  });

  test('图像全局 busy 禁用生成和参数控件但保留提示词编辑', async () => {
    smo.jobs.getState.mockResolvedValue({ activeId: 'video-job-1' });
    const { panel } = await renderImage();

    await waitFor(() => expect(panel.getByRole('button', { name: '生成图像' })).toBeDisabled());
    expect(panel.getByLabelText('图像比例')).toBeDisabled();
    expect(panel.getByLabelText('分辨率')).toBeDisabled();
    expect(panel.getByLabelText('随机种子')).toBeDisabled();
    expect(panel.getByRole('spinbutton', { name: '采样步数' })).toBeDisabled();
    expect(panel.getByLabelText('生成数量')).toBeDisabled();
    expect(panel.getByLabelText('种子方式')).toBeDisabled();
    expect(panel.getByRole('button', { name: '增加步数' })).toBeDisabled();
    expect(panel.getByRole('button', { name: '减少步数' })).toBeDisabled();

    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: 'busy 时继续编辑图像草稿' },
    });
    expect(panel.getByLabelText('图像提示词')).toHaveValue('busy 时继续编辑图像草稿');
  });

  test('图像提交中有明确 busy，错误后保留草稿且不会重复启动任务', async () => {
    const startGate = deferred<{ id: string }>();
    smo.jobs.start.mockImplementation(() => startGate.promise);
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '提交失败后保留这幅画面' },
    });

    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));
    const submitting = await panel.findByRole('button', { name: '正在提交…' });
    expect(submitting).toBeDisabled();
    fireEvent.submit(submitting.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);

    await act(async () => startGate.reject(new Error('图像后端不可用')));
    expect(await panel.findByRole('alert')).toHaveTextContent('图像后端不可用');
    expect(panel.getByLabelText('图像提示词')).toHaveValue('提交失败后保留这幅画面');
    expect(panel.getByRole('button', { name: '生成图像' })).toBeEnabled();
  });

  test('图像空提示词显示错误且不提交', async () => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    expect(await panel.findByRole('alert')).toHaveTextContent('请填写图像提示词');
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test.each([-1, 1.5])('图像随机种子 %s 非法时显示错误且不提交', async (seed) => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '非法种子不能提交' },
    });
    fireEvent.change(panel.getByLabelText('随机种子'), {
      target: { value: String(seed) },
    });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    expect(await panel.findByRole('alert')).toHaveTextContent(/随机种子.*非负.*整数/);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test.each([0, 101, 1.5])('图像采样步数 %s 非法时显示错误且不提交', async (steps) => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '非法步数不能提交' },
    });
    fireEvent.change(panel.getByRole('spinbutton', { name: '采样步数' }), {
      target: { value: String(steps) },
    });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    expect(await panel.findByRole('alert')).toHaveTextContent(/采样步数.*1.*100.*整数/);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test.each([0, 21, 1.5])('图像生成数量 %s 非法时显示错误且不提交', async (batchCount) => {
    const { panel } = await renderImage();
    await waitForImageReady();
    fireEvent.change(panel.getByLabelText('图像提示词'), {
      target: { value: '非法生成数量不能提交' },
    });
    fireEvent.change(panel.getByLabelText('生成数量'), {
      target: { value: String(batchCount) },
    });
    fireEvent.click(panel.getByRole('button', { name: '生成图像' }));

    expect(await panel.findByRole('alert')).toHaveTextContent(/生成数量.*1.*20.*整数/);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('复用参考参数只回填并精确保留尺寸、批次和种子设置', async () => {
    const parameters = {
      modelId: 'qwen-image-2.1' as const,
      prompt: '复用这张参考图的构图',
      width: 1280,
      height: 704,
      steps: 37,
      seed: 987654321,
      seedMode: 'random' as const,
      referenceImagePaths: ['G:\\refs\\reuse-first.png', 'G:\\refs\\reuse-second.png'],
      batchCount: 4,
    };
    render(<ImageForm reuseIntent={{ token: 1, parameters }} />);

    expect(await screen.findByText('reuse-first.png')).toBeInTheDocument();
    expect(screen.getByText('reuse-second.png')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '参考生图' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('图像提示词')).toHaveValue(parameters.prompt);
    expect(screen.getByLabelText('随机种子')).toHaveValue(parameters.seed);
    expect(screen.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(parameters.steps);
    expect(screen.getByLabelText('生成数量')).toHaveValue(parameters.batchCount);
    expect(screen.getByLabelText('种子方式')).toHaveValue(parameters.seedMode);
    expect(screen.getByLabelText('分辨率')).toHaveValue('reuse');
    expect(screen.getByLabelText('分辨率')).toHaveDisplayValue('1280 × 704 px（复用）');
    expect(smo.jobs.start).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.getByRole('button', { name: '生成图像' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '生成图像' }));
    await waitFor(() => expect(smo.jobs.start).toHaveBeenCalledWith({
      mode: 'image',
      modelId: parameters.modelId,
      prompt: parameters.prompt,
      width: 1280,
      height: 704,
      steps: 37,
      seed: 987654321,
      batchCount: 4,
      seedMode: 'random',
      referenceImagePaths: parameters.referenceImagePaths,
    }));
  });

  test('复用的 steps 不被后续模型默认值覆盖，外部模型仍禁用参考 tab', async () => {
    render(<ImageForm reuseIntent={{
      token: 1,
      parameters: {
        modelId: 'anima-turbo',
        prompt: '外部模型复用',
        width: 1344,
        height: 768,
        steps: 39,
        seed: 42,
        seedMode: 'increment',
        referenceImagePaths: [],
        batchCount: 2,
      },
    }} />);

    await waitFor(() => expect(screen.getByLabelText('当前模型')).toHaveValue('anima-turbo'));
    expect(screen.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(39);
    expect(screen.getByRole('tab', { name: '参考生图' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('当前模型'), { target: { value: 'krea2-turbo' } });
    expect(screen.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(39);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('修改比例会清除复用尺寸 override，未涉及的另一模式草稿仍保留', async () => {
    const view = render(<ImageForm />);
    fireEvent.click(screen.getByRole('tab', { name: '参考生图' }));
    fireEvent.change(screen.getByLabelText('图像提示词'), {
      target: { value: '不应被覆盖的参考草稿' },
    });
    view.rerender(<ImageForm reuseIntent={{
      token: 1,
      parameters: {
        modelId: 'qwen-image-2.1',
        prompt: '新的文字复用提示词',
        width: 1280,
        height: 704,
        steps: 33,
        seed: 42,
        seedMode: 'increment',
        referenceImagePaths: [],
        batchCount: 1,
      },
    }} />);

    expect(screen.getByRole('tab', { name: '文字生图' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('分辨率')).toHaveValue('reuse');
    fireEvent.change(screen.getByLabelText('图像比例'), {
      target: { value: '16:9 (Widescreen)' },
    });
    expect(screen.getByLabelText('分辨率')).toHaveValue('1');

    fireEvent.click(screen.getByRole('tab', { name: '参考生图' }));
    expect(screen.getByLabelText('图像提示词')).toHaveValue('不应被覆盖的参考草稿');
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('复用参考图授权或文件缺失时清晰报错且不能自动生成', async () => {
    smo.files.mediaUrl.mockRejectedValue(new Error('Media file is not allowed'));
    render(<ImageForm reuseIntent={{
      token: 1,
      parameters: {
        modelId: 'qwen-image-2.1',
        prompt: '不能绕过参考图授权',
        width: 1280,
        height: 704,
        steps: 33,
        seed: 42,
        seedMode: 'increment',
        referenceImagePaths: ['G:\\missing\\reference.png'],
        batchCount: 1,
      },
    }} />);

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => /参考图.*(无法使用|授权)|Media file is not allowed/.test(alert.textContent ?? ''))).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: '生成图像' })).toBeDisabled());
    fireEvent.submit(screen.getByRole('button', { name: '生成图像' }).closest('form')!);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });
});
