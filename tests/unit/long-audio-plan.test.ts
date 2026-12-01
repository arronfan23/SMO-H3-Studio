import { describe, expect, test } from 'vitest';

import {
  LONG_AUDIO_FINAL_TAIL_MS,
  LONG_AUDIO_SEGMENT_MS,
  audioFrameExpression,
  audioSegmentFrameCount,
  planAudio,
  type AudioSegmentPlan,
} from '../../src/main/long-audio-plan';

describe('planAudio', () => {
  test.each([
    { durationMs: 36_000, segmentCount: 3, lastDurationMs: 12_000 },
    { durationMs: 37_000, segmentCount: 4, lastDurationMs: 1_000 },
    { durationMs: 38_000, segmentCount: 4, lastDurationMs: 2_000 },
    { durationMs: 400_000, segmentCount: 34, lastDurationMs: 4_000 },
  ])(
    'splits $durationMs ms into $segmentCount segments',
    ({ durationMs, segmentCount, lastDurationMs }) => {
      const plan = planAudio({ trimStartMs: 0, durationMs });

      expect(plan.segmentCount).toBe(segmentCount);
      expect(plan.segments).toHaveLength(segmentCount);
      expect(plan.segments.at(-1)?.durationMs).toBe(lastDurationMs);
      expect(plan.segments[0].startMs).toBe(0);
      expect(plan.segments.at(-1)?.startMs).toBe(
        (segmentCount - 1) * LONG_AUDIO_SEGMENT_MS,
      );
      const lastSegment = plan.segments.at(-1);
      expect(
        lastSegment === undefined
          ? Number.NaN
          : lastSegment.startMs + lastSegment.durationMs,
      ).toBe(durationMs);
      expect(plan.finalDurationMs).toBe(
        durationMs + LONG_AUDIO_FINAL_TAIL_MS,
      );
    },
  );

  test('uses absolute source starts including trimStartMs', () => {
    const plan = planAudio({ trimStartMs: 1_250.5, durationMs: 36_000 });

    expect(plan.trimStartMs).toBe(1_250.5);
    expect(plan.sourceDurationMs).toBe(36_000);
    expect(plan.segments).toEqual([
      { index: 0, startMs: 1_250.5, durationMs: 12_000, tailMs: 0 },
      { index: 1, startMs: 13_250.5, durationMs: 12_000, tailMs: 0 },
      {
        index: 2,
        startMs: 25_250.5,
        durationMs: 12_000,
        tailMs: LONG_AUDIO_FINAL_TAIL_MS,
      },
    ]);
  });

  test('gives every non-final segment a full duration and no tail', () => {
    const plan = planAudio({ trimStartMs: 0, durationMs: 38_000 });

    for (const segment of plan.segments.slice(0, -1)) {
      expect(segment.durationMs).toBe(LONG_AUDIO_SEGMENT_MS);
      expect(segment.tailMs).toBe(0);
    }
    expect(plan.segments.at(-1)?.tailMs).toBe(2_000);
  });

  test('uses one segment for exactly twelve seconds', () => {
    const plan = planAudio({ trimStartMs: 50, durationMs: 12_000 });

    expect(plan.segments).toEqual([
      { index: 0, startMs: 50, durationMs: 12_000, tailMs: 2_000 },
    ]);
  });

  test('uses one segment with a final tail for short audio', () => {
    const plan = planAudio({ trimStartMs: 100, durationMs: 800 });

    expect(plan.segmentCount).toBe(1);
    expect(plan.segments[0]).toEqual({
      index: 0,
      startMs: 100,
      durationMs: 800,
      tailMs: 2_000,
    });
    expect(plan.finalDurationMs).toBe(2_800);
  });

  test('preserves fractional milliseconds', () => {
    const plan = planAudio({ trimStartMs: 10.125, durationMs: 12_000.25 });

    expect(plan.sourceDurationMs).toBe(12_000.25);
    expect(plan.finalDurationMs).toBe(14_000.25);
    expect(plan.segments).toEqual([
      { index: 0, startMs: 10.125, durationMs: 12_000, tailMs: 0 },
      {
        index: 1,
        startMs: 12_010.125,
        durationMs: 0.25,
        tailMs: 2_000,
      },
    ]);
  });

  test.each([
    { trimStartMs: -0.01, durationMs: 1_000 },
    { trimStartMs: Number.NaN, durationMs: 1_000 },
    { trimStartMs: Number.POSITIVE_INFINITY, durationMs: 1_000 },
    { trimStartMs: 0, durationMs: 0 },
    { trimStartMs: 0, durationMs: -1 },
    { trimStartMs: 0, durationMs: Number.NaN },
    { trimStartMs: 0, durationMs: Number.POSITIVE_INFINITY },
    { trimStartMs: 0, durationMs: Number.NEGATIVE_INFINITY },
  ])('rejects invalid timing input %j', ({ trimStartMs, durationMs }) => {
    expect(() => planAudio({ trimStartMs, durationMs })).toThrow(
      /finite|non-negative|greater than zero/i,
    );
  });
});

describe('audioFrameExpression', () => {
  const baseExpression =
    'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';

  test('matches the audio workflow expression without a tail', () => {
    expect(audioFrameExpression(false)).toBe(baseExpression);
  });

  test('appends 48 frames only for the final segment', () => {
    expect(audioFrameExpression(true)).toBe(`${baseExpression} + 48`);
  });

  test('computes the H3 17k+5 frame grid and final tail', () => {
    const plan = planAudio({ trimStartMs: 0, durationMs: 36_000 });

    expect(plan.segments.map((segment) => audioSegmentFrameCount(segment))).toEqual([
      294,
      294,
      342,
    ]);
    expect(audioSegmentFrameCount({
      index: 0,
      startMs: 0,
      durationMs: 4_000,
      tailMs: 0,
    } satisfies AudioSegmentPlan)).toBe(107);
  });

  test('uses Python ties-to-even rounding before the grid and final tail', () => {
    const frameCount = (frames: number, tailMs = 0): number =>
      audioSegmentFrameCount({
        index: 0,
        startMs: 0,
        durationMs: (frames / 24) * 1000,
        tailMs,
      });

    expect(frameCount(22.5)).toBe(22);
    // 23.5 rounds to even 24, then advances to the next 17k+5 frame.
    expect(frameCount(23.5)).toBe(39);
    expect(frameCount(22.5, LONG_AUDIO_FINAL_TAIL_MS)).toBe(70);
  });
});
