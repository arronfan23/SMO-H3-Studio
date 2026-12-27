import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ReleaseNotesDialog } from '../../src/renderer/ReleaseNotesDialog';
import type { SmoApi } from '../../src/shared/ipc';

const NOTES_0_7_0 = [
  '新增 Qwen、Krea 2 与 Anima 多模型图像工作台，支持按需下载和官方来源校验。',
  '支持提示词模板、1–20 张顺序批量、种子方式、收藏与精确参数复用。',
  '作品支持真实下载、输出目录打开与模型安装后自动刷新。',
];

const NOTES_0_6_8 = [
  '长音频数字人支持锁定背景，选择无人物背景图后保持同一画面环境。',
  '按 6 秒分片进行人物抠像与合成，降低长视频的内存占用。',
  '支持断点续作与失败重试，原始音频保持不变。',
];

const NOTES_0_6_7 = [
  '修复在 exFAT 移动硬盘上导入图像和音频时的 EISDIR 错误。',
  '素材导入继续禁止覆盖已有目标文件，原始文件保持不变。',
];

const NOTES_0_6_6 = [
  '数字模特、图像素材和音频素材统一归入数字资产目录。',
  '导入的图像和音频会复制到受管目录，原始文件保持不变。',
  '制作台和新建模特可直接从素材库选择，重复使用已有素材。',
  '数字模特、活动任务或失败重试仍引用素材时，会阻止误删。',
];

const NOTES_0_6_5 = [
  '任意时长音频自动分段生成，一次点击即可完成长视频。',
  '支持断点续作，已完成的有效分段可以直接复用。',
  '分段结果自动合成并统一音轨，最终只保留一份原始音轨。',
  '旁白结束后保留 2 秒定格，让作品收尾更从容。',
];

const NOTES_0_6_4 = [
  '重复打开只唤醒现有托盘程序，不再启动第二个应用实例。',
  '语音与图像组件支持本地校验恢复，无需重复下载。',
  '环境就绪后自动恢复图像组件，可直接继续使用。',
];

const NOTES_0_6_3 = [
  '制作台支持自适应双栏，宽屏并排、窄屏自动堆叠。',
  '图片与视频在输出区完整缩放，保持原始比例。',
  '参考音合成与声音克隆合并为统一声音生成流程，情绪与语气为可选项。',
  '音频数字人模特预览迁入编辑区，制作时可同步查看当前模特。',
  '旧作品保持兼容，可继续查看和使用已有结果。',
];

function mockVersion(version: string): void {
  window.smo = {
    app: { getVersion: vi.fn(async () => version) },
  } as unknown as SmoApi;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('ReleaseNotesDialog', () => {
  test('shows all 0.7.0 multi-model workbench changes without generic or legacy notes', async () => {
    mockVersion('0.7.0');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.7.0');
    for (const note of NOTES_0_7_0) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_5]) {
      expect(dialog).not.toHaveTextContent(note);
    }
  });

  test('shows all 0.6.8 locked background changes without generic or legacy notes', async () => {
    mockVersion('0.6.8');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.8');
    for (const note of NOTES_0_6_8) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_5, ...NOTES_0_6_4]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('shows all 0.6.7 exFAT import fixes without falling back to generic or legacy notes', async () => {
    mockVersion('0.6.7');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.7');
    for (const note of NOTES_0_6_7) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_6, ...NOTES_0_6_5, ...NOTES_0_6_4, ...NOTES_0_6_3]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('shows all 0.6.6 digital asset changes without falling back to generic or legacy notes', async () => {
    mockVersion('0.6.6');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.6');
    for (const note of NOTES_0_6_6) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_5, ...NOTES_0_6_4, ...NOTES_0_6_3]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('shows all 0.6.5 long-audio changes without falling back to generic or legacy notes', async () => {
    mockVersion('0.6.5');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.5');
    for (const note of NOTES_0_6_5) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_4, ...NOTES_0_6_3]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('shows all 0.6.4 changes without falling back to generic or legacy notes', async () => {
    mockVersion('0.6.4');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.4');
    for (const note of NOTES_0_6_4) {
      expect(dialog).toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_3, ...NOTES_0_6_5]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('keeps the 0.6.3 notes separate from 0.6.4', async () => {
    mockVersion('0.6.3');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.3');
    for (const note of NOTES_0_6_3) {
      expect(dialog).toHaveTextContent(note);
    }
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_4, ...NOTES_0_6_5]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
    expect(dialog).not.toHaveTextContent('三脚猫支持多轮工具调用');
  });

  test('keeps the 0.6.0 legacy notes separate from later releases', async () => {
    mockVersion('0.6.0');
    render(<ReleaseNotesDialog />);

    const dialog = await screen.findByRole('dialog', { name: '更新内容' });
    expect(dialog).toHaveTextContent('版本 0.6.0');
    expect(dialog).toHaveTextContent('三脚猫支持多轮工具调用');
    expect(dialog).toHaveTextContent('新增版本更新内容提示');
    for (const note of [...NOTES_0_6_8, ...NOTES_0_6_7, ...NOTES_0_6_6, ...NOTES_0_6_3, ...NOTES_0_6_4, ...NOTES_0_6_5]) {
      expect(dialog).not.toHaveTextContent(note);
    }
    expect(dialog).not.toHaveTextContent('优化了稳定性与使用体验');
  });
});
