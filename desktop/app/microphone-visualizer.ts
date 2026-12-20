import { audioLevel } from './microphone-level.ts';

export type MeterFrame = { samples: number[]; level: number };

export function downsample(samples: ArrayLike<number>, size = 48): number[] {
  if (samples.length === 0) return new Array<number>(size).fill(0);
  return Array.from({ length: size }, (_, index) => {
    const start = Math.floor(index * samples.length / size);
    const end = Math.max(start + 1, Math.floor((index + 1) * samples.length / size));
    let peak = 0;
    for (let cursor = start; cursor < end && cursor < samples.length; cursor += 1) {
      if (Math.abs(samples[cursor]) > Math.abs(peak)) peak = samples[cursor];
    }
    return Math.max(-1, Math.min(1, peak));
  });
}

export function smoothLevel(current: number, next: number): number {
  return current + (next - current) * (next > current ? 0.45 : 0.12);
}

export function appendFrame(history: MeterFrame[], samples: ArrayLike<number>, maxFrames = 90): MeterFrame[] {
  history.push({ samples: downsample(samples), level: audioLevel(samples) });
  if (history.length > maxFrames) history.splice(0, history.length - maxFrames);
  return history;
}

export function drawMeter(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  history: MeterFrame[],
  level: number,
  opacity = 1,
): void {
  context.clearRect(0, 0, width, height);
  if (history.length === 0 || opacity <= 0) return;
  const center = height / 2;
  const traces = [0, 1, 2, 3];

  traces.forEach((trailIndex) => {
    const isCurrent = trailIndex === 0;
    const trace = history.slice(0, history.length - trailIndex);
    if (trace.length === 0) return;
    const xStep = width / 89;
    const xOffset = width - (trace.length - 1) * xStep;
    context.beginPath();
    trace.forEach((frame, index) => {
      const peak = frame.samples.reduce((value, sample) => Math.abs(sample) > Math.abs(value) ? sample : value, 0);
      const x = xOffset + index * xStep;
      const y = center - peak * center * 0.85;
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.strokeStyle = `rgba(62, 91, 75, ${opacity * (isCurrent ? 0.95 : (4 - trailIndex) * 0.06)})`;
    context.lineWidth = isCurrent ? 2.2 : 1.2;
    context.shadowColor = `rgba(98, 145, 113, ${level * opacity})`;
    context.shadowBlur = isCurrent ? level * 24 : 0;
    context.stroke();
  });
  context.shadowBlur = 0;
}
