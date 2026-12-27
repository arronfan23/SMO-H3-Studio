import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GenerationResultPreview } from '../../src/renderer/GenerationResultPreview';
import type { JobState, SmoApi } from '../../src/shared/ipc';
import type { Work, WorkStatus } from '../../src/shared/types';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function completedWork(mode: Work['mode'], outputPath: string): Work {
  return {
    id: 'job-1',
    avatarId: null,
    mode,
    outputPath,
    status: 'done',
    createdAt: '2026-11-15T01:00:00.000Z',
    title: null,
    completedAt: '2026-11-15T01:01:00.000Z',
    promptId: 'prompt-1',
    metadata: null,
    error: null,
  };
}

function batchWork(
  id: string,
  index: number,
  status: WorkStatus,
  outputPath: string | null,
  total = 3,
): Work {
  return {
    ...completedWork('image', outputPath ?? ''),
    id,
    status,
    outputPath,
    completedAt: status === 'done' ? `2026-11-15T01:0${index}:00.000Z` : null,
    metadata: { batchId: 'batch-1', batchIndex: index, batchTotal: total },
  };
}

function mockApi(work: Work | null) {
  const api = {
    works: { list: vi.fn(async () => work ? [work] : []) },
    files: {
      mediaUrl: vi.fn(async (path: string) => `smo-media://media/${encodeURIComponent(path)}`),
      openFolder: vi.fn(async () => undefined),
    },
  };
  window.smo = api as unknown as SmoApi;
  return api;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('GenerationResultPreview', () => {
  test('refreshes Works after a terminal batch state before previewing the second image', async () => {
    const first = batchWork('job-1', 1, 'done', 'G:\\output\\first.png', 2);
    const second = batchWork('job-2', 2, 'done', 'G:\\output\\second.png', 2);
    const initialWorks = deferred<Work[]>();
    const refreshedWorks = deferred<Work[]>();
    const terminalState = deferred<JobState>();
    const api = mockApi(null);
    api.works.list
      .mockReturnValueOnce(initialWorks.promise)
      .mockReturnValueOnce(refreshedWorks.promise);
    const getState = vi.fn(() => terminalState.promise);
    window.smo.jobs = { getState } as unknown as SmoApi['jobs'];

    render(<GenerationResultPreview jobId="job-1" onOpenWorks={vi.fn()} />);

    await act(async () => {
      initialWorks.resolve([first]);
      await initialWorks.promise;
    });
    expect(getState).toHaveBeenCalledTimes(1);
    await act(async () => {
      terminalState.resolve({
        activeId: null,
        batch: {
          batchId: 'batch-1', current: 2, total: 2, completed: 2, status: 'done',
        },
      });
      await terminalState.promise;
    });

    expect(api.works.list).toHaveBeenCalledTimes(2);
    await act(async () => {
      refreshedWorks.resolve([first, second]);
      await refreshedWorks.promise;
    });

    const image = await screen.findByLabelText('生成图像结果');
    await waitFor(() => expect(image).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent('G:\\output\\second.png')}`,
    ));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(api.works.list).toHaveBeenCalledTimes(2);
    expect(getState).toHaveBeenCalledTimes(1);
  });

  test('previews the last completed image after a three-work batch finishes', async () => {
    const works = [
      batchWork('job-1', 1, 'done', 'G:\\output\\first.png'),
      batchWork('job-2', 2, 'done', 'G:\\output\\second.png'),
      batchWork('job-3', 3, 'done', 'G:\\output\\last.png'),
    ];
    const api = mockApi(works[0]);
    api.works.list.mockResolvedValue(works);
    window.smo.jobs = {
      getState: vi.fn(async (): Promise<JobState> => ({
        activeId: null,
        batch: {
          batchId: 'batch-1', current: 3, total: 3, completed: 3, status: 'done',
        },
      })),
    } as unknown as SmoApi['jobs'];

    render(<GenerationResultPreview jobId="job-1" onOpenWorks={vi.fn()} />);

    const image = await screen.findByLabelText('生成图像结果');
    await waitFor(() => expect(image).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent('G:\\output\\last.png')}`,
    ));
    expect(api.files.mediaUrl).toHaveBeenCalledWith('G:\\output\\last.png');
  });

  test('keeps polling after the first image is done and previews the current image', async () => {
    const first = batchWork('job-1', 1, 'done', 'G:\\output\\first.png', 2);
    const runningSecond = batchWork('job-2', 2, 'running', null, 2);
    const doneSecond = batchWork('job-2', 2, 'done', 'G:\\output\\second.png', 2);
    const api = mockApi(first);
    api.works.list
      .mockResolvedValueOnce([first, runningSecond])
      .mockResolvedValue([first, doneSecond]);
    window.smo.jobs = {
      getState: vi.fn()
        .mockResolvedValueOnce({
          activeId: 'job-2',
          batch: {
            batchId: 'batch-1', current: 2, total: 2, completed: 1, status: 'running',
          },
        })
        .mockResolvedValue({
          activeId: null,
          batch: {
            batchId: 'batch-1', current: 2, total: 2, completed: 2, status: 'done',
          },
        }),
    } as unknown as SmoApi['jobs'];

    render(<GenerationResultPreview jobId="job-1" onOpenWorks={vi.fn()} />);

    const image = await screen.findByLabelText('生成图像结果', {}, { timeout: 2_000 });
    await waitFor(() => expect(image).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent('G:\\output\\second.png')}`,
    ));
    expect(api.works.list).toHaveBeenCalledTimes(3);
    expect(api.files.mediaUrl).toHaveBeenCalledWith('G:\\output\\second.png');
  });

  test.each([
    ['speech', 'G:\\output\\voice.wav', '生成语音结果', 'audio', 'generation-result-audio'],
    ['image', 'G:\\output\\image.png', '生成图像结果', 'img', 'generation-result-image'],
    ['text', 'G:\\output\\video.mp4', '生成视频结果', 'video', 'generation-result-video'],
    ['audio', 'G:\\output\\digital-human.mp4', '生成视频结果', 'video', 'generation-result-video'],
  ] as const)('renders the completed %s result with native controls', (mode, outputPath, label, selector, className) => {
    mockApi(completedWork(mode, outputPath));

    render(<GenerationResultPreview jobId="job-1" onOpenWorks={vi.fn()} />);

    return waitFor(() => {
      const media = screen.getByLabelText(label);
      expect(media.tagName.toLowerCase()).toBe(selector);
      expect(media).toHaveClass(className);
      expect(media).not.toHaveAttribute('style');
      if (mode === 'image') {
        expect(media).not.toHaveAttribute('controls');
      } else {
        expect(media).toHaveAttribute('controls');
      }
    });
  });

  test('opens the output directory and works repository with explicit actions', async () => {
    const api = mockApi(completedWork('speech', 'G:\\output\\voice.wav'));
    const onOpenWorks = vi.fn();
    render(<GenerationResultPreview jobId="job-1" onOpenWorks={onOpenWorks} />);

    fireEvent.click(await screen.findByRole('button', { name: '打开目录' }));
    fireEvent.click(screen.getByRole('button', { name: '进入我的作品' }));

    expect(api.files.openFolder).toHaveBeenCalledWith('G:\\output');
    expect(onOpenWorks).toHaveBeenCalledTimes(1);
  });

  test('renders the empty result preview without querying without a job id', () => {
    const api = mockApi(null);
    render(<GenerationResultPreview jobId={null} onOpenWorks={vi.fn()} />);

    const result = screen.getByRole('region', { name: '生成结果预览' });
    expect(result).toHaveClass('generation-result');
    expect(within(result).getByRole('heading', { name: '生成结果' })).toBeVisible();
    expect(within(result).getByText('完成生成后在这里预览')).toHaveClass('generation-result-empty');
    expect(api.works.list).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: 'unfinished',
      work: { ...completedWork('image', ''), status: 'running' as const, outputPath: null },
    },
    {
      name: 'completed without an output path',
      work: { ...completedWork('image', ''), outputPath: null },
    },
  ])('renders the empty result preview for $name work', async ({ work }) => {
    const api = mockApi(null);
    let resolveWorks!: (works: Work[]) => void;
    const worksResponse = new Promise<Work[]>((resolve) => {
      resolveWorks = resolve;
    });
    api.works.list.mockReturnValue(worksResponse);

    render(<GenerationResultPreview jobId="job-1" onOpenWorks={vi.fn()} />);

    await waitFor(() => expect(api.works.list).toHaveBeenCalledTimes(1));
    expect(screen.getByText('完成生成后在这里预览')).toHaveClass('generation-result-empty');

    await act(async () => {
      resolveWorks([work]);
      await worksResponse;
    });

    const empty = screen.getByText('完成生成后在这里预览');
    expect(empty).toHaveClass('generation-result-empty');
    expect(screen.getByRole('region', { name: '生成结果预览' })).toContainElement(empty);
  });
});
