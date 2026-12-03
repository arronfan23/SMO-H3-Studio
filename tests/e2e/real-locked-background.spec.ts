import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { ComfyClient } from '../../src/main/comfy';
import {
  createLockedBackgroundWorkflow,
  LOCKED_BACKGROUND_OUTPUT_NODE,
} from '../../src/main/locked-background';

const execute = promisify(execFile);
const FFMPEG = process.env.SMO_FFMPEG_PATH ??
  'G:\\H3Selflift整合包\\ComfyUI_SelfLift_Spark_SM120_CUDA130\\tools\\ffmpeg\\ffmpeg.exe';
const FFPROBE = process.env.SMO_FFPROBE_PATH ?? FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const enabled = process.env.SMO_REAL_LOCKED_BACKGROUND === '1';

test.skip(!enabled, 'Requires SMO_REAL_LOCKED_BACKGROUND=1 and real ComfyUI');

test('real ComfyUI preserves the person and fixes the background', async ({}, testInfo) => {
  test.setTimeout(15 * 60_000);
  const avatar = process.env.SMO_REAL_BACKGROUND_AVATAR!;
  const outputRoot = process.env.SMO_COMFY_OUTPUT_DIRECTORY!;
  const duration = process.env.SMO_REAL_BACKGROUND_SECONDS ?? '2';
  const directory = await mkdtemp(join(tmpdir(), 'smo-real-locked-background-'));
  const comfy = new ComfyClient(
    process.env.SMO_COMFYUI_BASE_URL ?? 'http://127.0.0.1:8188',
    { completionTimeoutMs: 12 * 60_000, inactivityTimeoutMs: 12 * 60_000 },
  );
  try {
    const videoPath = join(directory, 'input.mp4');
    const backgroundPath = join(directory, `smo-locked-background-${process.pid}.png`);
    await execute(FFMPEG, [
      '-y', '-loop', '1', '-i', avatar,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=gray',
      '-t', duration, '-r', '24', '-pix_fmt', 'yuv420p', videoPath,
    ], { timeout: 60_000, windowsHide: true });
    await execute(FFMPEG, [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x20342e:s=512x512:d=1',
      '-frames:v', '1', backgroundPath,
    ], { timeout: 60_000, windowsHide: true });

    const backgroundImage = await comfy.uploadFile({ filePath: backgroundPath, kind: 'image' });
    const submission = await comfy.submit(createLockedBackgroundWorkflow({
      videoPath,
      backgroundImage,
      outputPrefix: 'SMO-H3/locked-background-real/result',
    }));
    await comfy.waitForCompletion(submission.prompt_id);
    let output;
    await expect.poll(async () => {
      const history = await comfy.history(submission.prompt_id);
      output = history.find(
        (file) => file.nodeId === LOCKED_BACKGROUND_OUTPUT_NODE && file.filename.endsWith('.mp4'),
      );
      return output;
    }, { timeout: 12 * 60_000 }).toBeDefined();
    const outputPath = join(outputRoot, output!.subfolder, output!.filename);
    expect((await stat(outputPath)).isFile()).toBe(true);

    const preserved = testInfo.outputPath('locked-background.mp4');
    await copyFile(outputPath, preserved);
    const { stdout } = await execute(FFPROBE, [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', preserved,
    ]);
    expect(Number(stdout.trim())).toBeCloseTo(Number(duration), 1);
    const firstFrame = testInfo.outputPath('first.png');
    const lastFrame = testInfo.outputPath('last.png');
    await execute(FFMPEG, ['-y', '-i', preserved, '-frames:v', '1', firstFrame]);
    await execute(FFMPEG, ['-y', '-sseof', '-0.05', '-i', preserved, '-frames:v', '1', lastFrame]);
    for (const name of ['first.png', 'last.png']) {
      const image = sharp(testInfo.outputPath(name));
      const corner = await image.extract({ left: 0, top: 0, width: 32, height: 32 }).stats();
      expect(corner.channels[0].mean).toBeGreaterThan(10);
      expect(corner.channels[0].mean).toBeLessThan(70);
      expect(corner.channels[1].mean).toBeGreaterThan(35);
      expect(corner.channels[1].mean).toBeLessThan(85);
      const person = await image.extract({ left: 128, top: 64, width: 256, height: 384 }).stats();
      expect(Math.max(...person.channels.map((channel) => channel.stdev))).toBeGreaterThan(5);
      await testInfo.attach(name, { path: testInfo.outputPath(name), contentType: 'image/png' });
    }
    await testInfo.attach('locked-background.mp4', {
      path: preserved,
      contentType: 'video/mp4',
    });
    console.log(`Locked background verification: ${preserved}`);
  } finally {
    await comfy.close();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});
