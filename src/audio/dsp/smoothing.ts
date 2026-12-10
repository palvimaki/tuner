export function rms(signal: ArrayLike<number>): number {
  if (signal.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < signal.length; i += 1) {
    const value = signal[i] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum / signal.length);
}

export function toDb(value: number, floor = 1e-9): number {
  return 20 * Math.log10(Math.max(value, floor));
}

export function ema(previous: number, next: number, alpha: number): number {
  return previous + alpha * (next - previous);
}

export function medianLogHz(values: readonly number[]): number {
  const valid: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v > 0 && Number.isFinite(v)) {
      valid.push(Math.log(v));
    }
  }
  if (valid.length === 0) return 0;
  valid.sort((a, b) => a - b);
  const mid = valid.length >> 1;
  const logMedian =
    valid.length % 2 === 1 ? valid[mid] : 0.5 * (valid[mid - 1] + valid[mid]);
  return Math.exp(logMedian);
}
