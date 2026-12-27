// @vitest-environment node

import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FilePromptTemplateStore } from '../../src/main/prompt-templates';
import type { PromptTemplate } from '../../src/shared/types';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    writeFile: vi.fn(actual.writeFile),
  };
});

const builtInPrompts = {
  portrait: '自然光人像，主体居中，柔和背景虚化，细腻皮肤质感，真实镜头感',
  product: '简洁背景的产品商业摄影，主体完整，材质清晰，柔和棚拍光，构图留白',
  'anime-portrait': '精致的动漫人物半身像，清晰线稿，柔和赛璐璐上色，角色表情自然，背景简洁',
  layout: '清晰的版式层级，主体突出，标题与辅助文字区域留白，网格对齐，适合后期排版',
} as const;

describe('FilePromptTemplateStore', () => {
  let directory: string;
  let path: string;
  let store: FilePromptTemplateStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'smo-prompt-templates-'));
    path = join(directory, 'prompt-templates.json');
    store = new FilePromptTemplateStore(path);
    vi.mocked(rename).mockClear();
    vi.mocked(writeFile).mockClear();
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test('provides the four fixed built-in templates', async () => {
    const templates = await store.list();

    expect(templates).toHaveLength(4);
    expect(templates.map((item) => item.id)).toEqual([
      'portrait',
      'product',
      'anime-portrait',
      'layout',
    ]);
    for (const template of templates) {
      expect(template).toMatchObject({
        id: template.id,
        category: template.id,
        prompt: builtInPrompts[template.id as keyof typeof builtInPrompts],
        builtIn: true,
      });
    }
    expect(templates.map((item) => item.name)).toEqual([
      '人像特写',
      '产品主图',
      '动漫人像',
      '海报构图',
    ]);
  });

  test('saves, lists, and deletes a custom template', async () => {
    const builtIns = await store.list();
    expect(builtIns.map((item) => item.id)).toContain('anime-portrait');

    const custom = await store.save({
      name: '我的雪地人像',
      prompt: '白发女性，雪地，柔和日光',
    });
    expect(custom).toMatchObject({
      name: '我的雪地人像',
      prompt: '白发女性，雪地，柔和日光',
      category: 'custom',
      builtIn: false,
    });
    expect(custom.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await store.list()).find((item) => item.id === custom.id))
      .toMatchObject({ name: '我的雪地人像' });

    await store.delete(custom.id);
    expect((await store.list()).some((item) => item.id === custom.id)).toBe(false);
  });

  test('reloads custom templates after a restart', async () => {
    const custom = await store.save({ name: '产品白底图', prompt: '白色背景，柔和阴影' });

    const reopened = new FilePromptTemplateStore(path);
    expect(await reopened.list()).toContainEqual(custom);
  });

  test.each(['portrait', 'product', 'anime-portrait', 'layout', 'missing-id'])(
    'rejects deleting a built-in or unknown id: %s',
    async (id) => {
      await expect(store.delete(id)).rejects.toThrow(/cannot delete|not found|unknown/i);
    },
  );

  test.each([
    '',
    '   ',
    '题'.repeat(81),
    null,
    42,
  ])('rejects an invalid template name: %j', async (name) => {
    await expect(store.save({
      name: name as string,
      prompt: '有效提示词',
    })).rejects.toThrow(/name/i);
  });

  test.each([
    '',
    '   ',
    '词'.repeat(8001),
    null,
    42,
  ])('rejects an invalid template prompt: %j', async (prompt) => {
    await expect(store.save({
      name: '有效名称',
      prompt: prompt as string,
    })).rejects.toThrow(/prompt/i);
  });

  test('trims names and prompts and accepts their length boundaries', async () => {
    const custom = await store.save({
      name: `  ${'名'.repeat(80)}  `,
      prompt: `\n  ${'词'.repeat(8000)}  \n`,
    });

    expect(custom.name).toBe('名'.repeat(80));
    expect(custom.prompt).toBe('词'.repeat(8000));
    expect(await readFile(path, 'utf8')).not.toContain('  名');
  });

  test('persists only custom templates in the versioned JSON document', async () => {
    const custom = await store.save({ name: '自定义', prompt: '自定义提示词' });

    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      version: 1,
      templates: [custom],
    });
  });

  test('writes through a temporary file and renames it into place', async () => {
    await store.save({ name: '原子写入', prompt: '不会暴露半份 JSON' });

    const writes = vi.mocked(writeFile).mock.calls.filter(([target]) =>
      String(target).includes('prompt-templates.json'),
    );
    expect(writes).toHaveLength(1);
    const temporaryPath = String(writes[0][0]);
    expect(temporaryPath).not.toBe(path);
    expect(temporaryPath).toContain('prompt-templates.json.');
    expect(vi.mocked(rename)).toHaveBeenCalledWith(temporaryPath, path);
  });

  test('serializes concurrent saves and deletes without losing updates', async () => {
    const saved = await Promise.all(
      Array.from({ length: 12 }, (_, index) => store.save({
        name: `模板 ${index}`,
        prompt: `提示词 ${index}`,
      })),
    );
    const extra = Array.from({ length: 4 }, (_, index) => ({
      name: `后来模板 ${index}`,
      prompt: `后来提示词 ${index}`,
    }));

    await Promise.all([
      ...saved.filter((_, index) => index % 2 === 0).map((item) => store.delete(item.id)),
      ...extra.map((item) => store.save(item)),
    ]);

    const custom = (await store.list()).filter((item) => !item.builtIn);
    expect(custom).toHaveLength(10);
    expect(custom.map((item) => item.id)).toEqual(expect.arrayContaining(
      saved.filter((_, index) => index % 2 === 1).map((item) => item.id),
    ));
    expect(custom.map((item) => item.name)).toEqual(expect.arrayContaining(
      extra.map((item) => item.name),
    ));
  });

  test('surfaces damaged JSON and never silently overwrites it', async () => {
    const damaged = '{ definitely not valid JSON';
    await writeFile(path, damaged, 'utf8');

    await expect(store.list()).rejects.toThrow(/read|invalid|damaged|corrupt/i);
    await expect(store.save({ name: '不能覆盖', prompt: '不能覆盖损坏文件' }))
      .rejects.toThrow(/read|invalid|damaged|corrupt/i);
    expect(await readFile(path, 'utf8')).toBe(damaged);
  });

  test('does not expose mutable internal state through returned values', async () => {
    const saved = await store.save({ name: '原始名称', prompt: '原始提示词' });
    saved.name = '被外部篡改';
    saved.prompt = '被外部篡改';

    const firstList = await store.list();
    const listed = firstList.find((item) => item.id === saved.id)!;
    expect(listed).toMatchObject({ name: '原始名称', prompt: '原始提示词' });
    listed.name = '再次篡改';
    firstList.splice(0, firstList.length);

    const secondList = await store.list();
    expect(secondList).toHaveLength(5);
    expect(secondList.find((item) => item.id === saved.id)).toMatchObject({
      name: '原始名称',
      prompt: '原始提示词',
    });
    expect(secondList.find((item) => item.id === 'portrait')).toMatchObject({
      name: '人像特写',
    });
  });

  test('reports a clear write error', async () => {
    const blockedParent = join(directory, 'not-a-directory');
    await writeFile(blockedParent, 'file', 'utf8');
    const blockedStore = new FilePromptTemplateStore(
      join(blockedParent, 'prompt-templates.json'),
    );

    await expect(blockedStore.save({ name: '写入失败', prompt: '明确错误' }))
      .rejects.toThrow(/write/i);
  });

  test('returns independent built-in objects on every list call', async () => {
    const first = await store.list();
    const portrait = first.find((item) => item.id === 'portrait') as PromptTemplate;
    portrait.prompt = '外部修改';

    expect((await store.list()).find((item) => item.id === 'portrait')?.prompt)
      .toBe(builtInPrompts.portrait);
  });
});
