# 数字资产素材库实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 增加数字模特、原始图像和原始音频素材库，支持受管导入、预览、重命名、安全删除以及制作台直接复用。

**架构：** SQLite 保存素材元数据，UUID 受管副本保证原文件移动后仍可用。独立 `MediaAssetService` 负责授权导入、哈希去重和删除引用保护；React 素材页与统一选择对话框通过严格 IPC 读取真实资产。

**技术栈：** Electron、React、TypeScript、Node:sqlite、Node.js 文件系统、Vitest、Playwright、electron-builder。

---

## 文件结构

- 修改 `src/shared/types.ts`：增加 `MediaAssetKind` 与 `MediaAsset` 元数据类型。
- 修改 `src/shared/ipc.ts`：素材 list/import/rename/delete 严格请求和响应类型。
- 修改 `src/main/store.ts`：`media_assets` 建表与元数据 CRUD。
- 创建 `src/main/media-assets.ts`：授权导入、受管复制、删除与引用检查。
- 修改 `src/main/ipc.ts`、`src/preload/index.ts`、`src/main/app-services.ts`：服务注册和生命周期。
- 创建 `tests/unit/media-assets.test.ts`：真实文件导入、去重、删除和路径安全。
- 创建 `src/renderer/MediaAssetsPage.tsx`：图像/音频列表、导入、预览、搜索、重命名和删除。
- 创建 `src/renderer/MediaAssetPickerDialog.tsx`：按类型选择素材并返回受管路径。
- 修改 `src/renderer/App.tsx`：数字资产目录、素材状态和页面切换。
- 修改 `src/renderer/ReferenceImagePicker.tsx`、`src/renderer/AudioInput.tsx`、`src/renderer/AvatarsPage.tsx`：制作台素材选择。
- 修改 `src/renderer/styles.css`：素材页、网格、音频行和对话框响应式。
- 创建 `tests/unit/media-assets-page.test.tsx`：列表、导入、预览、删除和选择器。
- 修改 `tests/unit/store.test.ts`、`tests/unit/ipc.test.ts`、`tests/unit/studio.test.tsx`、`tests/unit/reference-image-picker.test.tsx`。
- 创建 `tests/e2e/assets.spec.ts`：真实导入、选择、删除和重启。
- 修改 `src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`、`tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`：0.6.6 说明与版本验收。
- 修改 `package.json`、`package-lock.json`：版本升至 `0.6.6`。

### 任务 1：受管素材存储与 IPC

**文件：** `src/shared/types.ts`、`src/shared/ipc.ts`、`src/main/store.ts`、`src/main/media-assets.ts`、`src/main/ipc.ts`、`src/preload/index.ts`、`src/main/app-services.ts`、`tests/unit/media-assets.test.ts`、`tests/unit/store.test.ts`、`tests/unit/ipc.test.ts`

- [ ] **步骤 1：编写存储失败测试**

覆盖 `media_assets` 建表、图像/音频导入、真实副本、SHA-256 去重、同名不同内容不覆盖、重命名、重启恢复和授权使用。新增删除用例：

```ts
await expect(service.delete({ id: referencedByActiveWork.id }))
  .rejects.toThrow(/active|使用/);
await expect(service.delete({ id: referencedByFailedWork.id }))
  .rejects.toThrow(/重试/);
```

同时覆盖非法扩展、非授权路径、符号链接、目录穿越、导入失败清理，以及删除原始文件时源文件仍存在。

- [ ] **步骤 2：运行测试确认服务缺失**

运行：`npx vitest run tests/unit/media-assets.test.ts tests/unit/store.test.ts tests/unit/ipc.test.ts --reporter=dot`

预期：FAIL，`MediaAssetService` 或 `assets:*` IPC 不存在。

- [ ] **步骤 3：实现元数据、导入和删除**

`MediaAssetService` 仅接受 `MediaRegistry` 已授权路径，计算真实文件哈希并写入 UUID 受管副本。`Store` 提供 `listMediaAssets`、`createMediaAsset`、`findMediaAsset`、`renameMediaAsset`、`deleteMediaAsset`。

IPC：

```ts
assets.list({ kind?: 'image' | 'audio' }): Promise<MediaAsset[]>
assets.import({ kind: 'image' | 'audio', filePaths: string[] }): Promise<Array<{
  asset: MediaAsset | null;
  sourcePath: string;
  error: string | null;
  duplicate: boolean;
}>>
assets.rename({ id: string; name: string }): Promise<MediaAsset>
assets.delete({ id: string }): Promise<{ id: string }>
```

每项导入返回独立结果，部分失败不影响其他文件。删除前检查数字模特、pending/running 和 failed 作品引用；已完成作品输出与原始文件不受影响。文件删除使用安全句柄和 containment 复核。

- [ ] **步骤 4：运行测试并提交**

运行：`npx vitest run tests/unit/media-assets.test.ts tests/unit/store.test.ts tests/unit/ipc.test.ts --reporter=dot`

预期：PASS，随后运行 `npm run typecheck`。

```bash
git add src/shared/types.ts src/shared/ipc.ts src/main/store.ts src/main/media-assets.ts src/main/ipc.ts src/preload/index.ts src/main/app-services.ts tests/unit/media-assets.test.ts tests/unit/store.test.ts tests/unit/ipc.test.ts
git commit -m "Add managed media asset storage"
```

### 任务 2：素材页与左侧数字资产目录

**文件：** `src/renderer/MediaAssetsPage.tsx`、`src/renderer/App.tsx`、`src/renderer/styles.css`、`tests/unit/media-assets-page.test.tsx`、`tests/unit/studio.test.tsx`

- [ ] **步骤 1：编写素材页与导航失败测试**

验证父目录展开/收起、三个子项、选中态、键盘导航、数量、空状态、图像预览、音频试听、搜索、重命名和删除确认。拖入多文件时返回逐项结果，切页暂停音频且保留其他页面草稿。

- [ ] **步骤 2：运行测试确认页面缺失**

运行：`npx vitest run tests/unit/media-assets-page.test.tsx tests/unit/studio.test.tsx --reporter=dot`

预期：FAIL，没有数字资产目录或素材页。

- [ ] **步骤 3：实现素材页和目录**

`MediaAssetsPage` 接收 `kind`、`assets`、`onImport`、`onRename`、`onDelete`，不复制后端逻辑。图像使用原始比例网格，音频使用列表与播放器，操作按钮使用现有 lucide 图标和对话框模式。`App.tsx` 统一加载、导入、重命名、删除素材，不新增重复状态源。

- [ ] **步骤 4：运行测试并提交**

运行：`npx vitest run tests/unit/media-assets-page.test.tsx tests/unit/studio.test.tsx --reporter=dot`

预期：PASS。

```bash
git add src/renderer/MediaAssetsPage.tsx src/renderer/App.tsx src/renderer/styles.css tests/unit/media-assets-page.test.tsx tests/unit/studio.test.tsx
git commit -m "Add digital assets library pages"
```

### 任务 3：制作台素材选择器

**文件：** `src/renderer/MediaAssetPickerDialog.tsx`、`src/renderer/ReferenceImagePicker.tsx`、`src/renderer/AudioInput.tsx`、`src/renderer/AvatarsPage.tsx`、`src/renderer/styles.css`、`tests/unit/media-assets-page.test.tsx`、`tests/unit/reference-image-picker.test.tsx`、`tests/unit/studio.test.tsx`

- [ ] **步骤 1：编写选择器失败测试**

验证按类型过滤、搜索、预览、试听、返回真实受管路径、空状态、图像数量上限和去重、音频替换，以及新建模特从素材库选择。系统文件选择和拖入仍可用。

- [ ] **步骤 2：运行测试确认选择器缺失**

运行：`npx vitest run tests/unit/media-assets-page.test.tsx tests/unit/reference-image-picker.test.tsx tests/unit/studio.test.tsx --reporter=dot`

预期：FAIL，无法从素材库选择。

- [ ] **步骤 3：实现统一素材选择对话框**

`MediaAssetPickerDialog` 仅负责按类型搜索和选择。`ReferenceImagePicker` 添加“从素材库选择”，逐项添加且尊重 `max` 和 `additionsWithoutDuplicates`；`AudioInput` 返回一个路径；`AvatarsPage` 可用素材作为模特照片。选择器打开和关闭保持草稿，不改变现有提交字段。

- [ ] **步骤 4：运行回归并提交**

运行：`npx vitest run tests/unit/media-assets-page.test.tsx tests/unit/reference-image-picker.test.tsx tests/unit/studio.test.tsx --reporter=dot`

预期：PASS。

```bash
git add src/renderer/MediaAssetPickerDialog.tsx src/renderer/ReferenceImagePicker.tsx src/renderer/AudioInput.tsx src/renderer/AvatarsPage.tsx src/renderer/styles.css tests/unit/media-assets-page.test.tsx tests/unit/reference-image-picker.test.tsx tests/unit/studio.test.tsx
git commit -m "Use digital assets in production forms"
```

### 任务 4：真实重启验收与发布

**文件：** `tests/e2e/assets.spec.ts`、`src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`、`tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`、`package.json`、`package-lock.json`

- [ ] **步骤 1：新增真实导入与重启场景**

在临时数据目录导入真实图像和音频，验证预览、搜索、重命名、从素材库选择、删除引用保护、重启后列表与文件一致。验证 960×640、1280×820、1920×1080 无溢出，截图保留。

- [ ] **步骤 2：加入 0.6.6 发行说明并完整验证**

运行：`npm run typecheck`

运行：`npx vitest run --exclude tests/unit/environment-wizard.test.tsx --reporter=dot`

运行：`npm run test:e2e -- tests/e2e/studio.spec.ts tests/e2e/long-audio.spec.ts tests/e2e/assets.spec.ts`

发行说明覆盖三类素材、受管副本、制作复用和删除保护；普通 E2E 与 package 继续读取 package.json 当前版本。

- [ ] **步骤 3：构建 0.6.6 与安装包验收**

运行：`npm version 0.6.6 --no-git-tag-version`

运行：`npm run pack -- --config.electronDist=node_modules/electron/dist`

运行：`npm run test:e2e:package`

预期：双产物与 package 测试全部通过，生成 `release/SHA256SUMS-0.6.6.txt`。

- [ ] **步骤 4：发布与覆盖安装**

推送代码和 `v0.6.5` 的下一版本 `v0.6.6`，上传双产物和 SHA-256 清单并核对远端 digest。覆盖安装到 `G:\SMO-H3-Studio-Installed`，用本机测试素材验证重启恢复后清理未使用的测试资产，不删除用户原始素材、模特、作品或模型。
