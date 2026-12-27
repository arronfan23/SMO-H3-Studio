# 多模型图像工作台实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [x]`）语法来跟踪进度。

**目标：** 为 SMO.H3 Studio 增加可插拔图像模型、用户显式下载、每模型工作流、提示词模板、顺序批量和历史复用。

**架构：** 新增模型注册表与每模型下载状态，保留语音模块和现有单任务协调器。每个模型有独立工作流适配器和推荐参数；Qwen 保持默认，Krea 2 与 Anima 使用官方图结构和 Turbo 参数。MOSS 不在本期开放。

**技术栈：** Electron、React、TypeScript、Zod、ComfyUI API JSON、Vitest、Playwright、Hugging Face 固定 revision 与 SHA256。

**规格：** `docs/superpowers/specs/2026-12-17-image-model-workbench-design.md`

---

## 文件职责

- `src/shared/image-models.ts`：模型定义、状态、请求与 Zod 校验。
- `resources/environment/image-models.json`：Krea 2 / Anima 的官方 revision、URL、大小、SHA256 和推荐参数；Qwen 从现有 `media-components.json` 映射，避免重复维护。
- `resources/workflows/krea2-turbo.json`、`resources/workflows/anima-turbo.json`：按官方 definitions 生成的最小 API 图。
- `src/main/image-model-service.ts`：每模型恢复、安装、取消、校验与状态。
- `src/main/krea2-workflow.ts`、`src/main/anima-workflow.ts`：各模型节点补丁与校验。
- `src/main/image-generation.ts`、`src/main/image-batch.ts`：模型路由、顺序批量与作品 metadata。
- `src/renderer/ImageModelPicker.tsx`、`src/renderer/PromptTemplatePicker.tsx`、`src/renderer/RecentImagesPanel.tsx`：模型安装、模板、历史复用界面。
- `src/main/prompt-templates.ts`：内置模板与用户自定义模板的原子存储。
- `src/main/ipc.ts`、`src/preload/index.ts`、`src/main/app-services.ts`：严格 IPC 和生命周期装配。
- `src/shared/types.ts`、`src/shared/ipc.ts`：`modelId`、批量、收藏和复用类型。
- `tests/unit/image-models.test.ts`、`tests/unit/image-model-service.test.ts`、`tests/unit/krea2-workflow.test.ts`、`tests/unit/anima-workflow.test.ts`、`tests/unit/image-batch.test.ts`、`tests/unit/image-model-picker.test.tsx`、`tests/unit/prompt-templates.test.ts`、`tests/unit/recent-images.test.tsx`：新增测试。
- `tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`：模型切换、顺序批量、历史与打包验收。
- `tests/e2e/real-image-models.spec.ts`：需显式环境变量开启的官方模型真实生成验收。
- `THIRD_PARTY_NOTICES.md`：模型来源与许可证边界。

## 任务 1：注册表与官方冻结工作流

**文件：** `src/shared/image-models.ts`、`resources/environment/image-models.json`、`resources/workflows/krea2-turbo.json`、`resources/workflows/anima-turbo.json`、`tests/unit/image-models.test.ts`

- [x] **步骤 1：先写注册表失败测试**

```ts
const registry = loadImageModelRegistry();
expect(registry.map((model) => model.id)).toEqual([
  'qwen-image-2.1', 'krea2-turbo', 'anima-turbo',
]);
expect(registry[1].defaultSteps).toBe(8);
expect(registry[2].defaultSteps).toBe(8);
expect(registry[1].files[0]).toMatchObject({
  path: 'diffusion_models/krea2_turbo_fp8_scaled.safetensors',
  size: 13141730784,
  sha256: 'eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1',
});
expect(registry[2].files[0]).toMatchObject({
  path: 'diffusion_models/anima-turbo-v1.2b.safetensors',
  size: 4182230656,
  sha256: '15e47432107d9786008f9f0e0825b84db65f5b1a83f9cb6bdae08bd612abc25e',
});
```

- [x] **步骤 2：运行测试确认模块不存在**

运行：`npx vitest run tests/unit/image-models.test.ts`
预期：FAIL，`src/shared/image-models.ts` 不存在。

- [x] **步骤 3：实现注册表与最小 API 图**

`resources/environment/image-models.json` 固定以下值：

```json
{
  "krea2-turbo": {
    "revision": "588feaf955b08b9ac4723eeb751752ab045dba71",
    "defaultSteps": 8,
    "files": [
      {"path":"diffusion_models/krea2_turbo_fp8_scaled.safetensors","size":13141730784,"sha256":"eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1"},
      {"path":"text_encoders/qwen3vl_4b_fp8_scaled.safetensors","size":5242467968,"sha256":"54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094"},
      {"path":"vae/qwen_image_vae.safetensors","size":253806246,"sha256":"a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f"}
    ]
  },
  "anima-turbo": {
    "revision": "1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101",
    "defaultSteps": 8,
    "files": [
      {"path":"diffusion_models/anima-turbo-v1.2b.safetensors","size":4182230656,"sha256":"15e47432107d9786008f9f0e0825b84db65f5b1a83f9cb6bdae08bd612abc25e"},
      {"path":"text_encoders/qwen_3_06b_base.safetensors","size":1192135096,"sha256":"cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba"},
      {"path":"vae/qwen_image_vae.safetensors","size":253806246,"sha256":"a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f"}
    ]
  }
}
```

Krea 2 节点沿用官方 `10/11/12/6/13/5/3/8`：UNETLoader、CLIPLoader(type=`krea2`)、VAELoader、CLIPTextEncode、ConditioningZeroOut、EmptyLatentImage、KSampler、VAEDecode。输出新增 `SaveImageAdvanced`，默认 8 步。Anima 节点为 `78/71/72/77/75/74/76/73`：UNETLoader、CLIPLoader(type=`stable_diffusion`)、VAELoader、正/负 CLIPTextEncode、EmptyLatentImage、KSampler、VAEDecode，默认 8 步，保留官方负提示词。两个图不得包含提示词增强器或 LoRA 节点。

- [x] **步骤 4：运行注册表测试**

运行：`npx vitest run tests/unit/image-models.test.ts`
预期：三个模型、revision、文件大小和哈希全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/shared/image-models.ts resources/environment/image-models.json resources/workflows/krea2-turbo.json resources/workflows/anima-turbo.json tests/unit/image-models.test.ts
git commit -m "Add image model registry and official workflows"
```

## 任务 2：每模型下载与恢复服务

**文件：** `src/main/image-model-service.ts`、`src/shared/image-models.ts`、`src/main/app-services.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`tests/unit/image-model-service.test.ts`、`tests/unit/ipc.test.ts`

- [x] **步骤 1：先写下载生命周期失败测试**

```ts
await service.restore('krea2-turbo');
expect(fetchMock).not.toHaveBeenCalled();
expect(service.getState('krea2-turbo').status).toBe('missing');

const installing = service.install('krea2-turbo');
await service.cancel('krea2-turbo');
await expect(installing).rejects.toThrow(/cancelled/i);
expect(service.getState('krea2-turbo').status).toBe('missing');

await service.install('krea2-turbo');
expect(service.getState('krea2-turbo').status).toBe('ready');
expect(service.getState('anima-turbo').status).toBe('missing');
```

另测 SHA256 不符、取消续传、路径穿越、重复安装和模型目录变化。

- [x] **步骤 2：运行测试确认服务不存在**

运行：`npx vitest run tests/unit/image-model-service.test.ts`
预期：FAIL，`src/main/image-model-service.ts` 不存在。

- [x] **步骤 3：实现 ImageModelService 与严格 IPC**

新增 `imageModels:list`、`imageModels:getState`、`imageModels:install`、`imageModels:cancel`。状态使用现有 `MediaComponentState` 形状并增加 `modelId`。恢复仅验证本地文件；安装才允许网络。复用现有下载辅助逻辑，不修改语音组件。

`components.getState('image')` 映射为 Qwen 状态；`imageModels` 是多模型新接口，旧 `image` 请求保持兼容。

- [x] **步骤 4：运行服务与 IPC 测试**

运行：`npx vitest run tests/unit/image-model-service.test.ts tests/unit/ipc.test.ts`
预期：本地恢复零网络、每模型状态独立、取消/哈希/路径/重试全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/main/image-model-service.ts src/shared/image-models.ts src/main/app-services.ts src/main/ipc.ts src/preload/index.ts tests/unit/image-model-service.test.ts tests/unit/ipc.test.ts
git commit -m "Add on-demand image model downloads"
```

## 任务 3：模型工作流适配与请求路由

**文件：** `src/main/krea2-workflow.ts`、`src/main/anima-workflow.ts`、`src/main/image-generation.ts`、`src/shared/types.ts`、`src/shared/ipc.ts`、`tests/unit/krea2-workflow.test.ts`、`tests/unit/anima-workflow.test.ts`、`tests/unit/image-generation.test.ts`

- [x] **步骤 1：先写节点与模型路由失败测试**

```ts
const krea = patchKrea2Workflow(frozenKrea, options);
expect(krea['11'].inputs.type).toBe('krea2');
expect(krea['3'].inputs.steps).toBe(8);
expect(krea['3'].inputs.seed).toBe(42);

const anima = patchAnimaWorkflow(frozenAnima, options);
expect(anima['71'].inputs.type).toBe('stable_diffusion');
expect(anima['76'].inputs.steps).toBe(8);

await startImage({ ...request, modelId: 'anima-turbo' });
expect(work.metadata).toMatchObject({ modelId: 'anima-turbo' });
expect(work.metadata.workflowVersion).toBe('anima-turbo.json');
```

同时验证缺省 `modelId` 仍为 Qwen，重试不切换模型。

- [x] **步骤 2：运行测试确认适配器不存在**

运行：`npx vitest run tests/unit/krea2-workflow.test.ts tests/unit/anima-workflow.test.ts`
预期：FAIL，两个适配器不存在。

- [x] **步骤 3：实现每模型补丁和 modelId 路由**

`ImageGenerationRequest` 增加 `modelId?: string`，缺省为 `qwen-image-2.1`。主进程按注册表选择冻结图，禁止渲染进程指定任意工作流路径。每图写入 prompt、width、height、seed、steps；Krea 2 的负提示走 ConditioningZeroOut，Anima 保留官方负提示词。

- [x] **步骤 4：运行工作流与生成测试**

运行：`npx vitest run tests/unit/krea2-workflow.test.ts tests/unit/anima-workflow.test.ts tests/unit/image-generation.test.ts`
预期：节点、默认参数、输出前缀、metadata 和旧 Qwen 回归全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/main/krea2-workflow.ts src/main/anima-workflow.ts src/main/image-generation.ts src/shared/types.ts src/shared/ipc.ts tests/unit/krea2-workflow.test.ts tests/unit/anima-workflow.test.ts tests/unit/image-generation.test.ts
git commit -m "Route image generation by model"
```

## 任务 4：模型选择器与下载状态界面

**文件：** `src/renderer/ImageModelPicker.tsx`、`src/renderer/ImageForm.tsx`、`src/renderer/styles.css`、`tests/unit/image-model-picker.test.tsx`、`tests/unit/image-form.test.tsx`

- [x] **步骤 1：先写模型状态与推荐步数失败测试**

```tsx
expect(screen.getByText('Anima Turbo')).toBeInTheDocument();
fireEvent.click(screen.getByRole('button', { name: '下载并安装' }));
expect(install).toHaveBeenCalledWith('anima-turbo');
expect(screen.getByRole('button', { name: '生成图像' })).toBeDisabled();

fireEvent.change(screen.getByLabelText('当前模型'), { target: { value: 'krea2-turbo' } });
expect(screen.getByRole('spinbutton', { name: '采样步数' })).toHaveValue(8);
expect(screen.getByLabelText('图像提示词')).toHaveValue('保留这段提示词');
```

- [x] **步骤 2：运行测试确认选择器不存在**

运行：`npx vitest run tests/unit/image-model-picker.test.tsx`
预期：FAIL，`ImageModelPicker.tsx` 不存在。

- [x] **步骤 3：实现模型选择、信息、进度与取消**

模型列表显示用途、大小、来源、状态和安装按钮。安装进度显示 `downloadedBytes/totalBytes` 与当前文件，可取消。未 ready 禁止生成；模型切换保留提示词，只有默认步数跟随新模型。

- [x] **步骤 4：运行选择器和表单测试**

运行：`npx vitest run tests/unit/image-model-picker.test.tsx tests/unit/image-form.test.tsx`
预期：模型状态、下载、取消、提示词保留、默认步数切换和两栏布局全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/renderer/ImageModelPicker.tsx src/renderer/ImageForm.tsx src/renderer/styles.css tests/unit/image-model-picker.test.tsx tests/unit/image-form.test.tsx
git commit -m "Add model selection and install controls"
```

## 任务 5：提示词模板

**文件：** `src/main/prompt-templates.ts`、`src/renderer/PromptTemplatePicker.tsx`、`src/main/ipc.ts`、`src/preload/index.ts`、`src/shared/ipc.ts`、`tests/unit/prompt-templates.test.ts`

- [x] **步骤 1：先写内置与自定义模板失败测试**

```ts
const builtIns = await store.list();
expect(builtIns.map((item) => item.id)).toContain('anime-portrait');

const custom = await store.save({
  name: '我的雪地人像',
  prompt: '白发女性，雪地，柔和日光',
});
expect((await store.list()).find((item) => item.id === custom.id))
  .toMatchObject({ name: '我的雪地人像' });
await store.delete(custom.id);
expect((await store.list()).some((item) => item.id === custom.id)).toBe(false);
```

- [x] **步骤 2：运行测试确认模板存储不存在**

运行：`npx vitest run tests/unit/prompt-templates.test.ts`
预期：FAIL，`prompt-templates.ts` 不存在。

- [x] **步骤 3：实现原子模板存储与选择器**

内置 `portrait`、`product`、`anime-portrait`、`layout` 四类。用户模板以 JSON 原子写入，限制名称 1–80 字、提示词 1–8000 字。应用模板只替换提示词，不自动启动生成。

- [x] **步骤 4：运行模板测试**

运行：`npx vitest run tests/unit/prompt-templates.test.ts`
预期：内置列表、保存、应用、删除、非法输入和重启读取全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/main/prompt-templates.ts src/renderer/PromptTemplatePicker.tsx src/main/ipc.ts src/preload/index.ts src/shared/ipc.ts tests/unit/prompt-templates.test.ts
git commit -m "Add reusable prompt templates"
```

## 任务 6：顺序批量协调器

**文件：** `src/main/image-batch.ts`、`src/main/image-generation.ts`、`src/shared/types.ts`、`src/shared/ipc.ts`、`src/main/app-services.ts`、`tests/unit/image-batch.test.ts`、`tests/unit/image-generation.test.ts`

- [x] **步骤 1：先写顺序、种子、失败和取消失败测试**

```ts
const result = await startBatch({ ...request, batchCount: 3, seedMode: 'increment' });
expect(result.seeds).toEqual([42, 43, 44]);
expect(result.completed).toBe(3);
expect(result.current).toBe(3);

await expect(startBatch({ ...request, batchCount: 3, failAt: 2 })).rejects.toThrow();
expect(store.listWorks().map((work) => work.status)).toEqual(['done', 'failed']);
expect(startNext).toHaveBeenCalledTimes(2);

await startBatch({ ...request, batchCount: 3, cancelAfter: 1 });
expect(startNext).toHaveBeenCalledTimes(1);
```

- [x] **步骤 2：运行测试确认批次协调器不存在**

运行：`npx vitest run tests/unit/image-batch.test.ts`
预期：FAIL，`src/main/image-batch.ts` 不存在。

- [x] **步骤 3：实现顺序批次与 metadata**

新增 `batchCount?: number`（默认 1）和 `seedMode?: 'increment' | 'random'`（默认 `increment`）。每张 Work 记录 `batchId`、`batchIndex`、`batchTotal`、`modelId`。批次结果类型固定为 `{ seeds: number[]; completed: number; current: number; failedWorkId?: string }`。`jobs:getState` 返回当前批次进度，活动任务仍只有一个。失败项也保留 `failed` Work 以支持单项重试，随后停止；取消不再启动下一张，保留已完成输出。

- [x] **步骤 4：运行批次与生成测试**

运行：`npx vitest run tests/unit/image-batch.test.ts tests/unit/image-generation.test.ts`
预期：1/3/20 数量、种子、顺序、失败、取消、重试和旧单张回归全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/main/image-batch.ts src/main/image-generation.ts src/shared/types.ts src/shared/ipc.ts src/main/app-services.ts tests/unit/image-batch.test.ts tests/unit/image-generation.test.ts
git commit -m "Add sequential image batches"
```

## 任务 7：收藏、复用参数与输出目录

**文件：** `src/shared/types.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`src/main/works.ts`、`src/renderer/RecentImagesPanel.tsx`、`src/renderer/WorksPage.tsx`、`src/renderer/App.tsx`、`tests/unit/recent-images.test.tsx`、`tests/unit/studio.test.tsx`

- [x] **步骤 1：先写收藏、复用和打开目录失败测试**

```tsx
fireEvent.click(screen.getByRole('button', { name: '收藏' }));
expect(setFavorite).toHaveBeenCalledWith(workId, true);

fireEvent.click(screen.getByRole('button', { name: '复用参数' }));
expect(onReuse).toHaveBeenCalledWith(expect.objectContaining({
  modelId: 'anima-turbo', prompt: work.prompt, batchCount: work.batchTotal,
}));
expect(startGeneration).not.toHaveBeenCalled();

fireEvent.click(screen.getByRole('button', { name: '打开输出目录' }));
expect(reveal).toHaveBeenCalledWith(outputDirectory);
```

- [x] **步骤 2：运行测试确认收藏与复用不存在**

运行：`npx vitest run tests/unit/recent-images.test.tsx`
预期：FAIL，`RecentImagesPanel.tsx` 不存在。

- [x] **步骤 3：实现收藏持久化、复用与安全打开路径**

新增 `works:setFavorite` 和 `works:reveal`。收藏存于现有 Work metadata，复用只回填模型、提示词、尺寸、步数、种子和批量设置，不自动启动。打开文件/目录只能使用现有 Work 输出或登记的 outputDirectory，禁止任意路径。

- [x] **步骤 4：运行历史与 Studio 测试**

运行：`npx vitest run tests/unit/recent-images.test.tsx tests/unit/studio.test.tsx`
预期：收藏筛选、复用、下载、打开目录、跨页状态和安全路径全部 PASS。

- [x] **步骤 5：提交**

```bash
git add src/shared/types.ts src/main/ipc.ts src/preload/index.ts src/main/works.ts src/renderer/RecentImagesPanel.tsx src/renderer/WorksPage.tsx src/renderer/App.tsx tests/unit/recent-images.test.tsx tests/unit/studio.test.tsx
git commit -m "Add image history favorites and reuse"
```

## 任务 8：Electron、打包与许可证验收

**文件：** `tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`、`THIRD_PARTY_NOTICES.md`

- [x] **步骤 1：先写模型切换、顺序批次和打包资源失败测试**

在 `studio.spec.ts` 的图像服务探针中只为测试登记三个 `ready` 模型，不创建权重、不访问网络。通过真实 Electron 界面执行：

```ts
type ComfyGraph = Record<string, { inputs: Record<string, unknown> }>;

await page.getByLabel('当前模型').selectOption('krea2-turbo');
await page.getByLabel('生成数量').fill('3');
await page.getByLabel('种子方式').selectOption('increment');
await page.getByLabel('随机种子').fill('42');
await page.getByRole('button', { name: '生成图像' }).click();
await expect(page.getByLabel('当前批次进度')).toHaveText('3 / 3');
expect(comfyMock.submittedPrompts).toHaveLength(3);
expect(comfyMock.submittedPrompts.map((entry) =>
  (entry.prompt as ComfyGraph)['3'].inputs.seed,
)).toEqual([42, 43, 44]);

await page.getByLabel('当前模型').selectOption('anima-turbo');
await page.getByLabel('生成数量').fill('1');
await page.getByRole('button', { name: '生成图像' }).click();
const lastGraph = comfyMock.submittedPrompts.at(-1)!.prompt as ComfyGraph;
expect(lastGraph['71'].inputs.type).toBe('stable_diffusion');
expect(lastGraph['76'].inputs.steps).toBe(8);
```

在 `package.spec.ts` 把打包工作流精确列表改为：

```ts
expect(workflowFiles).toEqual([
  'anima-turbo.json',
  'audio-digital-human.json',
  'krea2-turbo.json',
  'qwen-image-2-1.json',
  'text-ref2va.json',
]);
expect(JSON.parse(await readFile(
  join(packagedResourcesPath, 'resources', 'environment', 'image-models.json'),
  'utf8',
))).toMatchObject({
  'krea2-turbo': { revision: '588feaf955b08b9ac4723eeb751752ab045dba71' },
  'anima-turbo': { revision: '1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101' },
});
expect(await scanSensitiveFiles(packagedResourcesPath)).toEqual([]);
```

- [x] **步骤 2：运行测试确认新验收尚未满足**

运行：`npm run test:e2e -- tests/e2e/studio.spec.ts`

预期：FAIL，模型选择、批量控件或新工作流路由尚不存在。

- [x] **步骤 3：补齐第三方许可与产品边界说明**

在 `THIRD_PARTY_NOTICES.md` 的模型来源后加入以下实际内容，链接指向冻结 revision：

```markdown
### 按需图像模型

- Krea 2 Turbo：Comfy-Org/Krea-2 的 ComfyUI 重打包文件，模型卡声明
  `krea-2-community-license`，许可证以官方 Krea 2 Turbo 仓库的 LICENSE.pdf 为准。
- Anima Turbo v1.2b：circlestone-labs/Anima，声明
  `circlestone-labs-non-commercial-license`，并继承其声明中适用的
  NVIDIA Open Model License Agreement 条款。官方说明允许生成图片商用，
  但把模型用于收费 API、付费平台或更大的商业化产品需要单独许可。

“可在软件中按需下载”不代表模型权重可任意再分发或不受限制地商用。
SMO.H3 Studio 不随安装包附带这些权重；会员化或商业发布前必须重新核对
对应模型及其衍生模型的许可，Anima 的嵌入式商业使用须先取得单独授权。
```

- [x] **步骤 4：运行完整自动化与真实打包验收**

运行：`npm run typecheck`

预期：三套 TypeScript 配置全部 PASS。

运行：`npm test`

预期：全部单元测试 PASS；不把工作区原有的 `tests/e2e/environment.spec.ts`、`tests/unit/environment-wizard.test.tsx` 改动纳入本功能提交。

运行：`npm run test:e2e -- tests/e2e/studio.spec.ts`

预期：模型切换、1/3 张顺序批次、模板、历史复用、取消和窄窗口布局全部 PASS。

运行：`npm run pack -- --config.electronDist=node_modules/electron/dist`

预期：NSIS 与 portable 构建成功。

运行：`npm run test:e2e:package`

预期：打包测试全部 PASS，五个工作流和模型清单存在，敏感文件扫描为零。

- [x] **步骤 5：提交**

```bash
git add tests/e2e/studio.spec.ts tests/e2e/package.spec.ts THIRD_PARTY_NOTICES.md
git commit -m "Verify multi-model image workbench packaging"
```

## 任务 9：官方模型真实验收（需用户再次确认下载）

**文件：** `tests/e2e/real-image-models.spec.ts`、`docs/superpowers/plans/2026-12-17-image-model-workbench.md`

- [x] **步骤 1：编写默认跳过的真实验收测试，不触发下载**

测试仅在 `SMO_REAL_IMAGE_MODELS=1` 时运行，并复用当前健康 ComfyUI，不停止用户已有实例。每个模型使用 512×512、8 步、固定种子，调用与产品相同的 IPC 和界面路径：

```ts
const enabled = process.env.SMO_REAL_IMAGE_MODELS === '1';
test.skip(!enabled, 'Set SMO_REAL_IMAGE_MODELS=1 after explicit download approval.');

for (const modelId of ['krea2-turbo', 'anima-turbo'] as const) {
  test(`real ${modelId} generates and cleans one image`, async ({}, testInfo) => {
    test.setTimeout(1_800_000);
    const result = await generateThroughRealElectron({
      modelId, width: 512, height: 512, steps: 8, seed: 20261217,
      outputDirectory: testInfo.outputPath('output'),
    });
    expect(result.modelId).toBe(modelId);
    expect(result.workflowVersion).toBe(`${modelId}.json`);
    expect(result.width).toBe(512);
    expect(result.height).toBe(512);
    expect(result.nonBlank).toBe(true);
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.peakVramMiB).toBeGreaterThan(0);
    await deleteOnlyCreatedWork(result.workId);
    expect(await createdOutputExists(result.workId)).toBe(false);
  });
}
```

`generateThroughRealElectron` 在测试文件内读取 `system_stats`、ComfyUI history 和 PNG 像素统计，记录实际模型、工作流、耗时与峰值显存。它只能删除本次 `workId` 的输出和上传，不得删除模型、旧作品或健康 ComfyUI。

- [x] **步骤 2：在未授权状态验证测试不会运行**

运行：`npm run build; npx playwright test --config playwright.real.config.ts tests/e2e/real-image-models.spec.ts`

预期：两个真实用例均 SKIPPED，模型目录无变化，网络下载次数为零。

- [x] **步骤 3：获得明确下载确认后执行真实验收**

先在软件中逐个点击 Krea 2 Turbo、Anima Turbo 的“下载并安装”，等待固定 revision、字节数与 SHA256 全部校验为 `ready`；任一模型未获确认则跳过该模型。然后运行：

```powershell
$env:SMO_REAL_IMAGE_MODELS = '1'
npx playwright test --config playwright.real.config.ts tests/e2e/real-image-models.spec.ts
Remove-Item Env:SMO_REAL_IMAGE_MODELS
```

预期：两个模型各生成一张 512×512 非空 PNG，`Work.metadata.workflowVersion` 分别为 `krea2-turbo.json` 与 `anima-turbo.json`，作品可预览，测试输出删除，ComfyUI 最终健康且队列空闲。失败时保留日志和本次测试输出用于诊断，不删除模型或其他作品。

- [x] **步骤 4：把实际结果写入本计划并提交**

在本任务下增加“真实验收结果”小节，每个已运行模型分别记录：完整 Git HEAD、模型 revision、输出尺寸、墙钟耗时、峰值显存、非空检查、history 工作流、输出/上传清理结果。未获下载确认或未执行的模型明确记录为 `NOT RUN`，不得写成 PASS。

```bash
git add tests/e2e/real-image-models.spec.ts docs/superpowers/plans/2026-12-17-image-model-workbench.md
git commit -m "Record real image model acceptance"
```

### 真实验收结果（2026-12-27）

**结论：PASS。** 最新复验对应完整代码 HEAD 为 `d27fcf2b66cc04e45c3b7ae7205ba6d1595911e5`，同时写入两份证据的 `codeHead`。环境为 Windows、RTX 5080 16GB、ComfyUI 0.38.0。两个模型均从注册表中的官方固定 revision 下载，未使用镜像；全部文件的字节数与 SHA256 均独立复核一致。

共同参数：512×512、8 步、seed `20261217`、单张批次。两个 history 均确认了实际 UNET、CLIP 文件与类型、采样参数、latent `batch_size=1` 和输出节点；`Work.metadata` 均确认了 `modelId` 与 `workflowVersion`。作品均在真实 Electron 的“我的作品”中成功预览，PNG 像素检查非空白。

| 模型 | 墙钟耗时 | 基线显存 | 峰值显存 | 增量 | 工作流 | 清理 |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Krea 2 Turbo（`588feaf955b08b9ac4723eeb751752ab045dba71`） | 21.072 秒 | 6,759.01 MiB | 14,208.04 MiB | 7,449.03 MiB | `krea2-turbo.json` | 输出与上传已删除 |
| Anima Turbo v1.2b（`1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101`） | 6.047 秒 | 13,875.04 MiB | 13,879.66 MiB | 4.63 MiB | `anima-turbo.json` | 输出与上传已删除 |

显存使用 250ms 间隔轮询 `system_stats`，Krea 与 Anima 分别获得 82、23 个有效样本，采样错误均为零。增量只表示本次采样窗口相对基线的变化，不代表模型总占用；Anima 运行时已有较高基线。

证据文件：

- Krea：`G:\SMO-H3-Verification\real-image-models\krea2-turbo-1798338385085\result.json`，work `940de60f-a136-4de4-bb9b-0868a84b57a8`。
- Anima：`G:\SMO-H3-Verification\real-image-models\anima-turbo-1798338463395\result.json`，work `f6a63a26-b050-4c92-a46c-c963a81d8730`。

最终两个队列均为空，ComfyUI 健康，既有实例未停止，模型和旧作品未删除。真实生成后的输出与上传清理均已确认。最终完整单元测试为 3468 通过、1 跳过，Studio E2E 32/32，typecheck 通过；未设置 `SMO_REAL_IMAGE_MODELS` 时两个真实用例均 SKIPPED。加强健康前置、显存样本、VAE、history 与失败证据断言后，两个真实用例再次 2/2 PASS。

过程中发现并修复了下载后 ComfyUI 模型列表未刷新问题（`884579d341456916e5606421111e1c167e87c619`）。首次 Krea 运行还遇到 Windows 提交内存不足，释放其他高内存进程后重新执行通过；这些早期失败没有作为成功结果记录。
