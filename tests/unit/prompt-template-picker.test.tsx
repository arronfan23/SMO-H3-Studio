import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PromptTemplatePicker } from '../../src/renderer/PromptTemplatePicker';
import type { SmoApi } from '../../src/shared/ipc';
import type { PromptTemplate } from '../../src/shared/types';

const builtIns: PromptTemplate[] = [
  {
    id: 'portrait',
    name: '人像特写',
    prompt: '自然光人像',
    category: 'portrait',
    builtIn: true,
  },
  {
    id: 'product',
    name: '产品主图',
    prompt: '产品商业摄影',
    category: 'product',
    builtIn: true,
  },
  {
    id: 'anime-portrait',
    name: '动漫人像',
    prompt: '精致动漫半身像',
    category: 'anime-portrait',
    builtIn: true,
  },
  {
    id: 'layout',
    name: '海报构图',
    prompt: '清晰版式层级',
    category: 'layout',
    builtIn: true,
  },
];

const custom: PromptTemplate = {
  id: 'custom-1',
  name: '我的雪地人像',
  prompt: '白发女性，雪地',
  category: 'custom',
  builtIn: false,
};

const smo = {
  promptTemplates: {
    list: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function renderPicker({
  prompt = '当前提示词',
  active = true,
  onApply = vi.fn(),
} = {}) {
  const view = render(
    <PromptTemplatePicker prompt={prompt} active={active} onApply={onApply} />,
  );
  return { view, onApply };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.smo = smo as unknown as SmoApi;
  smo.promptTemplates.list.mockResolvedValue([...builtIns, custom]);
  smo.promptTemplates.save.mockImplementation(async ({ name, prompt }) => ({
    id: 'saved-custom',
    name,
    prompt,
    category: 'custom',
    builtIn: false,
  }));
  smo.promptTemplates.delete.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('PromptTemplatePicker', () => {
  test('groups built-in and custom templates and only allows custom deletion', async () => {
    const { view } = renderPicker();
    const select = await screen.findByRole('combobox', { name: '选择模板' });

    await waitFor(() => expect(select).toBeEnabled());
    const groups = Array.from(view.container.querySelectorAll('optgroup'));
    expect(groups.map((group) => group.label)).toEqual(['内置模板', '我的模板']);
    expect(groups[0]?.querySelectorAll('option')).toHaveLength(4);
    expect(groups[1]?.querySelectorAll('option')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '删除模板' })).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: custom.id } });
    expect(screen.getByRole('button', { name: '删除模板' })).toBeInTheDocument();
  });

  test('applies only the selected template prompt', async () => {
    const onApply = vi.fn();
    renderPicker({ onApply });
    const select = await screen.findByRole('combobox', { name: '选择模板' });
    await waitFor(() => expect(select).toBeEnabled());

    fireEvent.change(select, { target: { value: 'product' } });
    fireEvent.click(screen.getByRole('button', { name: '应用模板' }));

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith('产品商业摄影');
    expect(smo.promptTemplates.save).not.toHaveBeenCalled();
    expect(smo.promptTemplates.delete).not.toHaveBeenCalled();
  });

  test('saves the current prompt and selects the new custom template', async () => {
    renderPicker();
    const name = await screen.findByLabelText('模板名称');
    const save = screen.getByRole('button', { name: '保存当前提示词' });
    expect(save).toBeDisabled();

    fireEvent.change(name, { target: { value: '  新模板  ' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() => expect(smo.promptTemplates.save).toHaveBeenCalledWith({
      name: '新模板',
      prompt: '当前提示词',
    }));
    expect(await screen.findByRole('option', { name: '新模板' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '选择模板' })).toHaveValue('saved-custom');
    expect(name).toHaveValue('');
  });

  test('disables saving when the current prompt is blank', async () => {
    renderPicker({ prompt: '   ' });
    const name = await screen.findByLabelText('模板名称');
    fireEvent.change(name, { target: { value: '空提示词' } });

    expect(screen.getByRole('button', { name: '保存当前提示词' })).toBeDisabled();
    expect(smo.promptTemplates.save).not.toHaveBeenCalled();
  });

  test('deletes a custom template and repairs the selection', async () => {
    renderPicker();
    const select = await screen.findByRole('combobox', { name: '选择模板' });
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.change(select, { target: { value: custom.id } });

    fireEvent.click(screen.getByRole('button', { name: '删除模板' }));

    await waitFor(() => expect(smo.promptTemplates.delete).toHaveBeenCalledWith('custom-1'));
    expect(screen.queryByRole('option', { name: custom.name })).not.toBeInTheDocument();
    expect(select).toHaveValue('portrait');
    expect(screen.queryByRole('button', { name: '删除模板' })).not.toBeInTheDocument();
  });

  test('shows list errors with an alert', async () => {
    smo.promptTemplates.list.mockRejectedValueOnce(new Error('模板读取失败'));
    renderPicker();

    expect(await screen.findByRole('alert')).toHaveTextContent('模板读取失败');
  });

  test('shows save errors with an alert', async () => {
    smo.promptTemplates.save.mockRejectedValueOnce(new Error('模板保存失败'));
    renderPicker();
    fireEvent.change(await screen.findByLabelText('模板名称'), {
      target: { value: '失败模板' },
    });

    fireEvent.click(screen.getByRole('button', { name: '保存当前提示词' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('模板保存失败');
  });

  test('shows delete errors with an alert and keeps the selection', async () => {
    smo.promptTemplates.delete.mockRejectedValueOnce(new Error('模板删除失败'));
    renderPicker();
    const select = await screen.findByRole('combobox', { name: '选择模板' });
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.change(select, { target: { value: custom.id } });

    fireEvent.click(screen.getByRole('button', { name: '删除模板' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('模板删除失败');
    expect(select).toHaveValue(custom.id);
  });

  test('prevents duplicate save operations while one is pending', async () => {
    const pending = deferred<PromptTemplate>();
    smo.promptTemplates.save.mockReturnValueOnce(pending.promise);
    renderPicker();
    fireEvent.change(await screen.findByLabelText('模板名称'), {
      target: { value: '只保存一次' },
    });
    const save = screen.getByRole('button', { name: '保存当前提示词' });

    fireEvent.click(save);
    fireEvent.click(save);
    expect(smo.promptTemplates.save).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();

    await act(async () => pending.resolve({ ...custom, id: 'saved-custom', name: '只保存一次' }));
    await waitFor(() => expect(save).toBeDisabled());
  });

  test('ignores an old list response after the page is hidden and shown again', async () => {
    const first = deferred<PromptTemplate[]>();
    const second = deferred<PromptTemplate[]>();
    smo.promptTemplates.list
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { view } = renderPicker();

    view.rerender(
      <PromptTemplatePicker prompt="当前提示词" active={false} onApply={vi.fn()} />,
    );
    view.rerender(
      <PromptTemplatePicker prompt="当前提示词" active onApply={vi.fn()} />,
    );
    await act(async () => second.resolve([{ ...builtIns[0]!, name: '最新模板' }]));
    expect(await screen.findByRole('option', { name: '最新模板' })).toBeInTheDocument();

    await act(async () => first.resolve([{ ...builtIns[0]!, name: '过期模板' }]));
    expect(screen.queryByRole('option', { name: '过期模板' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: '最新模板' })).toBeInTheDocument();
  });
});
