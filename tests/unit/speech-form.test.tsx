import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { StudioPage } from '../../src/renderer/StudioPage';
import { DEFAULT_MODEL_DIRECTORY } from '../../src/shared/generation-options';
import type { SmoApi } from '../../src/shared/ipc';
import type { MediaComponentId, MediaComponentState } from '../../src/shared/media-components';
import type { Avatar, SpeechCapabilities, SpeechMode } from '../../src/shared/types';

const avatar: Avatar = {
  id: 'avatar-1',
  name: '语音测试模特',
  photoPath: 'G:\\SMO-H3-Data\\avatars\\avatar-1.png',
  createdAt: '2026-11-09T08:00:00.000Z',
};

function componentState(
  overrides: Partial<MediaComponentState> = {},
  id: MediaComponentId = 'speech',
): MediaComponentState {
  return {
    id,
    status: 'ready',
    downloadedBytes: 1024,
    totalBytes: 1024,
    currentFile: null,
    error: null,
    active: false,
    ...overrides,
  };
}

function capabilitiesFor(mode: SpeechMode) {
  return {
    speakers: mode === 'custom' ? ['Vivian', 'Ryan'] : [],
    languages: ['Chinese', 'English', 'Japanese', 'Spanish', 'Arabic'],
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const smo = {
  speech: { getCapabilities: vi.fn() },
  components: { getState: vi.fn(), restore: vi.fn(), install: vi.fn(), cancel: vi.fn() },
  jobs: { start: vi.fn(), getState: vi.fn(), cancel: vi.fn() },
  files: {
    selectAudio: vi.fn(),
    authorizeDroppedAudio: vi.fn(),
    mediaUrl: vi.fn(),
  },
  recordings: { save: vi.fn(), discard: vi.fn() },
  works: { list: vi.fn() },
};

async function renderSpeech(selectedAvatar: Avatar | null = null) {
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
  fireEvent.click(screen.getByRole('tab', { name: '语音' }));
  expect(screen.getByRole('region', { name: '语音制作' })).toBeVisible();
  await waitFor(() => expect(smo.components.getState).toHaveBeenCalledWith('speech'));
  return { onCreateAvatar, view };
}

async function waitForSpeechReady() {
  await waitFor(() => expect(speechField('语言')).toBeEnabled());
}

function speechFields() {
  const fields = document.querySelectorAll('.speech-mode-fields');
  expect(fields).toHaveLength(1);
  return within(fields[0] as HTMLElement);
}

function speechField(label: string) {
  return speechFields().getByLabelText(label);
}

async function selectReferenceAudio(path = 'G:\\recordings\\reference.wav') {
  smo.files.selectAudio.mockResolvedValue(path);
  fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
  expect(await speechFields().findByText('reference.wav')).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.speech.getCapabilities.mockImplementation(async (mode: SpeechMode) =>
    capabilitiesFor(mode),
  );
  smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
    componentState({}, id),
  );
  smo.components.restore.mockImplementation(async (id: MediaComponentId) =>
    componentState({}, id),
  );
  smo.components.install.mockImplementation(async (id: MediaComponentId) =>
    componentState({}, id),
  );
  smo.components.cancel.mockResolvedValue(undefined);
  smo.jobs.start.mockResolvedValue({ id: 'speech-job-1' });
  smo.jobs.getState.mockResolvedValue({ activeId: null });
  smo.jobs.cancel.mockResolvedValue(undefined);
  smo.files.selectAudio.mockResolvedValue(null);
  smo.files.authorizeDroppedAudio.mockImplementation(
    async (file: { name: string }) => `G:\\dropped\\${file.name}`,
  );
  smo.files.mediaUrl.mockImplementation(
    async (path: string) => `smo-media://media/${encodeURIComponent(path)}`,
  );
  smo.recordings.save.mockResolvedValue('G:\\data\\recordings\\recorded.wav');
  smo.recordings.discard.mockResolvedValue(undefined);
  smo.works.list.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('语音工作区', () => {
  test('语音编辑与任务结果接入共享工作区', async () => {
    await renderSpeech();
    await waitForSpeechReady();
    await selectReferenceAudio();
    await screen.findByLabelText('参考音频');
    const panel = document.getElementById('speech-main-panel') as HTMLElement;
    const editor = panel.querySelector('.studio-editor-pane');
    expect(editor).not.toBeNull();
    const output = within(panel).getByRole('complementary', { name: '任务与结果' });
    expect(within(editor as HTMLElement).getByRole('button', { name: '生成语音' })).toBeInTheDocument();
    expect(editor?.nextElementSibling).toBe(output);
    expect(output.closest('form')).toBeNull();
    expect(within(output).getByRole('region', { name: '生成结果预览' })).toHaveTextContent(
      '完成生成后在这里预览',
    );
    expect(speechField('语言').closest('.studio-parameter-grid')).not.toBeNull();
    expect(speechField('语速').closest('.studio-parameter-grid')).not.toBeNull();
    expect(speechField('输出格式').closest('.studio-parameter-grid')).not.toBeNull();

    fireEvent.change(speechField('口播文字'), {
      target: { value: '共享工作区语音任务' },
    });
    fireEvent.click(within(editor as HTMLElement).getByRole('button', { name: '生成语音' }));

    await waitFor(() =>
      expect(within(output).getByRole('region', { name: '任务状态' })).toBeInTheDocument(),
    );
    expect(within(output).getByRole('region', { name: '生成结果预览' })).toHaveTextContent(
      '完成生成后在这里预览',
    );
    expect(within(output).queryByLabelText('生成语音结果')).not.toBeInTheDocument();
  });

  test('语音无需数字模特，仅音频数字人显示新建模特空状态', async () => {
    const { onCreateAvatar } = await renderSpeech();
    await waitForSpeechReady();

    const mainTabs = screen.getByRole('tablist', { name: '主制作模式' });
    expect(within(mainTabs).getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '语音',
      '图像',
      '视频',
    ]);
    expect(screen.queryByRole('region', { name: '当前人物预览' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    const textPanel = screen.getByRole('tabpanel', { name: '文生视频' });
    expect(textPanel).toBeVisible();
    expect(within(textPanel).getByLabelText('原始文字')).toBeInTheDocument();
    expect(within(textPanel).getByRole('button', { name: '生成视频' })).toBeEnabled();
    expect(
      document.querySelector('#video-main-panel > .empty-state'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '还没有数字模特' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: '音频数字人' }));
    expect(screen.getByRole('heading', { name: '还没有数字模特' })).toBeVisible();
    const createAvatarButton = screen.getByRole('button', { name: '新建数字模特' });
    expect(createAvatarButton).toBeVisible();
    fireEvent.click(createAvatarButton);
    expect(onCreateAvatar).toHaveBeenCalledTimes(1);
  });

  test('声音生成只展示一组字段、四种格式且无采样步数', async () => {
    await renderSpeech();

    expect(screen.queryByRole('tab', { name: '参考音合成' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '声音克隆' })).not.toBeInTheDocument();
    expect(screen.getAllByLabelText('口播文字')).toHaveLength(1);
    expect(screen.getByLabelText('情绪/语气')).toBeInTheDocument();

    await waitForSpeechReady();
    await selectReferenceAudio();

    const speechPanel = screen.getByRole('tabpanel', { name: '语音' });
    const fields = speechFields();
    expect(fields.getByText('参考音频', { selector: '.field-caption' })).toBeVisible();
    expect(fields.getByRole('group', { name: '音频拖放区' })).toBeVisible();
    expect(fields.getByRole('button', { name: '重录' })).toBeInTheDocument();
    expect(fields.getByRole('button', { name: '移除音频' })).toBeInTheDocument();
    expect(fields.queryByLabelText('音色')).not.toBeInTheDocument();
    const language = fields.getByLabelText('语言');
    expect(language).toHaveValue('Chinese');
    expect(within(language).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '中文',
      '英语',
      '日语',
      '西班牙语',
      '阿拉伯语',
    ]);
    expect(fields.getByLabelText('语速')).toHaveValue('1');
    expect(fields.getByText('1.00x')).toBeInTheDocument();
    const output = fields.getByLabelText('输出格式');
    expect(output).toHaveValue('wav');
    expect(within(output).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'WAV',
      'MP3',
      'FLAC',
      'M4A',
    ]);
    expect(within(speechPanel).queryByLabelText('采样步数')).not.toBeInTheDocument();
    expect(smo.speech.getCapabilities).toHaveBeenCalledWith('custom');
    expect(smo.speech.getCapabilities).not.toHaveBeenCalledWith('clone');
  });

  test('语音能力加载失败会明确提示并允许重试', async () => {
    smo.speech.getCapabilities
      .mockRejectedValueOnce(new Error('语音服务尚未启动'))
      .mockImplementation(async (mode: SpeechMode) => capabilitiesFor(mode));
    await renderSpeech();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '音色与语言加载失败：语音服务尚未启动',
    );
    expect(screen.getByRole('button', { name: '生成语音' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitForSpeechReady();
    await selectReferenceAudio();
    expect(screen.getByRole('button', { name: '生成语音' })).toBeEnabled();
    expect(screen.queryByText(/音色与语言加载失败/)).not.toBeInTheDocument();
  });

  test('语音非空情绪 custom 请求包含 trim 后情绪及共享参数并刷新 busy', async () => {
    smo.jobs.getState.mockImplementation(async () => ({
      activeId: smo.jobs.start.mock.calls.length > 0 ? 'speech-job-1' : null,
    }));
    await renderSpeech();
    await waitForSpeechReady();
    await selectReferenceAudio();

    fireEvent.change(speechField('口播文字'), {
      target: { value: '欢迎来到本地语音工作区' },
    });
    fireEvent.change(speechField('情绪/语气'), {
      target: { value: '  温暖而从容  ' },
    });
    fireEvent.change(speechField('语言'), { target: { value: 'Chinese' } });
    fireEvent.change(speechField('输出格式'), { target: { value: 'mp3' } });
    fireEvent.change(speechField('语速'), { target: { value: '1.5' } });
    expect(speechField('语速')).toHaveValue('1.5');
    fireEvent.click(screen.getByRole('button', { name: '生成语音' }));

    await waitFor(() =>
      expect(smo.jobs.start).toHaveBeenCalledWith({
        mode: 'speech',
        speechMode: 'custom',
        prompt: '欢迎来到本地语音工作区',
        referenceAudioPath: 'G:\\recordings\\reference.wav',
        instruct: '温暖而从容',
        language: 'Chinese',
        outputFormat: 'mp3',
        speechRate: 1.5,
      }),
    );
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('avatarId');
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('steps');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '生成语音' })).toBeDisabled(),
    );
  });

  test.each(['wav', 'mp3', 'flac', 'm4a'])('语音支持 %s 输出格式', async (outputFormat) => {
    await renderSpeech();
    await waitForSpeechReady();
    await selectReferenceAudio();
    fireEvent.change(speechField('口播文字'), {
      target: { value: `生成 ${outputFormat} 音频` },
    });
    fireEvent.change(speechField('输出格式'), { target: { value: outputFormat } });
    fireEvent.click(screen.getByRole('button', { name: '生成语音' }));

    await waitFor(() =>
      expect(smo.jobs.start).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'speech',
          speechMode: 'clone',
          outputFormat,
        }),
      ),
    );
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('instruct');
  });

  test('语音纯空格情绪 clone 请求接受拖入参考音且不包含 instruct', async () => {
    await renderSpeech();
    await waitForSpeechReady();

    const file = new File(['reference'], 'reference.wav', { type: 'audio/wav' });
    fireEvent.drop(screen.getByRole('group', { name: '音频拖放区' }), {
      dataTransfer: { files: [file] },
    });
    expect(await speechFields().findByText('reference.wav')).toBeInTheDocument();
    expect(smo.files.authorizeDroppedAudio).toHaveBeenCalledWith(file);

    fireEvent.change(speechField('口播文字'), {
      target: { value: '这是克隆声音朗读的文字' },
    });
    fireEvent.change(speechField('情绪/语气'), { target: { value: '   ' } });
    fireEvent.change(speechField('语言'), { target: { value: 'English' } });
    fireEvent.change(speechField('输出格式'), { target: { value: 'flac' } });
    fireEvent.change(speechField('语速'), { target: { value: '0.75' } });
    fireEvent.click(screen.getByRole('button', { name: '生成语音' }));

    await waitFor(() =>
      expect(smo.jobs.start).toHaveBeenCalledWith({
        mode: 'speech',
        speechMode: 'clone',
        prompt: '这是克隆声音朗读的文字',
        referenceAudioPath: 'G:\\dropped\\reference.wav',
        language: 'English',
        outputFormat: 'flac',
        speechRate: 0.75,
      }),
    );
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('speaker');
    expect(smo.jobs.start.mock.calls[0][0]).not.toHaveProperty('instruct');
  });

  describe('声音生成录音', () => {
    class MockMediaRecorder {
      static instances: MockMediaRecorder[] = [];
      readonly mimeType = 'audio/webm';
      state: RecordingState = 'inactive';
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;

      constructor(readonly stream: MediaStream) {
        MockMediaRecorder.instances.push(this);
      }

      start(): void {
        this.state = 'recording';
      }

      stop(): void {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        this.ondataavailable?.({
          data: new Blob(['recorded clone audio'], { type: this.mimeType }),
        } as BlobEvent);
        this.onstop?.(new Event('stop'));
      }
    }

    const originalMediaDevices = Object.getOwnPropertyDescriptor(
      navigator,
      'mediaDevices',
    );
    let getUserMedia: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      MockMediaRecorder.instances = [];
      getUserMedia = vi.fn(async () => {
        const track = { stop: vi.fn() };
        return { getTracks: () => [track] } as unknown as MediaStream;
      });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia },
      });
      vi.stubGlobal('MediaRecorder', MockMediaRecorder);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      if (originalMediaDevices === undefined) {
        Reflect.deleteProperty(navigator, 'mediaDevices');
      } else {
        Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
      }
    });

    async function renderSpeechRecorder(): Promise<void> {
      await renderSpeech();
      await waitForSpeechReady();
    }

    async function finishRecording(): Promise<void> {
      fireEvent.click(screen.getByRole('button', { name: '停止录音' }));
      await waitFor(() => expect(smo.recordings.save).toHaveBeenCalledTimes(1));
    }

    test('录音成功后使用录音路径提交生成', async () => {
      smo.recordings.save.mockResolvedValue('G:\\data\\recordings\\clone-one.wav');
      await renderSpeechRecorder();

      expect(getUserMedia).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '开始录音' }));
      fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));

      expect(await speechFields().findByText('clone-one.wav')).toBeInTheDocument();
      expect(await speechFields().findByLabelText('参考音频')).toHaveAttribute(
        'src',
        `smo-media://media/${encodeURIComponent('G:\\data\\recordings\\clone-one.wav')}`,
      );
      expect(smo.recordings.save).toHaveBeenCalledWith(expect.any(Blob));
      fireEvent.change(speechField('口播文字'), {
        target: { value: '使用克隆录音生成' },
      });
      fireEvent.click(screen.getByRole('button', { name: '生成语音' }));
      await waitFor(() =>
        expect(smo.jobs.start).toHaveBeenCalledWith(
          expect.objectContaining({
            speechMode: 'clone',
            referenceAudioPath: 'G:\\data\\recordings\\clone-one.wav',
          }),
        ),
      );
    });

    test('录音权限失败保留旧参考音', async () => {
      smo.files.selectAudio.mockResolvedValue('G:\\recordings\\original-clone.wav');
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
      const originalAudio = await speechFields().findByLabelText('参考音频');
      Object.defineProperty(originalAudio, 'duration', {
        configurable: true,
        value: 6.5,
      });
      fireEvent.loadedMetadata(originalAudio);
      getUserMedia.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));

      fireEvent.click(screen.getByRole('button', { name: '重录' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('麦克风权限被拒绝');
      expect(speechFields().getByText('original-clone.wav')).toBeInTheDocument();
      expect(speechFields().getByLabelText('参考音频')).toBe(originalAudio);
      expect(speechFields().getByText('音频时长：6.50 秒')).toBeInTheDocument();
      expect(smo.recordings.save).not.toHaveBeenCalled();
    });

    test('重录替换参考音并刷新预览', async () => {
      smo.recordings.save
        .mockResolvedValueOnce('G:\\data\\recordings\\clone-one.wav')
        .mockResolvedValueOnce('G:\\data\\recordings\\clone-two.wav');
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '开始录音' }));
      fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));
      const firstAudio = await speechFields().findByLabelText('参考音频');
      expect(speechFields().getByText('clone-one.wav')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '重录' }));
      fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));

      expect(await speechFields().findByText('clone-two.wav')).toBeInTheDocument();
      expect(speechFields().queryByText('clone-one.wav')).not.toBeInTheDocument();
      const secondAudio = await speechFields().findByLabelText('参考音频');
      expect(secondAudio).not.toBe(firstAudio);
      expect(secondAudio).toHaveAttribute(
        'src',
        `smo-media://media/${encodeURIComponent('G:\\data\\recordings\\clone-two.wav')}`,
      );
      expect(smo.recordings.save).toHaveBeenCalledTimes(2);
    });

    test('录音保存中隐藏语音页面仍接受路径且不丢状态', async () => {
      let resolveSave!: (path: string) => void;
      smo.recordings.save.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveSave = resolve;
          }),
      );
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '开始录音' }));
      await screen.findByRole('button', { name: '停止录音' });
      await finishRecording();

      fireEvent.click(screen.getByRole('tab', { name: '视频' }));
      await act(async () => {
        resolveSave('G:\\data\\recordings\\hidden-clone.wav');
      });
      fireEvent.click(screen.getByRole('tab', { name: '语音' }));

      expect(await speechFields().findByText('hidden-clone.wav')).toBeInTheDocument();
      expect(await speechFields().findByLabelText('参考音频')).toHaveAttribute(
        'src',
        `smo-media://media/${encodeURIComponent('G:\\data\\recordings\\hidden-clone.wav')}`,
      );
      expect(smo.recordings.discard).not.toHaveBeenCalled();
    });

    test('录音中禁止生成且直接提交也被前置守卫阻止', async () => {
      smo.files.selectAudio.mockResolvedValue('G:\\recordings\\original-clone.wav');
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
      await speechFields().findByText('original-clone.wav');
      fireEvent.change(speechField('口播文字'), {
        target: { value: '录音期间不能提交旧参考音' },
      });
      fireEvent.click(screen.getByRole('button', { name: '重录' }));
      await screen.findByRole('button', { name: '停止录音' });

      const generate = screen.getByRole('button', { name: '生成语音' });
      expect(generate).toBeDisabled();
      fireEvent.click(generate);
      fireEvent.submit(generate.closest('form') as HTMLFormElement);
      expect(smo.jobs.start).not.toHaveBeenCalled();
    });

    test('录音保存中禁止生成，完成后才可使用新录音提交', async () => {
      let resolveSave!: (path: string) => void;
      smo.recordings.save.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveSave = resolve;
          }),
      );
      smo.files.selectAudio.mockResolvedValue('G:\\recordings\\original-clone.wav');
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
      await speechFields().findByText('original-clone.wav');
      fireEvent.change(speechField('口播文字'), {
        target: { value: '保存期间不能提交旧参考音' },
      });
      fireEvent.click(screen.getByRole('button', { name: '重录' }));
      await screen.findByRole('button', { name: '停止录音' });
      await finishRecording();

      const generate = screen.getByRole('button', { name: '生成语音' });
      expect(generate).toBeDisabled();
      fireEvent.click(generate);
      fireEvent.submit(generate.closest('form') as HTMLFormElement);
      expect(smo.jobs.start).not.toHaveBeenCalled();

      await act(async () => {
        resolveSave('G:\\data\\recordings\\saved-clone.wav');
      });
      await speechFields().findByText('saved-clone.wav');
      await waitFor(() => expect(generate).toBeEnabled());
      fireEvent.click(generate);
      await waitFor(() =>
        expect(smo.jobs.start).toHaveBeenCalledWith(
          expect.objectContaining({
            referenceAudioPath: 'G:\\data\\recordings\\saved-clone.wav',
          }),
        ),
      );
    });

    test('录音和保存期间选择、移除及拖放均不执行', async () => {
      let resolveSave!: (path: string) => void;
      smo.recordings.save.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveSave = resolve;
          }),
      );
      smo.files.selectAudio.mockResolvedValue('G:\\recordings\\original-clone.wav');
      await renderSpeechRecorder();
      fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
      const originalAudio = await speechFields().findByLabelText('参考音频');
      smo.files.selectAudio.mockClear();
      fireEvent.click(screen.getByRole('button', { name: '重录' }));
      await screen.findByRole('button', { name: '停止录音' });

      const expectFileOperationsBlocked = (): void => {
        const select = screen.getByRole('button', { name: '选择音频' });
        const remove = screen.getByRole('button', { name: '移除音频' });
        const dropzone = screen.getByRole('group', { name: '音频拖放区' });
        expect(select).toBeDisabled();
        expect(remove).toBeDisabled();
        expect(dropzone).toHaveAttribute('aria-disabled', 'true');

        fireEvent.click(select);
        fireEvent.click(remove);
        fireEvent.drop(dropzone, {
          dataTransfer: {
            files: [new File(['replacement'], 'replacement.wav', { type: 'audio/wav' })],
          },
        });
        expect(smo.files.selectAudio).not.toHaveBeenCalled();
        expect(smo.files.authorizeDroppedAudio).not.toHaveBeenCalled();
        expect(speechFields().getByText('original-clone.wav')).toBeInTheDocument();
        expect(speechFields().getByLabelText('参考音频')).toBe(originalAudio);
      };

      expectFileOperationsBlocked();
      await finishRecording();
      expectFileOperationsBlocked();

      await act(async () => {
        resolveSave('G:\\data\\recordings\\saved-clone.wav');
      });
      expect(await speechFields().findByText('saved-clone.wav')).toBeInTheDocument();
      expect(speechFields().queryByText('replacement.wav')).not.toBeInTheDocument();
      expect(smo.recordings.save).toHaveBeenCalledTimes(1);
    });
  });

  test('语音组件未安装只禁用语音，视频布局和生成入口保持可用', async () => {
    smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
      componentState(
        id === 'speech'
          ? { status: 'missing', downloadedBytes: 0, totalBytes: 1024 ** 3 }
          : {},
        id,
      ),
    );
    await renderSpeech(avatar);

    const speechPanel = within(screen.getByRole('tabpanel', { name: '语音' }));
    expect(await speechPanel.findByText(/1\.0 GB/)).toBeInTheDocument();
    expect(smo.speech.getCapabilities).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '生成语音' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '安装语音组件' })).toBeEnabled();

    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(screen.queryByRole('region', { name: '当前人物预览' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: '音频数字人' }));
    expect(screen.getByRole('region', { name: '当前人物预览' })).toBeVisible();
    expect(screen.getByRole('button', { name: '生成视频' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: '还没有数字模特' })).not.toBeInTheDocument();
  });

  test('语音组件检查时轮询、隐藏安装入口并禁用生成', async () => {
    smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
      componentState(
        id === 'speech' ? { status: 'checking', downloadedBytes: 0, active: false } : {},
        id,
      ),
    );
    await renderSpeech();

    expect(await screen.findByText('正在检查语音组件…')).toBeInTheDocument();
    expect(screen.getByText('正在核对本地文件，无需重复下载')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '安装语音组件' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成语音' })).toBeDisabled();
    await waitFor(() =>
      expect(smo.components.getState.mock.calls.filter(([id]) => id === 'speech').length)
        .toBeGreaterThanOrEqual(2),
    );
  });

  test('语音组件安装显示实时进度并可取消', async () => {
    let state = componentState({
      status: 'missing',
      downloadedBytes: 0,
      totalBytes: 1024 ** 3,
    });
    let rejectInstall!: (error: Error) => void;
    smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
      id === 'speech' ? state : componentState({}, id),
    );
    smo.components.install.mockImplementation(
      (id: MediaComponentId) =>
        id !== 'speech'
          ? Promise.resolve(componentState({}, id))
          : new Promise<MediaComponentState>((_resolve, reject) => {
          rejectInstall = reject;
          state = componentState({
            status: 'installing',
            active: true,
            downloadedBytes: 512 * 1024 ** 2,
            totalBytes: 1024 ** 3,
            currentFile: 'CustomVoice/model.safetensors',
          });
        }),
    );
    smo.components.cancel.mockImplementation(async () => {
      state = componentState({
        status: 'missing',
        downloadedBytes: 0,
        totalBytes: 1024 ** 3,
      });
      rejectInstall(new Error('安装已取消'));
    });
    await renderSpeech();

    fireEvent.click(await screen.findByRole('button', { name: '安装语音组件' }));
    expect(await screen.findByText('CustomVoice/model.safetensors')).toBeInTheDocument();
    const progress = screen.getByRole('progressbar', { name: '语音组件安装进度' });
    expect(progress).toHaveAttribute('max', String(1024 ** 3));
    expect(progress).toHaveAttribute('value', String(512 * 1024 ** 2));
    expect(screen.getByText('50%')).toBeInTheDocument();

    const speechPanel = within(screen.getByRole('tabpanel', { name: '语音' }));
    fireEvent.click(speechPanel.getByRole('button', { name: '取消安装' }));
    await waitFor(() => expect(smo.components.cancel).toHaveBeenCalledWith('speech'));
    expect(await screen.findByRole('button', { name: '安装语音组件' })).toBeEnabled();
  });

  test('语音组件失败后显式重试检查并可重新安装', async () => {
    smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
      componentState(
        id === 'speech' ? { status: 'failed', error: '磁盘空间不足' } : {},
        id,
      ),
    );
    smo.components.restore.mockImplementation(async (id: MediaComponentId) =>
      componentState({ status: 'failed', error: '磁盘空间不足' }, id),
    );
    await renderSpeech();

    expect(await screen.findByText('语音组件检查或安装失败')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('磁盘空间不足');
    fireEvent.click(screen.getByRole('button', { name: '重试检查' }));
    await waitFor(() => expect(smo.components.restore).toHaveBeenCalledWith('speech'));
    fireEvent.click(screen.getByRole('button', { name: '重新安装' }));

    await waitFor(() => expect(smo.components.install).toHaveBeenCalledWith('speech'));
    expect(await screen.findByText('语音组件已就绪')).toBeInTheDocument();
    await waitForSpeechReady();
  });

  test('语音活动任务禁止安装组件', async () => {
    smo.jobs.getState.mockResolvedValue({ activeId: 'video-job-1' });
    smo.components.getState.mockImplementation(async (id: MediaComponentId) =>
      componentState(
        id === 'speech' ? { status: 'missing', downloadedBytes: 0 } : {},
        id,
      ),
    );
    await renderSpeech();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '安装语音组件' })).toBeDisabled(),
    );
    const speechPanel = within(screen.getByRole('tabpanel', { name: '语音' }));
    expect(speechPanel.getByText(/当前有生成任务，完成后才能安装/)).toBeInTheDocument();
    expect(smo.components.install).not.toHaveBeenCalled();
  });

  test('语音全局 busy 禁止生成和替换参考音，但保留文字草稿编辑', async () => {
    smo.jobs.getState.mockResolvedValue({ activeId: 'video-job-1' });
    await renderSpeech();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '生成语音' })).toBeDisabled(),
    );
    fireEvent.change(speechField('口播文字'), {
      target: { value: 'busy 时继续编辑口播草稿' },
    });
    fireEvent.change(speechField('情绪/语气'), {
      target: { value: '平静' },
    });
    expect(speechField('口播文字')).toHaveValue('busy 时继续编辑口播草稿');
    expect(speechField('情绪/语气')).toHaveValue('平静');

    await waitFor(() => expect(smo.speech.getCapabilities).toHaveBeenCalledWith('custom'));
    expect(smo.speech.getCapabilities).not.toHaveBeenCalledWith('clone');
    expect(screen.getByRole('button', { name: '选择音频' })).toBeDisabled();
    fireEvent.drop(screen.getByRole('group', { name: '音频拖放区' }), {
      dataTransfer: { files: [new File(['audio'], 'busy.wav')] },
    });
    expect(smo.files.authorizeDroppedAudio).not.toHaveBeenCalled();
  });

  test('语音提交中有 busy，错误后保留草稿且不会重复启动任务', async () => {
    let rejectStart!: (error: Error) => void;
    smo.jobs.start.mockImplementation(
      () =>
        new Promise<{ id: string }>((_resolve, reject) => {
          rejectStart = reject;
        }),
    );
    await renderSpeech();
    await waitForSpeechReady();
    await selectReferenceAudio();
    fireEvent.change(speechField('口播文字'), {
      target: { value: '提交失败后保留这段文字' },
    });

    fireEvent.click(screen.getByRole('button', { name: '生成语音' }));
    const submitting = await screen.findByRole('button', { name: '正在提交…' });
    expect(submitting).toBeDisabled();
    fireEvent.submit(submitting.closest('form') as HTMLFormElement);
    expect(smo.jobs.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectStart(new Error('本地语音进程不可用'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('本地语音进程不可用');
    expect(speechField('口播文字')).toHaveValue('提交失败后保留这段文字');
    expect(screen.getByRole('button', { name: '生成语音' })).toBeEnabled();
  });

  test('语音首装成功后自动恢复 capabilities，清除旧错误并启用生成', async () => {
    smo.components.getState.mockResolvedValue(
      componentState({ status: 'missing', downloadedBytes: 0 }),
    );
    smo.speech.getCapabilities
      .mockRejectedValueOnce(new Error('语音模型仍在启动'))
      .mockImplementation(async (mode: SpeechMode) => capabilitiesFor(mode));
    await renderSpeech();

    expect(await screen.findByRole('button', { name: '安装语音组件' })).toBeEnabled();
    expect(smo.speech.getCapabilities).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '安装语音组件' }));

    await waitForSpeechReady();
    expect(smo.speech.getCapabilities).toHaveBeenCalledTimes(2);
    expect(speechField('语言')).toHaveValue('Chinese');
    expect(screen.queryByText(/语音模型仍在启动/)).not.toBeInTheDocument();
    expect(screen.queryByText(/音色与语言加载失败/)).not.toBeInTheDocument();
  });

  test('语音页面切换乱序返回只应用最新 custom capabilities', async () => {
    const requests: Array<Deferred<SpeechCapabilities>> = [];
    smo.speech.getCapabilities.mockImplementation(() => {
      const request = deferred<SpeechCapabilities>();
      requests.push(request);
      return request.promise;
    });
    await renderSpeech();
    await waitFor(() => expect(requests).toHaveLength(1));

    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    fireEvent.click(screen.getByRole('tab', { name: '语音' }));
    await waitFor(() => expect(requests).toHaveLength(2));
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    fireEvent.click(screen.getByRole('tab', { name: '语音' }));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(smo.speech.getCapabilities.mock.calls).toEqual([
      ['custom'],
      ['custom'],
      ['custom'],
    ]);

    await act(async () => {
      requests[1].resolve({ speakers: [], languages: ['HiddenOnly'] });
      requests[0].resolve({ speakers: ['StaleVoice'], languages: ['StaleLanguage'] });
      await Promise.resolve();
    });
    expect(speechField('语言')).toHaveValue('');

    await act(async () => {
      requests[2].resolve({ speakers: ['FreshVoice'], languages: ['FreshLanguage'] });
      await requests[2].promise;
    });
    expect(speechField('语言')).toHaveValue('FreshLanguage');
  });

  test('语音 capabilities 在卸载后返回不会更新状态或报告 React 错误', async () => {
    const request = deferred<SpeechCapabilities>();
    smo.speech.getCapabilities.mockReturnValue(request.promise);
    const { view } = await renderSpeech();
    await waitFor(() => expect(smo.speech.getCapabilities).toHaveBeenCalledTimes(1));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    view.unmount();
    await act(async () => {
      request.resolve(capabilitiesFor('custom'));
      await request.promise;
    });

    expect(consoleError).not.toHaveBeenCalled();
  });

  test('声音生成字段始终单实例并在页面切换后保留草稿', async () => {
    await renderSpeech();
    expect(document.querySelectorAll('.speech-mode-fields')).toHaveLength(1);
    expect(document.getElementById('clone-speech-panel')).not.toBeInTheDocument();

    const instruct = document.getElementById('custom-speech-instruct');
    fireEvent.change(speechField('口播文字'), { target: { value: '共享口播草稿' } });
    fireEvent.change(speechField('情绪/语气'), { target: { value: '冷静' } });
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    fireEvent.click(screen.getByRole('tab', { name: '语音' }));

    expect(document.querySelectorAll('.speech-mode-fields')).toHaveLength(1);
    expect(speechField('口播文字')).toHaveValue('共享口播草稿');
    expect(document.getElementById('custom-speech-instruct')).toBe(instruct);
    expect(speechField('情绪/语气')).toHaveValue('冷静');
  });

  test('语音参考音预览处理同文件重选、旧 metadata 和隐藏暂停', async () => {
    smo.files.selectAudio.mockResolvedValue('G:\\recordings\\same-reference.wav');
    await renderSpeech();
    await waitForSpeechReady();
    fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
    const first = await speechFields().findByLabelText('参考音频');
    expect(first).toHaveAttribute('controls');
    Object.defineProperty(first, 'duration', { configurable: true, value: 6.5 });
    fireEvent.loadedMetadata(first);
    expect(speechFields().getByText('音频时长：6.50 秒')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '选择音频' }));
    await waitFor(() => expect(speechFields().getByLabelText('参考音频')).not.toBe(first));
    const second = speechFields().getByLabelText('参考音频');
    expect(speechFields().queryByText('音频时长：6.50 秒')).not.toBeInTheDocument();

    Object.defineProperty(first, 'duration', { configurable: true, value: 12 });
    fireEvent.loadedMetadata(first);
    expect(speechFields().queryByText('音频时长：12.00 秒')).not.toBeInTheDocument();
    Object.defineProperty(second, 'duration', { configurable: true, value: 2.75 });
    fireEvent.loadedMetadata(second);
    expect(speechFields().getByText('音频时长：2.75 秒')).toBeInTheDocument();

    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(pause).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: '语音' }));
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(pause).toHaveBeenCalledTimes(2);
  });

  test('语音安装 ready 结果不会被较旧轮询覆盖', async () => {
    const stalePoll = deferred<MediaComponentState>();
    const install = deferred<MediaComponentState>();
    let installStarted = false;
    let stalePollRequested = false;
    smo.components.getState.mockImplementation((id: MediaComponentId) => {
      if (id !== 'speech') {
        return Promise.resolve(componentState({}, id));
      }
      if (!installStarted) {
        return Promise.resolve(componentState({ status: 'missing', downloadedBytes: 0 }));
      }
      if (!stalePollRequested) {
        stalePollRequested = true;
        return stalePoll.promise;
      }
      return Promise.resolve(componentState());
    });
    smo.components.install.mockImplementation((id: MediaComponentId) => {
      if (id === 'speech') {
        installStarted = true;
        return install.promise;
      }
      return Promise.resolve(componentState({}, id));
    });
    await renderSpeech();

    fireEvent.click(await screen.findByRole('button', { name: '安装语音组件' }));
    await waitFor(() => expect(stalePollRequested).toBe(true));
    await act(async () => {
      install.resolve(componentState());
      await install.promise;
    });
    expect(await screen.findByText('语音组件已就绪')).toBeInTheDocument();

    await act(async () => {
      stalePoll.resolve(componentState({ status: 'failed', error: '过期轮询' }));
      await stalePoll.promise;
    });
    expect(screen.getByText('语音组件已就绪')).toBeInTheDocument();
    expect(screen.queryByText('过期轮询')).not.toBeInTheDocument();
  });

  test('语音取消结果不会被较旧安装轮询覆盖', async () => {
    const stalePoll = deferred<MediaComponentState>();
    const install = deferred<MediaComponentState>();
    let installStarted = false;
    let stalePollRequested = false;
    smo.components.getState.mockImplementation((id: MediaComponentId) => {
      if (id !== 'speech') {
        return Promise.resolve(componentState({}, id));
      }
      if (!installStarted) {
        return Promise.resolve(componentState({ status: 'missing', downloadedBytes: 0 }));
      }
      if (!stalePollRequested) {
        stalePollRequested = true;
        return stalePoll.promise;
      }
      return Promise.resolve(componentState({ status: 'missing', downloadedBytes: 0 }));
    });
    smo.components.install.mockImplementation((id: MediaComponentId) => {
      if (id === 'speech') {
        installStarted = true;
        return install.promise;
      }
      return Promise.resolve(componentState({}, id));
    });
    smo.components.cancel.mockImplementation(async () => {
      install.reject(new Error('安装已取消'));
    });
    await renderSpeech();

    fireEvent.click(await screen.findByRole('button', { name: '安装语音组件' }));
    await waitFor(() => expect(stalePollRequested).toBe(true));
    const speechPanel = within(screen.getByRole('tabpanel', { name: '语音' }));
    fireEvent.click(speechPanel.getByRole('button', { name: '取消安装' }));
    expect(await screen.findByRole('button', { name: '安装语音组件' })).toBeEnabled();

    await act(async () => {
      stalePoll.resolve(componentState({ status: 'installing', active: true }));
      await stalePoll.promise;
    });
    expect(screen.getByRole('button', { name: '安装语音组件' })).toBeEnabled();
    expect(screen.queryByRole('progressbar', { name: '语音组件安装进度' })).not.toBeInTheDocument();
  });
});
