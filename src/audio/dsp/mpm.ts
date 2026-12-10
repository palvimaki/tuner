export interface PitchResult {
  hz: number;
  clarity: number;
  period: number;
}

export interface NsdfCandidate {
  hz: number;
  clarity: number;
  period: number;
  peakIndex: number;
}

export interface PitchOptions {
  minHz?: number;
  maxHz?: number;
  clarityThreshold?: number;
  keyMaxRatio?: number;
}

export interface CandidateOptions extends PitchOptions {
  maxCandidates?: number;
  minPeakValue?: number;
}

export const DEFAULT_MIN_HZ = 55;
export const DEFAULT_MAX_HZ = 1600;
export const DEFAULT_CLARITY_THRESHOLD = 0.78;
export const DEFAULT_KEY_MAX_RATIO = 0.85;

interface FftPlan {
  size: number;
  bitrev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
  re: Float64Array;
  im: Float64Array;
  prefixSq: Float64Array;
  blackman: Float64Array;
  specRe: Float64Array;
  specIm: Float64Array;
  powerSpectrum: Float64Array;
}

const fftPlans = new Map<number, FftPlan>();

function getFftPlan(size: number): FftPlan {
  let plan = fftPlans.get(size);
  if (plan) return plan;

  const half = size >> 1;
  const bits = Math.round(Math.log2(size));
  const bitrev = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) {
    let x = i;
    let rev = 0;
    for (let b = 0; b < bits; b += 1) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    bitrev[i] = rev;
  }

  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let i = 0; i < half; i += 1) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }

  // Exact 3-term Blackman window (-58 dB first sidelobe, <-70 dB at 7+ bins).
  const blackman = new Float64Array(size);
  const invNm1 = size > 1 ? 1 / (size - 1) : 1;
  let winPowerSum = 0;
  for (let i = 0; i < size; i += 1) {
    const phase = 2 * Math.PI * i * invNm1;
    const w = 0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase);
    blackman[i] = w;
    winPowerSum += w * w;
  }
  // Normalize window so sum(w^2) = size (Preserves Parseval power scale).
  const norm = Math.sqrt(size / Math.max(winPowerSum, 1e-12));
  for (let i = 0; i < size; i += 1) {
    blackman[i] *= norm;
  }

  plan = {
    size,
    bitrev,
    cos,
    sin,
    re: new Float64Array(size),
    im: new Float64Array(size),
    prefixSq: new Float64Array(size + 1),
    blackman,
    specRe: new Float64Array(size),
    specIm: new Float64Array(size),
    powerSpectrum: new Float64Array(half + 1),
  };
  fftPlans.set(size, plan);
  return plan;
}

function fftInPlace(re: Float64Array, im: Float64Array, plan: FftPlan): void {
  const { size: n, bitrev, cos, sin } = plan;

  for (let i = 0; i < n; i += 1) {
    const j = bitrev[i];
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const halfLen = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      let tableIdx = 0;
      for (let j = 0; j < halfLen; j += 1) {
        const idx1 = i + j;
        const idx2 = idx1 + halfLen;
        const wr = cos[tableIdx];
        const wi = sin[tableIdx];
        const xr = re[idx2];
        const xi = im[idx2];
        const tRe = wr * xr - wi * xi;
        const tIm = wr * xi + wi * xr;
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;
        tableIdx += step;
      }
    }
  }
}

/**
 * Compute one-sided Blackman-windowed power spectrum reusing typed scratch buffers.
 * Returns a view of length fftSize/2 + 1 where sum(P[0..half]) matches mean-square signal power.
 */
export function computeBlackmanPowerSpectrum(input: ArrayLike<number>): {
  power: Float64Array;
  fftSize: number;
} {
  const n = input.length;
  let fftSize = 1;
  while (fftSize < n) fftSize <<= 1;

  const plan = getFftPlan(fftSize);
  const { blackman, powerSpectrum, cos, sin } = plan;

  let mean = 0;
  for (let i = 0; i < n; i += 1) {
    mean += input[i] ?? 0;
  }
  mean /= Math.max(1, n);

  const half = fftSize >> 1;
  if (half < 2) {
    const v = ((input[0] ?? 0) - mean) * blackman[0];
    powerSpectrum[0] = (v * v) / (fftSize * fftSize);
    return { power: powerSpectrum, fftSize };
  }

  // Real-valued FFT via half-size complex FFT (packs even samples in re, odd in im).
  const halfPlan = getFftPlan(half);
  const { specRe, specIm } = halfPlan;
  specRe.fill(0);
  specIm.fill(0);
  for (let i = 0; i < half; i += 1) {
    const eIdx = i << 1;
    const oIdx = eIdx + 1;
    if (eIdx < n) specRe[i] = ((input[eIdx] ?? 0) - mean) * blackman[eIdx];
    if (oIdx < n) specIm[i] = ((input[oIdx] ?? 0) - mean) * blackman[oIdx];
  }

  fftInPlace(specRe, specIm, halfPlan);

  const invN2 = 1 / (fftSize * fftSize);
  const z0r = specRe[0];
  const z0i = specIm[0];
  const dc = z0r + z0i;
  const nyq = z0r - z0i;
  powerSpectrum[0] = dc * dc * invN2;
  powerSpectrum[half] = nyq * nyq * invN2;

  const quarter = half >> 1;
  for (let k = 1; k < quarter; k += 1) {
    const j = half - k;
    const rk = specRe[k];
    const ik = specIm[k];
    const rj = specRe[j];
    const ij = specIm[j];

    const evenRe = 0.5 * (rk + rj);
    const evenIm = 0.5 * (ik - ij);
    const oddRe = 0.5 * (ik + ij);
    const oddIm = 0.5 * (rj - rk);

    const wr = cos[k];
    const wi = sin[k];
    const tr = wr * oddRe - wi * oddIm;
    const ti = wr * oddIm + wi * oddRe;

    const xkRe = evenRe + tr;
    const xkIm = evenIm + ti;
    powerSpectrum[k] = 2 * (xkRe * xkRe + xkIm * xkIm) * invN2;

    const xjRe = evenRe - tr;
    const xjIm = ti - evenIm;
    powerSpectrum[j] = 2 * (xjRe * xjRe + xjIm * xjIm) * invN2;
  }

  if (quarter > 0) {
    const rq = specRe[quarter];
    const iq = specIm[quarter];
    powerSpectrum[quarter] = 2 * (rq * rq + iq * iq) * invN2;
  }

  return { power: powerSpectrum, fftSize };
}

/**
 * Fixed-window Normalized Square Difference Function (NSDF), FFT-accelerated.
 * Uses a constant correlation window W = N - maxTau so longer lags have zero
 * denominator bias, with exact mean subtraction for DC removal.
 */
export function computeNsdf(
  input: ArrayLike<number>,
  maxTau?: number,
  outBuffer?: Float64Array,
): Float64Array {
  const n = input.length;
  const lagLimit = maxTau !== undefined ? Math.min(n >> 1, maxTau) : n >> 1;
  const windowLength = n - lagLimit;
  if (lagLimit <= 2 || windowLength <= 0) return new Float64Array(0);

  let fftSize = 1;
  while (fftSize < n) fftSize <<= 1;

  const plan = getFftPlan(fftSize);
  const { re, im, prefixSq } = plan;

  let mean = 0;
  for (let i = 0; i < n; i += 1) {
    mean += input[i] ?? 0;
  }
  mean /= n;

  re.fill(0);
  im.fill(0);
  prefixSq[0] = 0;
  for (let i = 0; i < n; i += 1) {
    const v = (input[i] ?? 0) - mean;
    if (i < windowLength) re[i] = v;
    im[i] = v;
    prefixSq[i + 1] = prefixSq[i] + v * v;
  }

  const e0 = prefixSq[windowLength];
  const out =
    outBuffer && outBuffer.length >= lagLimit
      ? outBuffer.subarray(0, lagLimit)
      : new Float64Array(lagLimit);
  out.fill(0);
  if (e0 <= 1e-12) return out;

  fftInPlace(re, im, plan);

  const half = fftSize >> 1;
  re[0] = re[0] * im[0];
  im[0] = 0;
  if (half > 0) {
    re[half] = re[half] * im[half];
    im[half] = 0;
  }

  for (let k = 1; k < half; k += 1) {
    const j = fftSize - k;
    const rk = re[k];
    const rj = re[j];
    const ik = im[k];
    const ij = im[j];
    const ar = 0.5 * (rk + rj);
    const ai = 0.5 * (ik - ij);
    const br = 0.5 * (ik + ij);
    const bi = 0.5 * (rj - rk);
    const pr = ar * br + ai * bi;
    const pi = ai * br - ar * bi;
    re[k] = pr;
    im[k] = pi;
    re[j] = pr;
    im[j] = -pi;
  }

  fftInPlace(re, im, plan);

  const invSize = 1 / fftSize;
  out[0] = 1;
  for (let tau = 1; tau < lagLimit; tau += 1) {
    const eTau = prefixSq[tau + windowLength] - prefixSq[tau];
    const denom = e0 + eTau;
    if (denom > 1e-12) {
      const corr = re[tau] * invSize;
      out[tau] = Math.max(-1, Math.min(1, (2 * corr) / denom));
    }
  }
  return out;
}

export function parabolicPeak(
  buffer: ArrayLike<number>,
  index: number,
): { index: number; value: number } {
  if (index <= 0 || index >= buffer.length - 1) {
    return { index, value: buffer[index] ?? 0 };
  }
  const y0 = buffer[index - 1] ?? 0;
  const y1 = buffer[index] ?? 0;
  const y2 = buffer[index + 1] ?? 0;
  const denom = y0 - 2 * y1 + y2;
  if (denom >= 0 || Math.abs(denom) < 1e-12) {
    return { index, value: y1 };
  }
  const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
  const value = y1 - 0.25 * (y0 - y2) * delta;
  return { index: index + delta, value };
}

export interface KeyPeak {
  index: number;
  value: number;
}

export function collectKeyMaxima(
  nsdf: ArrayLike<number>,
  minTau: number,
  maxTau: number,
): KeyPeak[] {
  const limit = Math.min(nsdf.length - 1, maxTau);
  let startTau = 1;
  while (startTau < limit && (nsdf[startTau] ?? 0) > 0) {
    startTau += 1;
  }
  if (startTau >= limit - 1) return [];

  const peaks: KeyPeak[] = [];
  let inPositive = false;
  let peakIdx = -1;
  let peakVal = -Infinity;

  for (let tau = startTau; tau < limit; tau += 1) {
    const v = nsdf[tau] ?? 0;
    if (v > 0) {
      if (!inPositive) {
        inPositive = true;
        peakIdx = tau;
        peakVal = v;
      } else if (v > peakVal) {
        peakVal = v;
        peakIdx = tau;
      }
    } else if (inPositive) {
      inPositive = false;
      if (peakIdx >= minTau && peakIdx < limit) {
        peaks.push({ index: peakIdx, value: peakVal });
      }
    }
  }

  if (
    inPositive &&
    peakIdx >= minTau &&
    peakIdx < limit &&
    (nsdf[peakIdx] ?? 0) >= (nsdf[peakIdx - 1] ?? 0) &&
    (nsdf[peakIdx] ?? 0) >= (nsdf[peakIdx + 1] ?? 0)
  ) {
    peaks.push({ index: peakIdx, value: peakVal });
  }

  return peaks;
}

export function pickPeak(
  nsdf: ArrayLike<number>,
  keyMaxRatio = DEFAULT_KEY_MAX_RATIO,
  minTau = 2,
  maxTau = nsdf.length - 1,
  clarityThreshold = 0,
): number {
  const peaks = collectKeyMaxima(nsdf, minTau, maxTau);
  if (peaks.length === 0) return -1;

  let maxVal = -Infinity;
  for (const peak of peaks) {
    if (peak.value > maxVal) maxVal = peak.value;
  }
  if (maxVal < clarityThreshold) return -1;

  const cutoff = maxVal * keyMaxRatio;
  const chosen = peaks.find((peak) => peak.value >= cutoff) ?? peaks[0];
  return chosen.index;
}

export function extractNsdfCandidates(
  input: ArrayLike<number>,
  sampleRate: number,
  options: CandidateOptions = {},
  nsdfScratch?: Float64Array,
): {
  nsdf: Float64Array;
  peaks: KeyPeak[];
  candidates: NsdfCandidate[];
  maxClarity: number;
} {
  const minHz = options.minHz ?? DEFAULT_MIN_HZ;
  const maxHz = options.maxHz ?? DEFAULT_MAX_HZ;
  const minPeakValue = options.minPeakValue ?? 0.55;
  const maxCandidates = options.maxCandidates ?? 6;

  const maxTau = Math.min(input.length >> 1, Math.ceil(sampleRate / minHz) + 4);
  const minTau = Math.max(2, Math.floor(sampleRate / maxHz) - 1);
  if (maxTau <= minTau + 2) {
    return { nsdf: new Float64Array(0), peaks: [], candidates: [], maxClarity: 0 };
  }

  const nsdf = computeNsdf(input, maxTau, nsdfScratch);
  if (nsdf.length === 0) {
    return { nsdf, peaks: [], candidates: [], maxClarity: 0 };
  }

  const peaks = collectKeyMaxima(nsdf, minTau, maxTau - 1);
  if (peaks.length === 0) {
    return { nsdf, peaks: [], candidates: [], maxClarity: 0 };
  }

  let maxVal = -Infinity;
  for (const peak of peaks) {
    if (peak.value > maxVal) maxVal = peak.value;
  }

  const sorted = [...peaks]
    .filter((p) => p.value >= minPeakValue)
    .sort((a, b) => b.value - a.value);

  const candidates: NsdfCandidate[] = [];
  for (const peak of sorted) {
    if (candidates.length >= maxCandidates) break;
    const refined = parabolicPeak(nsdf, peak.index);
    const period = refined.index > 0 ? refined.index : peak.index;
    const hz = period > 0 ? sampleRate / period : 0;
    if (hz < minHz || hz > maxHz) continue;
    candidates.push({
      hz,
      clarity: Math.max(0, Math.min(1, refined.value)),
      period,
      peakIndex: peak.index,
    });
  }

  return {
    nsdf,
    peaks,
    candidates,
    maxClarity: Math.max(0, Math.min(1, maxVal)),
  };
}

function refineHarmonicPeak(
  peaks: readonly KeyPeak[],
  chosen: KeyPeak,
  maxTau: number,
): KeyPeak {
  const chosenDefect = 1 - chosen.value;
  if (chosen.index < 8 || chosenDefect < 0.035) return chosen;

  let bestPeak = chosen;
  let bestDefect = chosenDefect;
  for (const mult of [2, 3]) {
    const targetTau = chosen.index * mult;
    if (targetTau >= maxTau - 1) continue;
    const tol = Math.max(2, Math.round(targetTau * 0.02));
    let localBest: KeyPeak | null = null;
    for (const peak of peaks) {
      if (Math.abs(peak.index - targetTau) <= tol) {
        if (!localBest || peak.value > localBest.value) {
          localBest = peak;
        }
      }
    }
    if (localBest) {
      const defect = 1 - localBest.value;
      if (defect < chosenDefect * 0.25 && chosenDefect - defect >= 0.035 && defect < bestDefect) {
        bestDefect = defect;
        bestPeak = localBest;
      }
    }
  }
  return bestPeak;
}

export function findPitchMpm(
  input: ArrayLike<number>,
  sampleRate: number,
  options: PitchOptions = {},
): PitchResult {
  const minHz = options.minHz ?? DEFAULT_MIN_HZ;
  const maxHz = options.maxHz ?? DEFAULT_MAX_HZ;
  const clarityThreshold = options.clarityThreshold ?? DEFAULT_CLARITY_THRESHOLD;
  const keyMaxRatio = options.keyMaxRatio ?? DEFAULT_KEY_MAX_RATIO;

  const maxTau = Math.min(input.length >> 1, Math.ceil(sampleRate / minHz) + 3);
  const minTau = Math.max(2, Math.floor(sampleRate / maxHz) - 1);
  if (maxTau <= minTau + 2) {
    return { hz: 0, clarity: 0, period: 0 };
  }

  const nsdf = computeNsdf(input, maxTau);
  if (nsdf.length === 0) {
    return { hz: 0, clarity: 0, period: 0 };
  }

  const peaks = collectKeyMaxima(nsdf, minTau, maxTau - 1);
  if (peaks.length === 0) {
    return { hz: 0, clarity: 0, period: 0 };
  }

  let maxVal = -Infinity;
  for (const peak of peaks) {
    if (peak.value > maxVal) maxVal = peak.value;
  }
  if (maxVal < clarityThreshold) {
    return { hz: 0, clarity: Math.max(0, Math.min(1, maxVal)), period: 0 };
  }

  const cutoff = maxVal * keyMaxRatio;
  const initial = peaks.find((peak) => peak.value >= cutoff) ?? peaks[0];
  const chosen = refineHarmonicPeak(peaks, initial, maxTau - 1);

  const refined = parabolicPeak(nsdf, chosen.index);
  const period = refined.index > 0 ? refined.index : chosen.index;
  const hz = period > 0 ? sampleRate / period : 0;
  const clarity = Math.max(0, Math.min(1, refined.value));
  if (hz < minHz || hz > maxHz) {
    return { hz: 0, clarity, period: 0 };
  }

  return { hz, clarity, period };
}
