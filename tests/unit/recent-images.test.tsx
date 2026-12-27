import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RecentImagesPanel } from '../../src/renderer/RecentImagesPanel';
import { parseImageReuseParameters } from '../../src/shared/image-reuse';
import type { SmoApi } from '../../src/shared/ipc';
import type { Work } from '../../src/shared/types';

const outputDirectory = 'G:\\H3Selflift整合包\\ComfyUI\\output';
const outputPath = `${outputDirectory}\\SMO-Image\\image-work-1.png`;

function createImageWork(overrides: Partial<Work> = {}): Work {
  return {
    id: 'image-work-1',
    avatarId: null,
    mode: 'image',
    outputPath,
    status: 'done',
    createdAt: '2026-11-14T08:00:00.000Z',
    title: '晨光海报',
    completedAt: '2026-11-14T08:01:00.000Z',
    promptId: 'prompt-1',
    metadata: {
      modelId: 'anima-turbo',
      workflowVersion: 'anima-turbo.json',
      batchId: 'batch-1',
      batchIndex: 2,
      batchTotal: 3,
      batchBaseSeed: 123000,
      batchSeedMode: 'random',
      request: {
        mode: 'image',
        modelId: 'anima-turbo',
        prompt: '玻璃温室里的晨光',
        width: 1344,
        height: 768,
        steps: 31,
        seed: 123456,
        batchCount: 1,
        seedMode: 'increment',
        referenceImagePaths: [],
        retryOf: 'older-work',
      },
    },
    error: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const smo = {
  works: {
    list: vi.fn(),
    setFavorite: vi.fn(),
    reveal: vi.fn(),
    download: vi.fn(),
  },
  files: { mediaUrl: vi.fn() },
  jobs: { start: vi.fn() },
};

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.works.list.mockResolvedValue([createImageWork()]);
  smo.works.setFavorite.mockImplementation(async (id: string, favorite: boolean) => {
    const work = createImageWork({ id });
    return {
      ...work,
      metadata: { ...work.metadata, favorite },
    };
  });
  smo.works.reveal.mockResolvedValue(undefined);
  smo.works.download.mockResolvedValue('G:\\exports\\image-work-1.png');
  smo.files.mediaUrl.mockImplementation(
    async (path: string) => `smo-media://media/${encodeURIComponent(path)}`,
  );
  smo.jobs.start.mockResolvedValue({ id: 'unexpected-job' });
});

afterEach(() => {
  cleanup();
});

describe('RecentImagesPanel', () => {
  test('收藏、取消收藏、复用和打开输出目录都不会启动生成', async () => {
    const onReuse = vi.fn();
    const onOpenWorks = vi.fn();
    render(<RecentImagesPanel active onReuse={onReuse} onOpenWorks={onOpenWorks} />);

    const item = (await screen.findByText('image-work-1')).closest('li') as HTMLElement;
    expect(within(item).getByText('anima-turbo')).toBeInTheDocument();
    expect(within(item).getByText('已完成（done）')).toBeInTheDocument();
    expect(await within(item).findByRole('img', { name: '作品 image-work-1' })).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(outputPath)}`,
    );

    fireEvent.click(within(item).getByRole('button', { name: '收藏' }));
    expect(smo.works.setFavorite).toHaveBeenCalledWith('image-work-1', true);
    fireEvent.click(await within(item).findByRole('button', { name: '取消收藏' }));
    expect(smo.works.setFavorite).toHaveBeenCalledWith('image-work-1', false);

    fireEvent.click(within(item).getByRole('button', { name: '复用参数' }));
    expect(onReuse).toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'anima-turbo',
      prompt: '玻璃温室里的晨光',
      batchCount: 3,
      seed: 123000,
      seedMode: 'random',
    }));
    expect(smo.jobs.start).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '打开输出目录' }));
    expect(smo.works.reveal).toHaveBeenCalledWith();
    fireEvent.click(screen.getByRole('button', { name: '进入全部作品' }));
    expect(onOpenWorks).toHaveBeenCalledTimes(1);
  });

  test('下载调用主进程并显示成功、取消和错误状态且不启动生成', async () => {
    render(<RecentImagesPanel active onReuse={vi.fn()} onOpenWorks={vi.fn()} />);
    const item = (await screen.findByText('image-work-1')).closest('li') as HTMLElement;

    fireEvent.click(await within(item).findByRole('button', { name: '下载' }));
    expect(smo.works.download).toHaveBeenCalledWith('image-work-1');
    expect(await within(item).findByRole('status')).toHaveTextContent('下载完成');

    smo.works.download.mockResolvedValueOnce(null);
    fireEvent.click(within(item).getByRole('button', { name: '下载' }));
    expect(await within(item).findByRole('status')).toHaveTextContent('已取消下载');

    smo.works.download.mockRejectedValueOnce(new Error('保存副本失败'));
    fireEvent.click(within(item).getByRole('button', { name: '下载' }));
    expect(await within(item).findByRole('alert')).toHaveTextContent('保存副本失败');
    expect(smo.works.download).toHaveBeenCalledTimes(3);
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('最近与已收藏筛选只读取图像作品', async () => {
    const favorite = createImageWork({
      id: 'favorite-work',
      metadata: { ...createImageWork().metadata, favorite: true },
    });
    const plain = createImageWork({ id: 'plain-work', metadata: null });
    const speech = createImageWork({ id: 'speech-work', mode: 'speech' });
    smo.works.list.mockResolvedValue([favorite, plain, speech]);
    render(<RecentImagesPanel active onReuse={vi.fn()} onOpenWorks={vi.fn()} />);

    await screen.findByText('favorite-work');
    expect(screen.getByText('plain-work')).toBeInTheDocument();
    expect(screen.queryByText('speech-work')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '已收藏' }));
    expect(screen.getByText('favorite-work')).toBeInTheDocument();
    expect(screen.queryByText('plain-work')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '已收藏' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('非法作品复用时清晰拒绝且不调用回填或生成', async () => {
    smo.works.list.mockResolvedValue([createImageWork({ metadata: null })]);
    const onReuse = vi.fn();
    render(<RecentImagesPanel active onReuse={onReuse} onOpenWorks={vi.fn()} />);
    const item = (await screen.findByText('image-work-1')).closest('li') as HTMLElement;

    fireEvent.click(within(item).getByRole('button', { name: '复用参数' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/没有可复用|参数/i);
    expect(onReuse).not.toHaveBeenCalled();
    expect(smo.jobs.start).not.toHaveBeenCalled();
  });

  test('隐藏时忽略旧列表响应，新的同步代次会刷新生成结果', async () => {
    const pending = deferred<Work[]>();
    smo.works.list.mockReturnValueOnce(pending.promise);
    const view = render(
      <RecentImagesPanel active syncRevision={0} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    view.rerender(
      <RecentImagesPanel active={false} syncRevision={0} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    await act(async () => {
      pending.resolve([createImageWork()]);
    });
    expect(screen.queryByText('image-work-1')).not.toBeInTheDocument();

    smo.works.list.mockResolvedValueOnce([]).mockResolvedValue([createImageWork()]);
    view.rerender(
      <RecentImagesPanel active syncRevision={0} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    await waitFor(() => expect(smo.works.list).toHaveBeenCalledTimes(2));
    view.rerender(
      <RecentImagesPanel active syncRevision={1} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    expect(await screen.findByText('image-work-1')).toBeInTheDocument();
  });

  test('列表和收藏错误通过 role=alert 呈现', async () => {
    smo.works.list.mockRejectedValueOnce(new Error('历史数据库暂时不可用'));
    render(<RecentImagesPanel active onReuse={vi.fn()} onOpenWorks={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('历史数据库暂时不可用');
  });

  test('收藏使在途列表失效，收藏响应只合并 favorite 并保留 running 状态', async () => {
    const running = createImageWork({
      status: 'running',
      outputPath: null,
      completedAt: null,
      metadata: {
        ...createImageWork().metadata,
        favorite: false,
        progress: { value: 2, max: 10 },
      },
    });
    const staleList = deferred<Work[]>();
    const favoriteResponse = deferred<Work>();
    const refreshedList = deferred<Work[]>();
    smo.works.list
      .mockResolvedValueOnce([running])
      .mockReturnValueOnce(staleList.promise)
      .mockReturnValueOnce(refreshedList.promise)
      .mockResolvedValue([running]);
    smo.works.setFavorite.mockReturnValue(favoriteResponse.promise);
    const view = render(
      <RecentImagesPanel active syncRevision={0} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    const item = (await screen.findByText(running.id)).closest('li') as HTMLElement;
    expect(within(item).getByText('运行中（running）')).toBeInTheDocument();

    view.rerender(
      <RecentImagesPanel active syncRevision={1} onReuse={vi.fn()} onOpenWorks={vi.fn()} />,
    );
    await waitFor(() => expect(smo.works.list).toHaveBeenCalledTimes(2));
    fireEvent.click(within(item).getByRole('button', { name: '收藏' }));

    await act(async () => {
      staleList.resolve([createImageWork({
        status: 'done',
        metadata: { ...running.metadata, favorite: false },
      })]);
    });
    expect(within(item).getByText('运行中（running）')).toBeInTheDocument();

    await act(async () => {
      favoriteResponse.resolve(createImageWork({
        status: 'done',
        metadata: {
          ...running.metadata,
          favorite: true,
          progress: { value: 10, max: 10 },
        },
      }));
    });
    await within(item).findByRole('button', { name: '取消收藏' });
    expect(within(item).getByText('运行中（running）')).toBeInTheDocument();
    await waitFor(() => expect(smo.works.list).toHaveBeenCalledTimes(3));

    await act(async () => {
      refreshedList.resolve([{
        ...running,
        metadata: { ...running.metadata, favorite: true },
      }]);
    });
    expect(within(item).getByText('运行中（running）')).toBeInTheDocument();
    expect(within(item).getByRole('button', { name: '取消收藏' })).toBeInTheDocument();
  });
});

describe('parseImageReuseParameters', () => {
  test('复用参考图、精确尺寸、steps、seed、seedMode 和批次总数并忽略 retryOf', () => {
    const work = createImageWork({
      metadata: {
        modelId: 'qwen-image-2.1',
        batchTotal: 4,
        retryOf: 'metadata-retry',
        request: {
          mode: 'image',
          modelId: 'qwen-image-2.1',
          prompt: '保留原构图',
          width: 1280,
          height: 704,
          steps: 37,
          seed: 987654321,
          batchCount: 1,
          seedMode: 'increment',
          referenceImagePaths: ['G:\\refs\\first.png', 'G:\\refs\\second.png'],
          retryOf: 'request-retry',
        },
      },
    });

    expect(parseImageReuseParameters(work)).toEqual({
      modelId: 'qwen-image-2.1',
      prompt: '保留原构图',
      width: 1280,
      height: 704,
      steps: 37,
      seed: 987654321,
      seedMode: 'increment',
      referenceImagePaths: ['G:\\refs\\first.png', 'G:\\refs\\second.png'],
      batchCount: 4,
    });
  });

  test.each([
    createImageWork({ mode: 'text' }),
    createImageWork({ metadata: null }),
    createImageWork({ metadata: { request: { mode: 'image' } } }),
  ])('拒绝没有完整合法图像快照的作品', (work) => {
    expect(() => parseImageReuseParameters(work)).toThrow(/图像参数|快照|复用/i);
  });
});
