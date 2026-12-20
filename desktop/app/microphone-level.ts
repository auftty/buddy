export const MIN_DB = -60;
export const MAX_DB = -12;

export function rms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] ** 2;
  }
  return Math.sqrt(sum / samples.length);
}

export function audioLevel(samples: ArrayLike<number>): number {
  const energy = rms(samples);
  if (energy === 0) return 0;
  const db = 20 * Math.log10(energy);
  return Math.min(1, Math.max(0, (db - MIN_DB) / (MAX_DB - MIN_DB)));
}
