# 长音频数字人连续生成实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 用户一次提交任意长度的音频数字人任务，应用按 12 秒分段串行生成、断点续作并自动合成一个视频。

**架构：** 独立的纯分段计划和 FFmpeg 合成模块负责时间边界；长音频编排器复用现有工作流、ComfyUI、任务锁和作品存储。父任务持有全局锁并逐段提交 prompt，真实分段元数据驱动重试、进度和最终合成。

**技术栈：** TypeScript、Node.js、ComfyUI HTTP/WebSocket、FFmpeg、Electron、React、Vitest、Playwright。

---

## 文件结构

- 创建 `src/main/long-audio-plan.ts`：纯时长分段、帧表达式和计划签名。
- 创建 `src/main/video-assembly.ts`：分段视频规范化、顺序合成、原始音轨与结尾定格。
- 创建 `src/main/long-audio-generation.ts`：串行 prompt、分段资产、进度和续作。
- 修改 `src/main/generation.ts`：长音频委托、现有工作流和任务锁复用。
- 修改 `src/shared/types.ts`：长音频计划与执行元数据类型。
- 修改 `src/main/works.ts`：分段资产删除和最终作品行为。
- 修改 `src/renderer/AudioDigitalHumanForm.tsx`：长任务提示与统一润色时长。
- 修改 `src/renderer/ui.ts`、`src/renderer/WorkProgressBar.tsx`：段数与总进度展示。
- 创建 `tests/unit/long-audio-plan.test.ts`、`tests/unit/video-assembly.test.ts`、`tests/unit/long-audio-generation.test.ts`。
- 修改 `tests/unit/generation.test.ts`、`tests/unit/studio.test.tsx`、`tests/unit/works.test.ts`。
- 创建 `tests/e2e/long-audio.spec.ts`：36 秒模拟完整链路和 400 秒计划验证。
- 修改 `src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`、`tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`：0.6.5 发行说明与版本验收。
- 修改 `package.json`、`package-lock.json`：版本升至 `0.6.5`。

### 任务 1：纯分段计划与视频合成

**文件：** `src/main/long-audio-plan.ts`、`src/main/video-assembly.ts`、`tests/unit/long-audio-plan.test.ts`、`tests/unit/video-assembly.test.ts`

- [x] **步骤 1：编写时长与合成失败测试**

```ts
expect(planAudio({ trimStartMs: 0, durationMs: 36_000 })).toMatchObject({
  segmentCount: 3,
  finalDurationMs: 38_000,
});
expect(planAudio({ trimStartMs: 0, durationMs: 400_000 }).segments).toHaveLength(34);
expect(planAudio({ trimStartMs: 0, durationMs: 400_000 }).segments.at(-1)).toMatchObject({
  index: 33,
  startMs: 396_000,
  durationMs: 4_000,
  tailMs: 2_000,
});
```

同时覆盖 37、38 秒为 4 段、非末段 `tailMs=0`、小数毫秒、恰好 12 秒、短于 12 秒和非法输入。帧表达式测试要求非末段不含 `+48`，末段含 `+48`。

- [x] **步骤 2：运行计划测试确认 API 缺失**

运行：`npx vitest run tests/unit/long-audio-plan.test.ts tests/unit/video-assembly.test.ts --reporter=dot`

预期：FAIL，模块或 `planAudio` / `assembleLongAudioVideo` 不存在。

- [x] **步骤 3：实现纯计划与 FFmpeg 合成**

```ts
export const LONG_AUDIO_SEGMENT_MS = 12_000;
export const LONG_AUDIO_FINAL_TAIL_MS = 2_000;

export interface AudioSegmentPlan {
  index: number;
  startMs: number;
  durationMs: number;
  tailMs: number;
}

export interface LongAudioPlan {
  trimStartMs: number;
  sourceDurationMs: number;
  finalDurationMs: number;
  segmentCount: number;
  segments: AudioSegmentPlan[];
}
```

`planAudio` 返回绝对音频起点、源区间和最终时长。`assembleLongAudioVideo` 接收分段路径、原始音频路径、计划和目标路径：逐段按源时长规范化 24fps，顺序拼接，映射原始音轨，末帧定格 2 秒，使用 H.264/AAC、CRF 16 和 faststart。输出前检查所有分段存在，失败不创建完成标记。

- [x] **步骤 4：运行测试并提交**

运行：`npx vitest run tests/unit/long-audio-plan.test.ts tests/unit/video-assembly.test.ts --reporter=dot`

预期：PASS，包含真实 FFmpeg 生成的短视频边界验证。

```bash
git add src/main/long-audio-plan.ts src/main/video-assembly.ts tests/unit/long-audio-plan.test.ts tests/unit/video-assembly.test.ts
git commit -m "Add long audio planning and assembly"
```

### 任务 2：长音频串行编排与断点续作

**文件：** `src/main/long-audio-generation.ts`、`src/main/generation.ts`、`src/shared/types.ts`、`tests/unit/long-audio-generation.test.ts`、`tests/unit/generation.test.ts`

- [x] **步骤 1：编写串行、进度和续作失败测试**

使用现有 `createHarness` 和模拟 ComfyUI，构造 36 秒请求。预期三次提交的起止为 0–12、12–24、24–36，所有图使用同一模特、提示词、种子和步骤，只有末段帧表达式含 `+48`。断言任一时刻最多一个活动 prompt，最终只产生一个 `done` 作品。

第三次提交失败后重试，断言前两次输出复制到新任务目录，仅重新执行第三段。删除旧任务资产不得影响新任务。400 秒只验证计划 34 段，不执行 34 次模拟推理。

- [x] **步骤 2：运行测试确认长任务未编排**

运行：`npx vitest run tests/unit/long-audio-generation.test.ts tests/unit/generation.test.ts --reporter=dot`

预期：FAIL，当前只提交一次完整 36 秒图或长任务不可恢复。

- [x] **步骤 3：实现长音频编排**

新增元数据：

```ts
interface LongAudioWorkMetadata {
  version: 1;
  planHash: string;
  plan: LongAudioPlan;
  segments: Array<AudioSegmentPlan & {
    status: 'pending' | 'running' | 'done' | 'failed';
    promptId: string | null;
    outputPath: string | null;
    error: string | null;
  }>;
  assembly: 'pending' | 'running' | 'done' | 'failed';
}
```

`long-audio-generation.ts` 负责逐段补丁、上传一次模特和完整暂存音频、串行 `submit/waitForCompletion/history`、资产校验、复制可续作分段和最终合成。`generation.ts` 在 `audio` 且有效时长超过 12 秒时委托该模块，保留现有短任务路径。

计划签名必须包含请求、工作流版本、模特照片路径、提示词、种子、步骤和模型目录，参数变化不复用旧段。父任务持有现有全局任务锁，禁止嵌套 `jobs:start`。每次只取消当前 prompt，其他后端任务不受影响。

进度按 `(已完成段数 + 当前段真实比例) / 总段数` 持久化，上传、排队、采样、分段收尾和最终合成均写真实阶段。缺段、损坏输出或 FFmpeg 失败不能标记完成。

- [x] **步骤 4：运行编排与既有生成回归**

运行：`npx vitest run tests/unit/long-audio-generation.test.ts tests/unit/generation.test.ts --reporter=dot`

预期：PASS；短音频、文本视频、取消、重试和超时行为不变。再运行 `npm run typecheck`。

- [x] **步骤 5：提交长音频编排**

```bash
git add src/main/long-audio-generation.ts src/main/generation.ts src/shared/types.ts tests/unit/long-audio-generation.test.ts tests/unit/generation.test.ts
git commit -m "Generate long digital human videos in segments"
```

### 任务 3：作品生命周期与用户进度

**文件：** `src/main/works.ts`、`src/renderer/AudioDigitalHumanForm.tsx`、`src/renderer/ui.ts`、`src/renderer/WorkProgressBar.tsx`、`tests/unit/works.test.ts`、`tests/unit/studio.test.tsx`

- [x] **步骤 1：编写作品删除和界面失败测试**

验证长任务只显示一个作品；超过 12 秒时显示自动分段数和最终含收尾时长；AI 润色最多使用 12 秒 H3 单段时长，用户编辑文本在所有段共用。进度区域显示“第 N/M 段”和真实总进度，不显示等待中或虚构完成。

删除作品必须删除最终文件及该作品分段目录，不删除原始音频、模特或新任务复制出的资产。

- [x] **步骤 2：运行界面与作品测试确认缺失**

运行：`npx vitest run tests/unit/works.test.ts tests/unit/studio.test.tsx --reporter=dot`

预期：FAIL，长任务缺少计划展示或分段资产未清理。

- [x] **步骤 3：实现进度与资产生命周期**

`AudioDigitalHumanForm` 使用真实音频有效时长计算段数，润色调用 `Math.min(12, duration)`，保留同一编辑文本。`readWorkExecution` / `WorkProgressBar` 从 `metadata.longAudio` 和 `metadata.progress` 读取当前段、总段数及真实总进度。

`works.ts` 仅删除该作品拥有的分段目录和最终输出，重试复制后的资产归新作品所有。原始选择文件永不随作品删除。

- [x] **步骤 4：运行回归并提交**

运行：`npx vitest run tests/unit/works.test.ts tests/unit/studio.test.tsx tests/unit/generation-result-preview.test.tsx --reporter=dot`

预期：PASS。

```bash
git add src/main/works.ts src/renderer/AudioDigitalHumanForm.tsx src/renderer/ui.ts src/renderer/WorkProgressBar.tsx tests/unit/works.test.ts tests/unit/studio.test.tsx
git commit -m "Show long audio progress and manage segment assets"
```

### 任务 4：模拟长视频、发行说明与真实验收

**文件：** `tests/e2e/long-audio.spec.ts`、`src/renderer/ReleaseNotesDialog.tsx`、`tests/unit/release-notes-dialog.test.tsx`、`tests/e2e/studio.spec.ts`、`tests/e2e/package.spec.ts`、`package.json`、`package-lock.json`

- [ ] **步骤 1：新增 36 秒完整模拟链路**

使用真实 FFmpeg 生成 36 秒测试音频，模拟三个 ComfyUI 分段输出。提交一次音频数字人任务，断言只创建一个作品、提交三个有序 prompt、展示真实分段进度，最终视频约 38 秒且只含一份原始音轨。增加 400 秒纯计划断言，验证 34 段且无总时长截断。

- [ ] **步骤 2：加入 0.6.5 发行说明并运行完整验证**

发行说明覆盖任意时长自动分段、断点续作、统一音轨和 2 秒定格。普通 E2E 与 package 测试继续读取 package.json 当前版本，并断言 0.6.5 专属内容。

运行：`npm run typecheck`

运行：`npx vitest run --exclude tests/unit/environment-wizard.test.tsx --reporter=dot`

运行：`npm run test:e2e -- tests/e2e/studio.spec.ts tests/e2e/long-audio.spec.ts`

- [ ] **步骤 3：构建 0.6.5 并验证安装包**

运行：`npm version 0.6.5 --no-git-tag-version`

运行：`npm run pack -- --config.electronDist=node_modules/electron/dist`

运行：`npm run test:e2e:package`

预期：双产物生成，全部 package 测试通过，计算 SHA-256 并写入 `release/SHA256SUMS-0.6.5.txt`。

- [ ] **步骤 4：真实 36 秒 GPU 验收与发布**

在本机现有 ComfyUI 和数字模特环境执行一次 36 秒任务，确认自动完成 3 段并合成约 38 秒，记录每段耗时、最终 ffprobe 时长、流编码、文件大小和错误日志。真实 GPU 验收成功后才创建 GitHub Release。

推送代码和 `v0.6.5` 标签，上传双产物及 SHA-256 清单，核对远端 digest。覆盖安装到 `G:\SMO-H3-Studio-Installed`，不删除用户原始音频、模特、模型或已有作品。
