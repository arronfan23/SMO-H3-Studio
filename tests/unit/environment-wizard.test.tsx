import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { App } from '../../src/renderer/App';
import { EnvironmentWizard } from '../../src/renderer/EnvironmentWizard';
import {
  useEnvironment,
  type EnvironmentController,
} from '../../src/renderer/useEnvironment';
import type {
  EnvironmentConfig,
  EnvironmentProfile,
  EnvironmentState,
} from '../../src/shared/environment';
import type { SmoApi } from '../../src/shared/ipc';
import type { HardwareInfo } from '../../src/shared/types';

const GIB = 1024 ** 3;
const INSTALL_ROOT = 'D:\\SMO-H3-Test';

const hardware: HardwareInfo = {
  gpu: 'NVIDIA GeForce RTX 5080',
  vramGiB: 16,
  ramGiB: 64,
  windowsVersion: 'Microsoft Windows 11 Pro',
  driverVersion: '576.88',
  cudaComputeCapability: '12.0',
  freeDiskGiB: 512,
};

const readyConfig: EnvironmentConfig = {
  schemaVersion: 1,
  runtimeId: 'sm120',
  runtimeRoot: `${INSTALL_ROOT}\\runtime\\sm120`,
  modelDirectory: `${INSTALL_ROOT}\\models\\diffusion_models`,
  outputDirectory: `${INSTALL_ROOT}\\output`,
  profile: 'balanced-16gb',
  hardwareFingerprint: {
    gpu: hardware.gpu,
    vramGiB: hardware.vramGiB,
    ramGiB: hardware.ramGiB,
    cudaComputeCapability: hardware.cudaComputeCapability,
  },
  manifestVersion: '1',
  status: 'ready',
  createdAt: '2026-10-30T08:00:00.000Z',
  updatedAt: '2026-10-30T08:00:00.000Z',
};

function environmentState(overrides: Partial<EnvironmentState> = {}): EnvironmentState {
  return {
    config: null,
    hardware,
    selection: {
      runtime: {
        id: 'sm120',
        displayName: 'SM120（NVIDIA RTX 50 系）',
        archiveParts: [
          {
            url: 'https://example.invalid/runtime.zip',
            path: 'runtime.zip',
            size: GIB,
            sha256: 'a'.repeat(64),
          },
        ],
        archiveSize: GIB,
        archiveSha256: 'b'.repeat(64),
        estimatedExtractedBytes: 2 * GIB,
        pythonPath: 'runtime/python.exe',
        launchScript: 'runtime/launch.py',
        ffmpegPath: 'runtime/ffmpeg.exe',
        ffprobePath: 'runtime/ffprobe.exe',
      },
      profile: 'balanced-16gb',
      modelFiles: [],
      requiredBytes: 64 * GIB,
    },
    installRoot: INSTALL_ROOT,
    stage: 'select',
    progress: { downloadedBytes: 0, totalBytes: 0 },
    error: null,
    active: false,
    healthy: false,
    ...overrides,
  };
}

function readyState(healthy = true): EnvironmentState {
  return environmentState({
    config: readyConfig,
    hardware: null,
    selection: null,
    stage: 'ready',
    healthy,
  });
}

function createSmoMock() {
  return {
    avatars: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    jobs: { start: vi.fn(), retry: vi.fn(), cancel: vi.fn() },
    files: {
      selectImage: vi.fn(),
      selectAudio: vi.fn(),
      mediaUrl: vi.fn(),
      openFolder: vi.fn(),
    },
    llm: {
      saveProfile: vi.fn(),
      getProfile: vi.fn(),
      listModels: vi.fn(),
      testModel: vi.fn(),
      polish: vi.fn(),
    },
    comfy: { health: vi.fn(), open: vi.fn(), start: vi.fn() },
    environment: {
      getState: vi.fn(),
      detect: vi.fn(),
      start: vi.fn(),
      retry: vi.fn(),
      cancel: vi.fn(),
      validate: vi.fn(),
      selectExistingRoot: vi.fn(),
      importExisting: vi.fn(),
    },
    hardware: { detect: vi.fn(), recommend: vi.fn(), reset: vi.fn(), apply: vi.fn() },
    works: { list: vi.fn(), delete: vi.fn() },
    window: {
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close: vi.fn(),
      isMaximized: vi.fn(),
      beginResize: vi.fn(),
      resize: vi.fn(),
      endResize: vi.fn(),
    },
  };
}

const smo = createSmoMock();

async function renderDetectedWizard(
  initial: EnvironmentState = environmentState({ hardware: null, selection: null }),
  detected: EnvironmentState = environmentState(),
): Promise<void> {
  smo.environment.getState.mockResolvedValue(initial);
  smo.environment.detect.mockResolvedValue(detected);
  render(<App />);
  await screen.findByRole('heading', { name: '首次环境配置' });
  await screen.findByText(detected.hardware?.gpu ?? hardware.gpu);
}

async function expectStudio(): Promise<void> {
  expect(
    await screen.findByRole('tab', { name: '文生视频', selected: true }),
  ).toBeInTheDocument();
  expect(document.getElementById('text-mode-panel')).toBeVisible();
  expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.avatars.list.mockResolvedValue([]);
  smo.works.list.mockResolvedValue([]);
  smo.llm.getProfile.mockResolvedValue(null);
  smo.files.mediaUrl.mockImplementation(async (path: string) =>
    `smo-media://media/${encodeURIComponent(path)}`,
  );
  smo.comfy.health.mockResolvedValue({ system: {}, devices: [] });
  smo.environment.validate.mockResolvedValue(readyState(true));
  smo.environment.selectExistingRoot.mockResolvedValue(null);
  smo.environment.importExisting.mockResolvedValue(readyState(true));
  smo.window.isMaximized.mockResolvedValue(false);
  smo.window.toggleMaximize.mockResolvedValue(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('first-launch environment wizard', () => {
  test('loads state and automatically detects hardware when no config exists', async () => {
    await renderDetectedWizard();

    expect(smo.environment.getState).toHaveBeenCalledTimes(1);
    expect(smo.environment.detect).toHaveBeenCalledWith(INSTALL_ROOT);
    expect(screen.getByRole('heading', { name: 'SMO.H3 Studio' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'SMO.H3 Studio 标志' })).toHaveAttribute(
      'src',
      './brand/icon.png',
    );
  });

  test.each(['failed', 'installing'] as const)(
    'automatically detects the saved install root for a %s config',
    async (status) => {
      const config = { ...readyConfig, status };
      await renderDetectedWizard(
        environmentState({ config, hardware: null, selection: null }),
        environmentState({ config }),
      );

      expect(smo.environment.detect).toHaveBeenCalledWith(INSTALL_ROOT);
    },
  );

  test('shows hardware, compatibility limits, runtime size, and all eight Chinese stages', async () => {
    await renderDetectedWizard();

    const summary = screen.getByRole('region', { name: '硬件摘要' });
    expect(summary).toHaveTextContent(hardware.gpu);
    expect(summary).toHaveTextContent('16 GiB');
    expect(summary).toHaveTextContent('64 GiB');
    expect(summary).toHaveTextContent('12.0');
    expect(summary).toHaveTextContent('512 GiB');
    expect(screen.getByText(/最低兼容候选：RTX 30 系、8 GB 显存、32 GB 内存/)).toBeInTheDocument();
    expect(screen.getByText(/RTX 30\/40 系使用 SM89/)).toBeInTheDocument();
    expect(screen.getByText(/RTX 50 系使用 SM120/)).toBeInTheDocument();
    expect(screen.getByText(/RTX 30 系与 8 GB 显存仅为兼容候选/)).toBeInTheDocument();
    expect(screen.getByText('SM120（NVIDIA RTX 50 系）')).toBeInTheDocument();
    expect(screen.getByText('预计需要 64.0 GiB')).toBeInTheDocument();

    const stages = screen.getByRole('list', { name: '安装阶段' });
    const items = within(stages).getAllByRole('listitem');
    expect(items).toHaveLength(8);
    expect(items.map((item) => item.textContent)).toEqual([
      '检测硬件',
      '选择配置',
      '下载运行时',
      '解压运行时',
      '下载模型',
      '校验文件',
      '启动 ComfyUI',
      '环境就绪',
    ]);
  });

  test('uses the recommended profile and disables choices that exceed VRAM', async () => {
    await renderDetectedWizard();

    const profile = screen.getByLabelText('性能档位');
    expect(profile).toHaveValue('balanced-16gb');
    expect(within(profile).getByRole('option', { name: /保守/ })).toBeEnabled();
    expect(within(profile).getByRole('option', { name: /均衡/ })).toBeEnabled();
    expect(within(profile).getByRole('option', { name: /高显存候选/ })).toBeDisabled();
    expect(within(profile).getByRole('option', { name: /高显存候选/ })).toHaveTextContent('未实测');
  });

  test('treats 8 GiB as only a conservative compatibility candidate', async () => {
    await renderDetectedWizard(undefined, environmentState({
      hardware: { ...hardware, gpu: 'NVIDIA GeForce RTX 3060', vramGiB: 8, ramGiB: 32 },
      selection: null,
    }));

    const profile = screen.getByLabelText('性能档位');
    expect(profile).toHaveValue('conservative');
    expect(within(profile).getByRole('option', { name: /均衡/ })).toBeDisabled();
    expect(within(profile).getByRole('option', { name: /高显存候选/ })).toBeDisabled();
  });

  test('edits the install directory, selects a profile, and starts only once', async () => {
    await renderDetectedWizard();
    let resolveStart: ((state: EnvironmentState) => void) | undefined;
    smo.environment.start.mockImplementation(
      () => new Promise<EnvironmentState>((resolve) => { resolveStart = resolve; }),
    );

    fireEvent.change(screen.getByLabelText('安装目录'), {
      target: { value: 'E:\\Custom H3' },
    });
    fireEvent.change(screen.getByLabelText('性能档位'), {
      target: { value: 'conservative' },
    });
    const start = screen.getByRole('button', { name: '开始安装' });
    fireEvent.click(start);
    fireEvent.click(start);

    expect(smo.environment.start).toHaveBeenCalledTimes(1);
    expect(smo.environment.start).toHaveBeenCalledWith({
      profileId: 'conservative',
      installRoot: 'E:\\Custom H3',
    });
    expect(screen.getByLabelText('安装目录')).toBeDisabled();
    expect(start).toBeDisabled();
    const cancel = screen.getByRole('button', { name: '取消安装' });
    expect(cancel).toBeEnabled();
    smo.environment.cancel.mockResolvedValue(environmentState({ active: false }));
    fireEvent.click(cancel);
    expect(smo.environment.cancel).toHaveBeenCalledTimes(1);

    await act(async () => { resolveStart?.(readyState()); });
    await expectStudio();
  });

  test('retries a failed installation and displays a rejection', async () => {
    const failedConfig = { ...readyConfig, status: 'failed' as const };
    await renderDetectedWizard(
      environmentState({ config: failedConfig, hardware: null, selection: null }),
      environmentState({ config: failedConfig }),
    );
    smo.environment.retry.mockRejectedValue(new Error('模型校验失败'));

    fireEvent.click(screen.getByRole('button', { name: '重试安装' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('模型校验失败');
    expect(smo.environment.retry).toHaveBeenCalledWith({
      profileId: 'balanced-16gb',
      installRoot: INSTALL_ROOT,
    });
    expect(smo.environment.start).not.toHaveBeenCalled();
  });

  test('imports an existing environment with the current profile and enters the studio', async () => {
    await renderDetectedWizard();
    smo.environment.selectExistingRoot.mockResolvedValue('D:\\H3\\Runtime');
    fireEvent.change(screen.getByLabelText('安装目录'), { target: { value: '' } });

    const importButton = screen.getByRole('button', { name: '使用已有环境' });
    fireEvent.click(importButton);
    fireEvent.click(importButton);

    await expectStudio();
    expect(smo.environment.selectExistingRoot).toHaveBeenCalledTimes(1);
    expect(smo.environment.importExisting).toHaveBeenCalledTimes(1);
    expect(smo.environment.importExisting).toHaveBeenCalledWith({
      runtimeRoot: 'D:\\H3\\Runtime',
      profileId: 'balanced-16gb',
    });
    expect(smo.environment.start).not.toHaveBeenCalled();
    expect(smo.environment.retry).not.toHaveBeenCalled();
  });

  test('silently ignores cancelling the existing environment directory picker', async () => {
    await renderDetectedWizard();
    fireEvent.change(screen.getByLabelText('安装目录'), {
      target: { value: 'E:\\Keep Existing Input' },
    });
    fireEvent.change(screen.getByLabelText('性能档位'), {
      target: { value: 'conservative' },
    });

    fireEvent.click(screen.getByRole('button', { name: '使用已有环境' }));

    await waitFor(() => expect(smo.environment.selectExistingRoot).toHaveBeenCalledTimes(1));
    await waitFor(() => (
      expect(screen.getByRole('button', { name: '使用已有环境' })).toBeEnabled()
    ));
    expect(smo.environment.importExisting).not.toHaveBeenCalled();
    expect(smo.environment.start).not.toHaveBeenCalled();
    expect(smo.environment.retry).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '首次环境配置' })).toBeInTheDocument();
    expect(screen.getByText(hardware.gpu)).toBeInTheDocument();
    expect(screen.getByLabelText('安装目录')).toHaveValue('E:\\Keep Existing Input');
    expect(screen.getByLabelText('性能档位')).toHaveValue('conservative');
  });

  test('keeps user input when the existing environment picker is cancelled after a pending poll', async () => {
    await renderDetectedWizard();
    let resolvePicker: ((runtimeRoot: string | null) => void) | undefined;
    smo.environment.selectExistingRoot.mockImplementation(
      () => new Promise<string | null>((resolve) => { resolvePicker = resolve; }),
    );
    smo.environment.getState.mockResolvedValue(environmentState());
    fireEvent.change(screen.getByLabelText('安装目录'), {
      target: { value: 'E:\\Keep During Picker' },
    });
    fireEvent.change(screen.getByLabelText('性能档位'), {
      target: { value: 'conservative' },
    });

    fireEvent.click(screen.getByRole('button', { name: '使用已有环境' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    await act(async () => {
      resolvePicker?.(null);
      await Promise.resolve();
    });

    expect(smo.environment.importExisting).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('安装目录')).toHaveValue('E:\\Keep During Picker');
    expect(screen.getByLabelText('性能档位')).toHaveValue('conservative');
  });

  test('uses the profile captured when the existing environment picker opens', async () => {
    await renderDetectedWizard();
    let resolvePicker: ((runtimeRoot: string | null) => void) | undefined;
    smo.environment.selectExistingRoot.mockImplementation(
      () => new Promise<string | null>((resolve) => { resolvePicker = resolve; }),
    );
    smo.environment.getState.mockResolvedValue(environmentState());
    fireEvent.change(screen.getByLabelText('性能档位'), {
      target: { value: 'conservative' },
    });

    fireEvent.click(screen.getByRole('button', { name: '使用已有环境' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    await act(async () => {
      resolvePicker?.('D:\\H3\\Runtime');
      await Promise.resolve();
    });

    await expectStudio();
    expect(smo.environment.importExisting).toHaveBeenCalledWith({
      runtimeRoot: 'D:\\H3\\Runtime',
      profileId: 'conservative',
    });
  });

  test('continues pending polling for non-import operations', async () => {
    await renderDetectedWizard();
    let resolveDetect: ((next: EnvironmentState) => void) | undefined;
    smo.environment.detect.mockImplementation(
      () => new Promise<EnvironmentState>((resolve) => { resolveDetect = resolve; }),
    );
    smo.environment.getState.mockClear();
    smo.environment.getState.mockResolvedValue(environmentState());

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });

    expect(smo.environment.getState).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveDetect?.(environmentState());
      await Promise.resolve();
    });
  });

  test('displays an existing environment import rejection', async () => {
    await renderDetectedWizard();
    smo.environment.selectExistingRoot.mockResolvedValue('D:\\H3\\Runtime');
    smo.environment.importExisting.mockRejectedValue(new Error('已有环境校验失败'));

    fireEvent.click(screen.getByRole('button', { name: '使用已有环境' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('已有环境校验失败');
    expect(smo.environment.start).not.toHaveBeenCalled();
    expect(smo.environment.retry).not.toHaveBeenCalled();
  });

  test('disables existing environment import while busy', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: true,
      stage: 'verify',
    }));
    render(<App />);

    const importButton = await screen.findByRole('button', { name: '使用已有环境' });
    expect(importButton).toBeDisabled();
  });

  test('requires detected compatible hardware even when installation can be retried', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      config: { ...readyConfig, status: 'failed' },
      hardware: null,
      selection: null,
    }));
    smo.environment.detect.mockResolvedValue(environmentState({
      config: { ...readyConfig, status: 'failed' },
      hardware: null,
      selection: null,
    }));
    render(<App />);

    const importButton = await screen.findByRole('button', { name: '使用已有环境' });
    expect(importButton).toBeDisabled();
    expect(screen.getByRole('button', { name: '重试安装' })).toBeEnabled();
  });

  test('cancels an active installation and synchronizes the returned state', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: true,
      stage: 'download-runtime',
    }));
    smo.environment.cancel.mockResolvedValue(environmentState({ active: false }));
    render(<App />);
    const cancel = await screen.findByRole('button', { name: '取消安装' });

    expect(screen.getByLabelText('安装目录')).toBeDisabled();
    expect(screen.getByRole('button', { name: '开始安装' })).toBeDisabled();
    fireEvent.click(cancel);

    await waitFor(() => expect(smo.environment.cancel).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText('安装目录')).toBeEnabled());
  });

  test.each([
    { name: 'Error', message: 'Environment setup cancelled' },
    { name: 'AbortError', message: 'The operation aborted' },
  ])('treats $name cancellation as a neutral state', async ({ name, message }) => {
    await renderDetectedWizard();
    let rejectStart: ((error: Error) => void) | undefined;
    smo.environment.start.mockImplementation(
      () => new Promise<EnvironmentState>((_, reject) => { rejectStart = reject; }),
    );
    smo.environment.cancel.mockResolvedValue(environmentState({
      active: false,
      error: 'Environment setup cancellation requested',
    }));

    fireEvent.click(screen.getByRole('button', { name: '开始安装' }));
    fireEvent.click(screen.getByRole('button', { name: '取消安装' }));
    const cancellation = new Error(message);
    cancellation.name = name;
    await act(async () => { rejectStart?.(cancellation); });

    await waitFor(() => expect(screen.getByLabelText('安装目录')).toBeEnabled());
    expect(smo.environment.cancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('runs detection on demand and shows detection errors', async () => {
    await renderDetectedWizard();
    smo.environment.detect.mockRejectedValueOnce(new Error('无法读取 GPU'));
    fireEvent.change(screen.getByLabelText('安装目录'), {
      target: { value: 'E:\\Detect Here' },
    });

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取 GPU');
    expect(smo.environment.detect).toHaveBeenLastCalledWith('E:\\Detect Here');
  });

  test('shows real byte progress, percentage, and only the current file basename', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: true,
      stage: 'download-models',
      progress: {
        downloadedBytes: 5 * GIB,
        totalBytes: 10 * GIB,
        currentFile: 'diffusion_models\\h3-int8.safetensors',
      },
    }));
    render(<App />);

    const progress = await screen.findByRole('progressbar', { name: '安装进度' });
    expect(progress).toHaveAttribute('max', String(10 * GIB));
    expect(progress).toHaveAttribute('value', String(5 * GIB));
    expect(screen.getByText('5.0 / 10.0 GiB')).toBeInTheDocument();
    expect(screen.getByText('5.0 / 10.0 GiB').parentElement).not.toHaveAttribute('aria-live');
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByText('当前文件：h3-int8.safetensors')).toBeInTheDocument();
    expect(screen.queryByText(/diffusion_models\\h3/)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('下载模型');
  });

  test('uses an indeterminate progress bar while total bytes are zero', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: true,
      stage: 'detect',
      progress: { downloadedBytes: 0, totalBytes: 0 },
    }));
    render(<App />);

    const progress = await screen.findByRole('progressbar', { name: '安装进度' });
    expect(progress).not.toHaveAttribute('value');
    expect(progress).toHaveClass('environment-progress-indeterminate');
    expect(screen.getByText('正在检测硬件，暂未开始下载')).toBeInTheDocument();
  });

  test('uses generic preparation copy for active work without a progress total', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: true,
      stage: 'verify',
      progress: { downloadedBytes: 0, totalBytes: 0 },
    }));
    render(<App />);

    expect(await screen.findByText('正在准备环境配置…')).toBeInTheDocument();
    expect(screen.queryByText('正在获取下载信息…')).not.toBeInTheDocument();
  });

  test('shows an idle selection prompt instead of a download wait before start', async () => {
    smo.environment.getState.mockResolvedValue(environmentState({
      active: false,
      stage: 'select',
      progress: { downloadedBytes: 0, totalBytes: 0 },
    }));
    render(<App />);

    const progress = await screen.findByRole('progressbar', { name: '安装进度' });
    expect(screen.getByText('检测完成，点击“开始安装”后开始下载')).toBeInTheDocument();
    expect(screen.queryByText('等待可计算的下载进度')).not.toBeInTheDocument();
    expect(progress).toHaveAttribute('value', '0');
    expect(progress).not.toHaveClass('environment-progress-indeterminate');
  });

  test('polls active state every 750 ms and stops when installation becomes inactive', async () => {
    vi.useFakeTimers();
    const active = environmentState({ active: true, stage: 'verify' });
    smo.environment.getState
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(environmentState({ active: false, stage: 'verify' }));
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    expect(smo.environment.getState).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(smo.environment.getState).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(smo.environment.getState).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(2250); });
    expect(smo.environment.getState).toHaveBeenCalledTimes(3);
  });

  test('clears a transient poll error on recovery and keeps the real state error', async () => {
    vi.useFakeTimers();
    const active = environmentState({ active: true, stage: 'download-models' });
    smo.environment.getState
      .mockResolvedValueOnce(active)
      .mockRejectedValueOnce(new Error('瞬时轮询失败'))
      .mockResolvedValueOnce(environmentState({ active: false, error: '真实下载失败' }));
    render(<App />);
    await act(async () => { await Promise.resolve(); });

    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(screen.getByRole('alert')).toHaveTextContent('瞬时轮询失败');
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });

    expect(screen.getByRole('alert')).toHaveTextContent('真实下载失败');
    expect(screen.queryByText('瞬时轮询失败')).not.toBeInTheDocument();
  });

  test('cleans up polling and ignores an initial response that arrives after unmount', async () => {
    vi.useFakeTimers();
    let resolveState: ((state: EnvironmentState) => void) | undefined;
    smo.environment.getState.mockImplementation(
      () => new Promise<EnvironmentState>((resolve) => { resolveState = resolve; }),
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = render(<App />);
    view.unmount();

    await act(async () => {
      resolveState?.(environmentState({ active: true }));
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(smo.environment.getState).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test('retries an initial getState failure instead of staying on loading', async () => {
    smo.environment.getState
      .mockRejectedValueOnce(new Error('环境状态读取失败'))
      .mockResolvedValueOnce(readyState(true));
    render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent('环境状态读取失败');
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));

    await expectStudio();
    expect(smo.environment.getState).toHaveBeenCalledTimes(2);
  });
});

describe('ready environment entry', () => {
  test('enters the original app directly when config is ready and healthy', async () => {
    smo.environment.getState.mockResolvedValue(readyState(true));
    render(<App />);

    await expectStudio();
    expect(smo.environment.validate).not.toHaveBeenCalled();
    expect(smo.environment.detect).not.toHaveBeenCalled();
    expect(smo.environment.retry).not.toHaveBeenCalled();
  });

  test('validates the ready environment on restart and enters without reinstalling', async () => {
    smo.environment.getState.mockResolvedValue(readyState(false));
    render(<App />);

    await expectStudio();
    expect(smo.environment.validate).toHaveBeenCalledTimes(1);
    expect(smo.comfy.health).not.toHaveBeenCalled();
    expect(smo.environment.retry).not.toHaveBeenCalled();
    expect(smo.environment.start).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    smo.hardware.detect.mockResolvedValue(hardware);
    smo.hardware.recommend.mockResolvedValue({
      preset: 'balanced-16gb',
      modelPolicy: 'int8',
      megapixels: 0.7,
      lowvram: true,
      tiling: 'auto',
      requiresConfirmation: true,
    });
    fireEvent.click(await screen.findByRole('button', { name: '检测硬件' }));
    expect(await screen.findByText('均衡模式')).toBeInTheDocument();
    expect(await screen.findByLabelText('模型目录')).toHaveValue(readyConfig.modelDirectory);
  });

  test('uses full environment retry with the saved profile when validation fails', async () => {
    smo.environment.getState.mockResolvedValue(readyState(false));
    smo.environment.validate.mockRejectedValue(new Error('ComfyUI offline'));
    smo.environment.retry.mockResolvedValue(readyState(true));
    render(<App />);

    await expectStudio();
    expect(smo.environment.retry).toHaveBeenCalledWith({
      profileId: readyConfig.profile,
      installRoot: INSTALL_ROOT,
    });
    expect(smo.environment.start).not.toHaveBeenCalled();
  });

  test('keeps the wizard visible with an error when validation recovery fails', async () => {
    smo.environment.getState.mockResolvedValue(readyState(false));
    smo.environment.validate.mockRejectedValue(new Error('ComfyUI offline'));
    smo.environment.retry.mockRejectedValue(new Error('运行时校验失败'));
    render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent('运行时校验失败');
    expect(screen.getByRole('heading', { name: '首次环境配置' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '主导航' })).not.toBeInTheDocument();
  });

  test('surfaces a skipped validation retry and keeps manual retry available', async () => {
    const controllerRef: { current: EnvironmentController | null } = { current: null };

    function Harness() {
      const environment = useEnvironment();
      controllerRef.current = environment;
      return <EnvironmentWizard environment={environment} />;
    }

    let rejectValidation: (error: Error) => void = () => undefined;
    let resolveStart: ((state: EnvironmentState) => void) | undefined;
    smo.environment.getState.mockResolvedValue(readyState(false));
    smo.environment.validate.mockImplementation(
      () => new Promise((_, reject) => { rejectValidation = reject; }),
    );
    smo.environment.start.mockImplementation(
      () => new Promise<EnvironmentState>((resolve) => { resolveStart = resolve; }),
    );
    render(<Harness />);
    await waitFor(() => expect(smo.environment.validate).toHaveBeenCalledTimes(1));

    await act(async () => { void controllerRef.current!.start(); });
    await act(async () => {
      rejectValidation(new Error('ComfyUI offline'));
      await Promise.resolve();
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('重试安装');
    expect(smo.environment.retry).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('重试安装');
    await act(async () => { resolveStart?.(readyState(false)); });
    const retry = await screen.findByRole('button', { name: '重试安装' });
    await waitFor(() => expect(retry).toBeEnabled());
    smo.environment.retry.mockResolvedValue(readyState(true));
    fireEvent.click(retry);
    await waitFor(() => expect(smo.environment.retry).toHaveBeenCalledTimes(1));
  });

  test('keeps the original studio draft across navigation after a healthy restart', async () => {
    smo.environment.getState.mockResolvedValue(readyState(true));
    smo.avatars.list.mockResolvedValue([
      {
        id: 'avatar-1',
        name: '草稿模特',
        photoPath: `${INSTALL_ROOT}\\avatar.png`,
        createdAt: '2026-10-30T08:00:00.000Z',
      },
    ]);
    render(<App />);
    await screen.findByRole('tab', { name: '文生视频', selected: true });
    const textModePanel = document.getElementById('text-mode-panel')!;
    const input = within(textModePanel).getByLabelText('原始文字');
    fireEvent.change(input, { target: { value: '环境检查后仍保留草稿' } });

    for (const name of ['数字模特', '我的作品', '设置']) {
      fireEvent.click(screen.getByRole('button', { name }));
      fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole(
        'button',
        { name: '视频', exact: true },
      ));
      expect(document.getElementById('video-main-panel')).toBeVisible();
      expect(within(textModePanel).getByLabelText('原始文字')).toHaveValue('环境检查后仍保留草稿');
    }
  });
});
