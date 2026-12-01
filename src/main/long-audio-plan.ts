export const LONG_AUDIO_SEGMENT_MS = 12_000;
export const LONG_AUDIO_FINAL_TAIL_MS = 2_000;
// The 36-second GPU acceptance produced a fully decodable 345-frame final
// segment for a 342-frame target: H3/VAE may append these three tail frames.
export const H3_DECODER_TAIL_PADDING_FRAMES = 3;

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

export function planAudio(input: {
  trimStartMs: number;
  durationMs: number;
}): LongAudioPlan {
  const { trimStartMs, durationMs } = input;
  if (!Number.isFinite(trimStartMs) || trimStartMs < 0) {
    throw new RangeError('trimStartMs must be finite and non-negative');
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new RangeError('durationMs must be finite and greater than zero');
  }

  const segmentCount = Math.ceil(durationMs / LONG_AUDIO_SEGMENT_MS);
  const segments = Array.from({ length: segmentCount }, (_, index) => {
    const offsetMs = index * LONG_AUDIO_SEGMENT_MS;
    return {
      index,
      startMs: trimStartMs + offsetMs,
      durationMs: Math.min(LONG_AUDIO_SEGMENT_MS, durationMs - offsetMs),
      tailMs:
        index === segmentCount - 1 ? LONG_AUDIO_FINAL_TAIL_MS : 0,
    };
  });

  return {
    trimStartMs,
    sourceDurationMs: durationMs,
    finalDurationMs: durationMs + LONG_AUDIO_FINAL_TAIL_MS,
    segmentCount,
    segments,
  };
}

const AUDIO_FRAME_EXPRESSION =
  'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';

export function audioFrameExpression(includeFinalTail: boolean): string {
  return `${AUDIO_FRAME_EXPRESSION}${includeFinalTail ? ' + 48' : ''}`;
}

function roundTiesToEven(value: number): number {
  const lower = Math.floor(value);
  const fraction = value - lower;
  if (fraction < 0.5) return lower;
  if (fraction > 0.5) return lower + 1;
  return lower % 2 === 0 ? lower : lower + 1;
}

export function audioSegmentFrameCount(segment: AudioSegmentPlan): number {
  const rounded = Math.max(
    5,
    roundTiesToEven((segment.durationMs / 1000) * 24),
  );
  const gridAdjustment = ((5 - (rounded % 17)) % 17 + 17) % 17;
  return rounded + gridAdjustment + (segment.tailMs > 0 ? 48 : 0);
}
