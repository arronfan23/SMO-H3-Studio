# 单实例与媒体组件恢复实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 让重复启动只唤醒现有托盘程序，并让磁盘上完整有效的语音和图像组件在重启后直接恢复可用。

**架构：** 在 Electron 引导前获取单实例锁，第二实例只发送唤醒事件。`MediaComponentService` 新增独立、可取消的恢复任务，按清单校验文件和运行时支持；生产启动时显式启动恢复，保留现有下载安装的完整哈希校验。

**技术栈：** Electron 45、TypeScript、Node.js 文件系统、React、Vitest、Playwright、electron-builder。

---

## 文件结构

- 修改 `src/main/index.ts`：单实例锁、第二实例唤醒和提前退出。
- 修改 `tests/unit/tray.test.ts`：进程锁、唤醒和现有退出清理覆盖。
- 修改 `src/shared/media-components.ts`：增加 `checking` 组件状态。
- 修改 `src/main/media-components.ts`：清单恢复、轻量文件校验、并发与取消。
- 修改 `src/main/app-services.ts`：生产启动时并行恢复两个组件。
- 修改 `src/renderer/ComponentGate.tsx`：显示检查中、恢复失败与重试。
- 修改 `src/renderer/SpeechForm.tsx`、`src/renderer/ImageForm.tsx`：检查中也轮询并禁用生成。
- 修改 `tests/unit/media-components.test.ts`：真实临时文件恢复、缺失、目录变化、并发与取消。
- 修改 `tests/unit/image-form.test.tsx`、`tests/unit/speech-form.test.tsx`、`tests/unit/studio.test.tsx`：检查态 UI 和回归。
- 修改 `tests/e2e/package.spec.ts`：真实安装包重启后的组件状态验证。
- 修改 `src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`：加入 `0.6.4` 单实例与组件恢复说明。
- 修改 `package.json`、`package-lock.json`：版本升至 `0.6.4`。

### 任务 1：单实例进程与托盘唤醒

**文件：** `src/main/index.ts`、`tests/unit/tray.test.ts`

- [x] **步骤 1：编写进程锁失败测试**

在 `main process quit wiring` 的 Electron app mock 中增加 `requestSingleInstanceLock`、`on` 事件注册和 `quit` 记录。新增两个用例：

```ts
test('second process exits before bootstrap and leaves the primary instance untouched', async () => {
  app.requestSingleInstanceLock.mockReturnValue(false);
  await import('../../src/main/index');
  expect(app.quit).toHaveBeenCalledTimes(1);
  expect(bootstrapApplication).not.toHaveBeenCalled();
  expect(TrayMock).not.toHaveBeenCalled();
});

test('second-instance event restores the existing tray window without another bootstrap', async () => {
  app.requestSingleInstanceLock.mockReturnValue(true);
  await import('../../src/main/index');
  await vi.waitFor(() => expect(bootstrapApplication).toHaveBeenCalledTimes(1));
  emitSecondInstance();
  await vi.waitFor(() => expect(existingWindow.show).toHaveBeenCalledTimes(1));
  expect(existingWindow.focus).toHaveBeenCalledTimes(1);
  expect(bootstrapApplication).toHaveBeenCalledTimes(1);
});
```

- [x] **步骤 2：运行测试确认锁缺失**

运行：`npx vitest run tests/unit/tray.test.ts --reporter=dot`

预期：FAIL，第二进程仍执行 bootstrap，且没有 `second-instance` 唤醒行为。

- [x] **步骤 3：实现单实例引导**

```ts
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const opening = trayController?.open() ??
      (mainWindow
        ? Promise.resolve(mainWindow.show())
        : createMainWindow().then(() => undefined));
    void opening.catch(reportRendererLoadFailure);
  });

  void app.whenReady().then(async () => {
    // 保留现有 bootstrap、托盘、before-quit 和 activate 注册。
  }).catch(reportRendererLoadFailure);
}
```

实际代码必须让现有 `app.whenReady()` 链只位于 `else`，不能形成两个启动链。唤醒优先复用 `trayController.open()`，并复用已有单窗口创建 Promise。不得向第二实例转发文件或配置。

- [x] **步骤 4：运行托盘测试并提交**

运行：`npx vitest run tests/unit/tray.test.ts --reporter=dot`

预期：全部 PASS。

```bash
git add src/main/index.ts tests/unit/tray.test.ts
git commit -m "Restore existing studio from second launch"
```

### 任务 2：按清单恢复语音与图像组件

**文件：** `src/shared/media-components.ts`、`src/main/media-components.ts`、`src/main/app-services.ts`、`src/renderer/ComponentGate.tsx`、`src/renderer/SpeechForm.tsx`、`src/renderer/ImageForm.tsx`、`tests/unit/media-components.test.ts`、`tests/unit/image-form.test.tsx`、`tests/unit/speech-form.test.tsx`、`tests/unit/studio.test.tsx`

- [x] **步骤 1：编写恢复失败测试**

使用当前测试的 `makeManifest`、`makeService` 和临时目录，在 `dataDirectory/components/speech/models` 写入与清单一致的文件。新增测试至少覆盖：

```ts
const restored = await service.restore('speech');
expect(restored).toMatchObject({ status: 'ready', active: false });
expect(download).not.toHaveBeenCalled();
```

图像使用 `dataDirectory/models/diffusion_models` 及清单目标根目录，断言 `inspectImageRuntime` 只调用一次。删除任一文件或改变文件大小后恢复为 `missing`；`inspectImageRuntime` 返回缺失节点时为 `failed`；恢复过程状态为 `checking`；并发两次 `restore(id)` 只执行一次文件校验；`install` 会使旧恢复结果失效。

- [x] **步骤 2：运行测试确认恢复 API 不存在**

运行：`npx vitest run tests/unit/media-components.test.ts --reporter=dot`

预期：FAIL，`service.restore is not a function` 或组件未恢复，而非测试数据错误。

- [x] **步骤 3：实现独立恢复任务**

公开方法：

```ts
restore(id: MediaComponentId): Promise<MediaComponentState>
```

实现要求：

- 同一组件的恢复 Promise 去重，恢复开始同步写入 `checking`。
- 每个清单文件复用现有 `destination()` 路径约束，通过 `stat()` 验证普通文件和精确大小。
- 缺文件或大小不符返回 `missing`；非预期 I/O 错误和图像节点缺失返回 `failed`。
- 图像恢复校验当前模型目录并调用 `inspectRuntime()`；成功后记录 `readyModelDirectory`。
- `install`、 `cancel` 和关闭使恢复失效；使用 AbortController 和组件代次，旧 Promise 不得覆盖新状态。
- `getState` 只返回快照，不隐式启动下载。恢复失败后的下一次 `getState` 可显式触发一次新的恢复，仍由同一 Promise 去重。

状态联合类型改为：

```ts
status: 'checking' | 'missing' | 'installing' | 'ready' | 'failed';
```

生产服务创建后立即执行：

```ts
void mediaComponents.restore('speech').catch(() => undefined);
void mediaComponents.restore('image').catch(() => undefined);
```

捕获只用于防止未处理拒绝，真实状态由 `restore` 写入。

- [x] **步骤 4：实现检查态 UI 和轮询**

`ComponentGate` 对 `checking` 显示“正在检查语音/图像组件…”和“正在核对本地文件，无需重复下载”，禁用生成，不显示安装按钮。`SpeechForm` 与 `ImageForm` 将 `checking` 与 `installing` 一样纳入轮询，`generationDisabled` 在非 `ready` 时继续生效。

- [x] **步骤 5：运行恢复与界面测试**

运行：`npx vitest run tests/unit/media-components.test.ts tests/unit/image-form.test.tsx tests/unit/speech-form.test.tsx tests/unit/studio.test.tsx --reporter=dot`

预期：全部 PASS。再运行 `npm run typecheck`。

- [x] **步骤 6：提交组件恢复**

```bash
git add src/shared/media-components.ts src/main/media-components.ts src/main/app-services.ts src/renderer/ComponentGate.tsx src/renderer/SpeechForm.tsx src/renderer/ImageForm.tsx tests/unit/media-components.test.ts tests/unit/image-form.test.tsx tests/unit/speech-form.test.tsx tests/unit/studio.test.tsx
git commit -m "Restore installed media components on startup"
```

### 任务 3：真实重启验收与发布

**文件：** `tests/e2e/package.spec.ts`、`src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`、`package.json`、`package-lock.json`、`release/SMO.H3-Studio-Setup-0.6.4.exe`、`release/SMO.H3-Studio-0.6.4.exe`、`release/SHA256SUMS-0.6.4.txt`

- [ ] **步骤 1：增加真实安装包恢复场景**

在打包测试中使用独立临时数据目录启动应用，再尝试启动第二个同目录实例。断言主应用服务、窗口数不增加，第二次启动只唤醒已有窗口。组件恢复使用任务 2 的真实临时文件测试作为自动验收；覆盖安装后再用本机现有语音和图像文件连续启动两次，确认均显示已就绪且没有新增下载。

- [ ] **步骤 2：运行完整验证**

先为 `0.6.4` 专属发行说明添加失败测试，再实现单实例唤醒和组件免重复安装文案；保留 `0.6.3` 与 `0.6.0` 既有说明。

运行：`npm run typecheck`

运行：`npx vitest run --exclude tests/unit/environment-wizard.test.tsx --reporter=dot`

运行：`npm run test:e2e -- tests/e2e/studio.spec.ts`

预期：全部通过。

- [ ] **步骤 3：构建并验证 0.6.4**

运行：`npm version 0.6.4 --no-git-tag-version`

运行：`npm run pack -- --config.electronDist=node_modules/electron/dist`

运行：`npm run test:e2e:package`

预期：安装版、便携版生成，全部 package 测试通过。计算两个 exe 的 SHA-256 并写入 `release/SHA256SUMS-0.6.4.txt`。

- [ ] **步骤 4：发布与覆盖安装**

提交、推送 `codex/runtime-in-app-repo` 和 `v0.6.4` 标签，创建 GitHub Release 并上传两个 exe 与校验清单。使用 `gh release view v0.6.4 --json assets` 核对远端 digest。

只关闭路径为 `G:\SMO-H3-Studio-Installed\SMO.H3 Studio.exe` 的进程，使用 `/S /D=G:\SMO-H3-Studio-Installed` 覆盖安装。重新启动并确认 exe 为 `0.6.3.0` 的下一版本 `0.6.4.0`，配置与模型未重复下载。
