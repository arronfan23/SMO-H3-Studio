// @vitest-environment node

import { describe, expect, test } from 'vitest';
import {
  createLockedBackgroundWorkflow,
  LOCKED_BACKGROUND_OUTPUT_NODE,
} from '../../src/main/locked-background';

describe('locked background video workflow', () => {
  test('composites every generated frame over one fixed background', () => {
    const workflow = createLockedBackgroundWorkflow({
      videoPath: 'G:\\output\\segment.mp4',
      backgroundImage: 'uploaded/background.png',
      outputPrefix: 'SMO-H3/work-1/locked/segment-0',
      skipFirstFrames: 144,
      frameLoadCap: 144,
    });

    expect(workflow['load-video'].inputs).toMatchObject({
      video: 'G:\\output\\segment.mp4',
      force_rate: 24,
      frame_load_cap: 144,
      skip_first_frames: 144,
    });
    expect(workflow['background-image'].inputs.image).toBe('uploaded/background.png');
    expect(workflow['background-size'].inputs).toMatchObject({
      width: ['video-info', 3],
      height: ['video-info', 4],
      crop: 'center',
    });
    expect(workflow['background-batch'].inputs).toEqual({
      image: ['background-size', 0],
      amount: ['load-video', 1],
    });
    expect(workflow['person-mask']).toMatchObject({
      class_type: 'BatchCLIPSeg',
      inputs: {
        images: ['load-video', 0],
        text: 'person',
        binary_mask: false,
        combine_mask: false,
      },
    });
    expect(workflow.composite.inputs).toEqual({
      destination: ['background-batch', 0],
      source: ['load-video', 0],
      x: 0,
      y: 0,
      resize_source: false,
      mask: ['person-mask', 0],
    });
    expect(workflow[LOCKED_BACKGROUND_OUTPUT_NODE]).toMatchObject({
      class_type: 'VHS_VideoCombine',
      inputs: {
        images: ['composite', 0],
        frame_rate: 24,
        filename_prefix: 'SMO-H3/work-1/locked/segment-0',
        save_output: true,
      },
    });
  });
});
