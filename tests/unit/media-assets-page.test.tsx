import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SmoApi } from '../../src/shared/ipc';
import type {
  MediaAsset,
  MediaAssetImportResult,
  MediaAssetKind,
} from '../../src/shared/types';
import { MediaAssetsPage } from '../../src/renderer/MediaAssetsPage';

const imageAsset: MediaAsset = {
  id: 'image-1',
  kind: 'image',
  name: '产品主图',
  originalName: 'product.png',
  path: 'G:\\SMO-H3-Data\\assets\\images\\image-1.png',
  extension: '.png',
  sizeBytes: 2048,
  sha256: 'image-hash',
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-20T08:00:00.000Z',
};

const audioAsset: MediaAsset = {
  id: 'audio-1',
  kind: 'audio',
  name: '旁白录音',
  originalName: 'narration.wav',
  path: 'G:\\SMO-H3-Data\\assets\\audio\\audio-1.wav',
  extension: '.wav',
  sizeBytes: 3072,
  sha256: 'audio-hash',
  createdAt: '2026-11-21T09:30:00.000Z',
  updatedAt: '2026-11-21T09:30:00.000Z',
};

const listAssets = vi.fn();
const assetPickerModulePath = '../../src/renderer/MediaAssetPickerDialog';

async function renderAssetPicker({
  kind = 'image',
  onSelect = vi.fn(),
  onClose = vi.fn(),
}: {
  kind?: MediaAssetKind;
  onSelect?: ReturnType<typeof vi.fn>;
  onClose?: ReturnType<typeof vi.fn>;
} = {}) {
  const { MediaAssetPickerDialog } = await import(
    /* @vite-ignore */ assetPickerModulePath
  );
  const view = render(
    <MediaAssetPickerDialog kind={kind} onSelect={onSelect} onClose={onClose} />,
  );
  return { ...view, onSelect, onClose };
}

function importResult(overrides: Partial<MediaAssetImportResult>): MediaAssetImportResult {
  return {
    asset: imageAsset,
    sourcePath: imageAsset.path,
    error: null,
    duplicate: false,
    ...overrides,
  };
}

function renderPage({
  kind = 'image',
  assets = [imageAsset],
  active = true,
  loading = false,
  error = null,
  onImport = vi.fn().mockResolvedValue([]),
  onRename = vi.fn().mockResolvedValue(undefined),
  onDelete = vi.fn().mockResolvedValue(undefined),
}: {
  kind?: MediaAssetKind;
  assets?: MediaAsset[];
  active?: boolean;
  loading?: boolean;
  error?: string | null;
  onImport?: ReturnType<typeof vi.fn>;
  onRename?: ReturnType<typeof vi.fn>;
  onDelete?: ReturnType<typeof vi.fn>;
} = {}) {
  const props = { kind, assets, active, loading, error, onImport, onRename, onDelete };
  const view = render(<MediaAssetsPage {...props} />);
  return { ...view, props, onImport, onRename, onDelete };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = {
    assets: { list: listAssets },
    files: {
      mediaUrl: vi.fn(async (path: string) => `smo-media://media/${encodeURIComponent(path)}`),
      openFolder: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as SmoApi;
  listAssets.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('MediaAssetsPage', () => {
  test('shows the asset kind, total count, and complete image metadata', async () => {
    renderPage();

    expect(screen.getByRole('heading', { name: '图像素材' })).toBeInTheDocument();
    expect(screen.getByText('1 项')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '导入图像' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '搜索图像素材' })).toBeInTheDocument();
    expect(screen.getByText('2 KB')).toBeInTheDocument();
    expect(
      screen.getByText(new Date(imageAsset.createdAt).toLocaleDateString('zh-CN')),
    ).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: imageAsset.name })).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(imageAsset.path)}`,
    );
  });

  test('shows a clear empty state with a zero count', () => {
    renderPage({ assets: [] });

    expect(screen.getByText('0 项')).toBeInTheDocument();
    expect(screen.getByText('暂无图像素材')).toBeInTheDocument();
    expect(screen.getByText('导入或拖放图像后，会在这里统一显示。')).toBeInTheDocument();
  });

  test('shows an independent read failure without a zero count or empty-library state', () => {
    renderPage({ assets: [], error: '素材数据库不可用' });

    expect(screen.getByRole('alert')).toHaveTextContent('素材读取失败');
    expect(screen.getByRole('alert')).toHaveTextContent('素材数据库不可用');
    expect(screen.queryByText('0 项')).not.toBeInTheDocument();
    expect(screen.queryByText('暂无图像素材')).not.toBeInTheDocument();
    expect(
      screen.queryByText('导入或拖放图像后，会在这里统一显示。'),
    ).not.toBeInTheDocument();
  });

  test('filters by name case-insensitively and explains an empty search result', async () => {
    const second = { ...imageAsset, id: 'image-2', name: 'Scene Background' };
    renderPage({ assets: [imageAsset, second] });

    const search = screen.getByRole('textbox', { name: '搜索图像素材' });
    fireEvent.change(search, { target: { value: 'scene' } });
    expect(screen.queryByText(imageAsset.name)).not.toBeInTheDocument();
    expect(screen.getByText(second.name)).toBeInTheDocument();
    expect(screen.getByText('2 项')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '没有这个名字' } });
    expect(screen.getByText('没有匹配的图像素材')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '清除搜索' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(search).toHaveValue('');
    expect(await screen.findByText(imageAsset.name)).toBeInTheDocument();
  });

  test('opens a full image preview and closes it with Escape', async () => {
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: `放大预览 ${imageAsset.name}` }));
    const dialog = screen.getByRole('dialog', { name: `预览 ${imageAsset.name}` });
    expect(within(dialog).getByRole('img', { name: `大图预览 ${imageAsset.name}` })).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(imageAsset.path)}`,
    );

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `放大预览 ${imageAsset.name}` })).toHaveFocus();
  });

  test('uses a native audio player, shows duration and metadata, and pauses when inactive', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const view = renderPage({ kind: 'audio', assets: [audioAsset] });

    const audio = await screen.findByLabelText(`试听 ${audioAsset.name}`);
    expect(audio).toHaveAttribute('controls');
    expect(audio).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(audioAsset.path)}`,
    );
    expect(screen.getByText('3 KB')).toBeInTheDocument();
    expect(
      screen.getByText(new Date(audioAsset.createdAt).toLocaleDateString('zh-CN')),
    ).toBeInTheDocument();

    Object.defineProperty(audio, 'duration', { configurable: true, value: 65.4 });
    fireEvent.loadedMetadata(audio);
    expect(screen.getByText('01:05')).toBeInTheDocument();

    view.rerender(<MediaAssetsPage {...view.props} active={false} />);
    expect(pauseSpy).toHaveBeenCalled();
    expect(pauseSpy.mock.instances).toContain(audio);
  });

  test('pauses audio when the page unmounts', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const view = renderPage({ kind: 'audio', assets: [audioAsset] });
    const audio = await screen.findByLabelText(`试听 ${audioAsset.name}`);

    view.unmount();

    expect(pauseSpy).toHaveBeenCalled();
    expect(pauseSpy.mock.instances).toContain(audio);
  });

  test('renames an asset through the dialog callback', async () => {
    const { onRename } = renderPage();

    const trigger = screen.getByRole('button', { name: `重命名 ${imageAsset.name}` });
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '重命名素材' });
    const input = within(dialog).getByLabelText('素材名称');
    expect(input).toHaveValue(imageAsset.name);
    fireEvent.change(input, { target: { value: '  新品主图  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存名称' }));

    await waitFor(() => expect(onRename).toHaveBeenCalledWith(imageAsset.id, '新品主图'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  test('focuses search when a renamed asset no longer matches the active query', async () => {
    const view = renderPage();
    const search = screen.getByRole('textbox', { name: '搜索图像素材' });
    fireEvent.change(search, { target: { value: imageAsset.name } });
    view.props.onRename.mockImplementation(async () => {
      view.rerender(
        <MediaAssetsPage
          {...view.props}
          assets={[{ ...imageAsset, name: '不再匹配的新名称' }]}
        />,
      );
    });

    fireEvent.click(screen.getByRole('button', { name: `重命名 ${imageAsset.name}` }));
    fireEvent.change(screen.getByLabelText('素材名称'), {
      target: { value: '不再匹配的新名称' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存名称' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('没有匹配的图像素材')).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  test('requires a second confirmation before deleting an asset', async () => {
    const { onDelete } = renderPage();

    fireEvent.click(screen.getByRole('button', { name: `删除 ${imageAsset.name}` }));
    const dialog = screen.getByRole('dialog', { name: '删除素材' });
    expect(dialog).toHaveTextContent(imageAsset.name);
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(imageAsset.id));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('keeps a deletion failure visible without closing the confirmation', async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error('素材仍被占用'));
    renderPage({ onDelete });

    fireEvent.click(screen.getByRole('button', { name: `删除 ${imageAsset.name}` }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('素材仍被占用');
    expect(screen.getByRole('dialog', { name: '删除素材' })).toBeInTheDocument();
  });

  test('wraps continuous long names in card content and the delete explanation', async () => {
    const longName = '长'.repeat(180);
    renderPage({ assets: [{ ...imageAsset, name: longName }] });

    expect(screen.getByRole('heading', { name: longName })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `删除 ${longName}` }));
    expect(screen.getByRole('dialog', { name: '删除素材' })).toHaveTextContent(longName);

    const css = await readFile(resolve(process.cwd(), 'src/renderer/styles.css'), 'utf8');
    const cardRule = css.match(/\.media-asset-copy\s*\{([^}]*)\}/)?.[1];
    const deleteRule = css.match(/\.media-asset-delete-description\s*\{([^}]*)\}/)?.[1];
    expect(cardRule).toBeDefined();
    expect(cardRule).toContain('overflow-wrap: anywhere');
    expect(deleteRule).toBeDefined();
    expect(deleteRule).toContain('overflow-wrap: anywhere');
  });

  test('opens the managed directory for an asset', async () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: `打开目录 ${imageAsset.name}` }));

    await waitFor(() =>
      expect(window.smo.files.openFolder).toHaveBeenCalledWith(
        'G:\\SMO-H3-Data\\assets\\images',
      ),
    );
  });

  test('drops multiple files together and reports each import result', async () => {
    const good = new File(['good'], 'good.png', { type: 'image/png' });
    const bad = new File(['bad'], 'bad.txt', { type: 'text/plain' });
    const onImport = vi.fn().mockResolvedValue([
      importResult({ sourcePath: 'G:\\drop\\good.png' }),
      importResult({
        asset: null,
        sourcePath: 'bad.txt',
        error: '不支持的图像文件类型',
      }),
    ]);
    renderPage({ onImport });

    fireEvent.drop(screen.getByRole('group', { name: '图像素材拖放区' }), {
      dataTransfer: { files: [good, bad] },
    });

    await waitFor(() => expect(onImport).toHaveBeenCalledWith([good, bad]));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'bad.txt：不支持的图像文件类型',
    );
    expect(screen.getByText('good.png：已导入')).toBeInTheDocument();
  });

  test('selects multiple files from the import control', async () => {
    const first = new File(['first'], 'first.png', { type: 'image/png' });
    const second = new File(['second'], 'second.webp', { type: 'image/webp' });
    const { onImport } = renderPage();

    const input = screen.getByLabelText('选择要导入的图像素材');
    expect(input).toHaveAttribute('multiple');
    fireEvent.change(input, { target: { files: [first, second] } });

    await waitFor(() => expect(onImport).toHaveBeenCalledWith([first, second]));
  });

  test('surfaces a rejected import batch', async () => {
    const onImport = vi.fn().mockRejectedValue(new Error('导入服务不可用'));
    renderPage({ onImport });

    fireEvent.drop(screen.getByRole('group', { name: '图像素材拖放区' }), {
      dataTransfer: { files: [new File(['bad'], 'bad.png', { type: 'image/png' })] },
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('导入服务不可用');
    expect(onImport).toHaveBeenCalledTimes(1);
  });
});

describe('MediaAssetPickerDialog', () => {
  test('filters the real asset list by kind and searches names case-insensitively', async () => {
    const scene = { ...imageAsset, id: 'image-2', name: 'Scene Background' };
    listAssets.mockResolvedValue([imageAsset, scene, audioAsset]);
    await renderAssetPicker();

    expect(await screen.findByText(imageAsset.name)).toBeInTheDocument();
    expect(listAssets).toHaveBeenCalledWith({ kind: 'image' });
    expect(screen.queryByText(audioAsset.name)).not.toBeInTheDocument();

    const search = screen.getByRole('textbox', { name: '搜索图像素材' });
    fireEvent.change(search, { target: { value: 'scene' } });
    expect(screen.queryByText(imageAsset.name)).not.toBeInTheDocument();
    expect(screen.getByText(scene.name)).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '没有这个名字' } });
    expect(screen.getByText('没有匹配的图像素材')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(search).toHaveValue('');
    expect(screen.getByText(imageAsset.name)).toBeInTheDocument();
  });

  test('previews an image and returns its managed path for one selection', async () => {
    listAssets.mockResolvedValue([imageAsset]);
    const { onSelect, onClose } = await renderAssetPicker();

    expect(await screen.findByRole('img', { name: imageAsset.name })).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(imageAsset.path)}`,
    );
    fireEvent.click(screen.getByRole('button', { name: `选择 ${imageAsset.name}` }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(imageAsset.path);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('uses a native audio player for listening and returns the selected audio path', async () => {
    listAssets.mockResolvedValue([imageAsset, audioAsset]);
    const { onSelect } = await renderAssetPicker({ kind: 'audio' });

    const audio = await screen.findByLabelText(`试听 ${audioAsset.name}`);
    expect(audio).toHaveAttribute('controls');
    expect(audio).toHaveAttribute(
      'src',
      `smo-media://media/${encodeURIComponent(audioAsset.path)}`,
    );
    expect(screen.queryByText(imageAsset.name)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: `选择 ${audioAsset.name}` }));
    expect(onSelect).toHaveBeenCalledWith(audioAsset.path);
  });

  test('shows a genuine empty library with an import entry and no fake choices', async () => {
    listAssets.mockResolvedValue([audioAsset]);
    const { onSelect, onClose } = await renderAssetPicker();

    expect(await screen.findByText('暂无图像素材')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^选择 / })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '先去导入素材' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test('focuses search on open and closes with Escape', async () => {
    listAssets.mockResolvedValue([imageAsset]);
    const { onClose } = await renderAssetPicker();

    const search = await screen.findByRole('textbox', { name: '搜索图像素材' });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.keyDown(screen.getByRole('dialog', { name: '选择图像素材' }), {
      key: 'Escape',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('closes on a document Escape even after focus leaves the dialog', async () => {
    listAssets.mockResolvedValue([imageAsset]);
    const { onClose } = await renderAssetPicker();

    const search = await screen.findByRole('textbox', { name: '搜索图像素材' });
    await waitFor(() => expect(search).toHaveFocus());
    search.blur();
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('keeps forward and reverse Tab navigation inside the modal', async () => {
    listAssets.mockResolvedValue([imageAsset]);
    await renderAssetPicker();

    const dialog = screen.getByRole('dialog', { name: '选择图像素材' });
    const close = within(dialog).getByRole('button', { name: '关闭素材选择器' });
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    cancel.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(cancel).toHaveFocus();
  });

  test('surfaces an asset-list failure without presenting an empty library', async () => {
    listAssets.mockRejectedValue(new Error('素材数据库不可用'));
    await renderAssetPicker();

    expect(await screen.findByRole('alert')).toHaveTextContent('素材数据库不可用');
    expect(screen.queryByText('暂无图像素材')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^选择 / })).not.toBeInTheDocument();
  });
});
