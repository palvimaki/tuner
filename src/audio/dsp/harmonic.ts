import type { AnalysisStatus, AnalysisTarget, PitchCandidate } from "../frame-protocol";
import {
  computeBlackmanPowerSpectrum,
  extractNsdfCandidates,
  parabolicPeak,
  type KeyPeak,
} from "./mpm";

export const ACQUIRE_SNR_DB = 10;
export const HOLD_SNR_DB = 7;
export const MIXED_RESIDUAL_RATIO = 0.28;
export const MIN_VOICED_CLARITY = 0.78;
export const MIN_SUBHARMONIC_CLARITY = 0.72;
export const MIN_RMS_DB = -58;

const MAINS_FREQS_50 = [50, 100, 150] as const;
const MAINS_FREQS_60 = [60, 120, 180] as const;
const DEFAULT_BIN_FLOOR = 1e-10; // ~ -100 dBFS per bin baseline
const BLACKMAN_SIDELOBE_GUARD = 5e-6; // -53 dB below signal total power (Blackman sidelobe < -65 dB at 7+ bins)
const MAX_HARMONIC_HZ = 2600;

let cachedHannWindow: Float64Array = new Float64Array(0);
let cachedHannSignal: Float64Array = new Float64Array(0);

function getHannWindowedSignal(signal: Float32Array): Float64Array {
  const length = signal.length;
  if (cachedHannWindow.length !== length) {
    cachedHannWindow = new Float64Array(length);
    cachedHannSignal = new Float64Array(length);
    const invNm1 = length > 1 ? 1 / (length - 1) : 1;
    for (let i = 0; i < length; i += 1) {
      cachedHannWindow[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i * invNm1);
    }
  }
  for (let i = 0; i < length; i += 1) {
    cachedHannSignal[i] = signal[i] * cachedHannWindow[i];
  }
  return cachedHannSignal;
}

function goertzelTripletPower(
  windowed: Float64Array,
  sampleRate: number,
  f0: number,
  f1: number,
  f2: number,
): [number, number, number] {
  const n = windowed.length;
  const twoPiOverFs = (2 * Math.PI) / sampleRate;
  const c0 = 2 * Math.cos(twoPiOverFs * f0);
  const c1 = 2 * Math.cos(twoPiOverFs * f1);
  const c2 = 2 * Math.cos(twoPiOverFs * f2);
  let s10 = 0;
  let s20 = 0;
  let s11 = 0;
  let s21 = 0;
  let s12 = 0;
  let s22 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = windowed[i];
    const t0 = x + c0 * s10 - s20;
    s20 = s10;
    s10 = t0;
    const t1 = x + c1 * s11 - s21;
    s21 = s11;
    s11 = t1;
    const t2 = x + c2 * s12 - s22;
    s22 = s12;
    s12 = t2;
  }
  return [
    s10 * s10 + s20 * s20 - c0 * s10 * s20,
    s11 * s11 + s21 * s21 - c1 * s11 * s21,
    s12 * s12 + s22 * s22 - c2 * s12 * s22,
  ];
}

function refineFrequencyWithHannHarmonics(
  signal: Float32Array,
  sampleRate: number,
  nsdfHz: number,
  harmonicPowers: readonly number[],
  harmonicSnrDbs: readonly number[],
  currentB: number,
  needBEstimate: boolean,
): { hz: number; estimatedB: number | null } {
  // Isolate individual harmonics with a narrow Hann mainlobe (first null at 2*Fs/N = 23.4 Hz)
  // so adjacent-string sympathetic bleed cannot pull the time-domain NSDF autocorrelation slope.
  const windowed = getHannWindowedSignal(signal);
  const items: Array<{ k: number; est: number; weight: number }> = [];
  const maxK = Math.min(needBEstimate ? 5 : 4, harmonicPowers.length);
  let maxPower = 0;
  for (let idx = 0; idx < maxK; idx += 1) {
    if (harmonicPowers[idx] > maxPower) maxPower = harmonicPowers[idx];
  }
  const minHarmonicPower = maxPower * 0.03;
  const strongThreshold = maxPower * 0.12;
  let strongLowCount = 0;

  for (let idx = 0; idx < maxK; idx += 1) {
    if (!needBEstimate && idx >= 3 && strongLowCount >= 2) break;
    if (harmonicSnrDbs[idx] < 14 || harmonicPowers[idx] < minHarmonicPower) continue;
    const k = idx + 1;
    const f0 = k * nsdfHz;
    if (f0 >= sampleRate * 0.4) break;
    const df = Math.max(1.2, f0 * 0.01);
    const [p0, p1, p2] = goertzelTripletPower(windowed, sampleRate, f0 - df, f0, f0 + df);
    if (p0 <= 0 || p1 <= 0 || p2 <= 0) continue;
    const y0 = Math.log(p0);
    const y1 = Math.log(p1);
    const y2 = Math.log(p2);
    const denom = y0 - 2 * y1 + y2;
    if (denom >= -1e-9) continue;
    const delta = Math.max(-1.0, Math.min(1.0, (0.5 * (y0 - y2)) / denom));
    const fk = f0 + delta * df;
    const estF0 = fk / k;
    if (centsAbs(estF0, nsdfHz) <= 18) {
      const snrCap = Math.min(400, 10 ** (harmonicSnrDbs[idx] / 10));
      items.push({ k, est: estF0, weight: harmonicPowers[idx] * k * Math.sqrt(snrCap) });
      if (k <= 3 && harmonicPowers[idx] >= strongThreshold) {
        strongLowCount += 1;
      }
    }
  }

  if (items.length === 0) return { hz: nsdfHz, estimatedB: null };

  // Estimate string stiffness B smoothly from >= 3 clean harmonics when well-conditioned.
  let estimatedB: number | null = null;
  if (needBEstimate && items.length >= 3) {
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (const item of items) {
      const x = item.k * item.k;
      const y = item.est * item.est;
      const w = Math.sqrt(item.weight);
      sw += w;
      sx += w * x;
      sy += w * y;
      sxx += w * x * x;
      sxy += w * x * y;
    }
    const denom = sw * sxx - sx * sx;
    if (Math.abs(denom) > 1e-12) {
      const rawC1 = (sw * sxy - sx * sy) / denom;
      const rawC0 = (sy - rawC1 * sx) / sw;
      if (rawC0 > 0) {
        const bClamped = Math.max(0, Math.min(0.00045, rawC1 / rawC0));
        let c0Num = 0;
        for (const item of items) {
          const w = Math.sqrt(item.weight);
          c0Num += (w * item.est * item.est) / (1 + bClamped * item.k * item.k);
        }
        const c0 = c0Num / sw;
        const c1 = bClamped * c0;
        let errSqSum = 0;
        for (const item of items) {
          const predEst = Math.sqrt(c0 + c1 * item.k * item.k);
          const errC = 1200 * Math.log2(item.est / predEst);
          errSqSum += errC * errC;
        }
        if (Math.sqrt(errSqSum / items.length) <= 0.9) {
          estimatedB = bClamped;
        }
      }
    }
  }

  // 1-parameter fundamental estimate using smoothed string stiffness B (zero leverage jitter!).
  const useB = currentB;
  // Use maxPower * 0.03 for B estimation, and only strong harmonics (>= 12% of max power)
  // for the 1-parameter fundamental average so HPF-attenuated noisy fundamentals do not add jitter.
  const strongLow3 = items.filter((item) => item.k <= 3 && item.weight > 0 && harmonicPowers[item.k - 1] >= strongThreshold);
  const low3 = strongLow3.length >= 2 ? strongLow3 : items.filter((item) => item.k <= 3);
  const selected = low3.length >= 2 ? low3 : items.filter((item) => item.k <= 4);
  const pool = (selected.length > 0 ? selected : items).map((item) => {
    const stretch = Math.sqrt((1 + useB * item.k * item.k) / (1 + useB));
    return { est: item.est / stretch, weight: item.weight };
  });
  const sortedEsts = pool.map((x) => x.est).sort((a, b) => a - b);
  const mid = sortedEsts.length >> 1;
  const med =
    sortedEsts.length % 2 === 1
      ? sortedEsts[mid]
      : 0.5 * (sortedEsts[mid - 1] + sortedEsts[mid]);

  let num = 0;
  let den = 0;
  for (const item of pool) {
    if (centsAbs(item.est, med) <= 2.0) {
      num += item.est * item.weight;
      den += item.weight;
    }
  }
  return { hz: den > 0 ? num / den : med, estimatedB };
}

export class AmbientNoiseTracker {
  private binFloor: Float64Array = new Float64Array(0);
  private broadbandPower = 1e-8; // -80 dBFS
  private idleFrames = 0;

  ensureSize(numBins: number): void {
    if (this.binFloor.length !== numBins) {
      this.binFloor = new Float64Array(numBins);
      this.binFloor.fill(DEFAULT_BIN_FLOOR);
      this.broadbandPower = 1e-8;
      this.idleFrames = 0;
    }
  }

  reset(): void {
    this.binFloor.fill(DEFAULT_BIN_FLOOR);
    this.broadbandPower = 1e-8;
    this.idleFrames = 0;
  }

  getBinFloor(): Float64Array {
    return this.binFloor;
  }

  getNoiseFloorDb(): number {
    return 10 * Math.log10(Math.max(this.broadbandPower, 1e-12));
  }

  updateIdle(power: Float64Array, totalPower: number): void {
    this.ensureSize(power.length);
    if (this.idleFrames === 0) {
      for (let i = 0; i < power.length; i += 1) {
        this.binFloor[i] = Math.max(DEFAULT_BIN_FLOOR, power[i]);
      }
      this.broadbandPower = Math.max(1e-10, totalPower);
      this.idleFrames = 1;
      return;
    }

    const riseAlpha = this.idleFrames < 6 ? 0.3 : 0.1;
    const fallAlpha = 0.18;
    for (let i = 0; i < power.length; i += 1) {
      const p = Math.max(DEFAULT_BIN_FLOOR, power[i]);
      const cur = this.binFloor[i];
      const alpha = p > cur ? riseAlpha : fallAlpha;
      this.binFloor[i] = cur + alpha * (p - cur);
    }
    const bbAlpha = totalPower > this.broadbandPower ? riseAlpha : fallAlpha;
    this.broadbandPower += bbAlpha * (Math.max(1e-10, totalPower) - this.broadbandPower);
    this.idleFrames += 1;
  }
}

export interface HarmonicAnalysisOptions {
  minHz: number;
  maxHz: number;
  targets?: readonly AnalysisTarget[];
  manualTargetHz?: number | null;
  chromatic?: boolean;
  isTracking: boolean;
  hadRecentOnset: boolean;
  rmsDb: number;
}

export interface HarmonicAnalysisResult {
  hz: number;
  candidateHz: number | null;
  clarity: number;
  snrDb: number;
  noiseFloorDb: number;
  status: AnalysisStatus;
  rejectionReason: string | null;
  voiced: boolean;
  candidates: PitchCandidate[];
  updateNoiseFloor: boolean;
  powerSpectrum: Float64Array;
  totalBandPower: number;
}

interface EvaluatedCandidate {
  hz: number;
  refinedHz: number;
  clarity: number;
  period: number;
  explainedPower: number;
  harmonicNoisePower: number;
  harmonicSnrDb: number;
  residualRatio: number;
  activeHarmonicCount: number;
  harmonicPowers: number[];
  harmonicSnrDbs: number[];
  harmonicPeakHz: number[];
  harmonicIsPeak: boolean[];
  score: number;
}

function centsAbs(a: number, b: number): number {
  return Math.abs(1200 * Math.log2(a / b));
}

function nearestTargetDistanceCents(hz: number, targets?: readonly AnalysisTarget[]): number {
  if (!targets || targets.length === 0) return Infinity;
  let best = Infinity;
  for (const t of targets) {
    const d = centsAbs(hz, t.hz);
    if (d < best) best = d;
  }
  return best;
}

function localNoiseFloor(
  power: Float64Array,
  centerBin: number,
  f0Bins: number,
  maxBin: number,
): number {
  // When harmonics are spaced < 5.5 bins (low bass < 65 Hz), Blackman mainlobes touch;
  // do not mistake neighboring harmonic skirts for a broadband noise floor.
  if (f0Bins < 5.5) return DEFAULT_BIN_FLOOR;

  // Sample non-harmonic inter-peak bins around centerBin to guard cold-start noise.
  const samples: number[] = [];
  const span = Math.max(6, Math.ceil(f0Bins * 0.7));
  const lo = Math.max(2, Math.floor(centerBin - span));
  const hi = Math.min(maxBin, Math.ceil(centerBin + span));
  for (let b = lo; b <= hi; b += 1) {
    if (Math.abs(b - centerBin) <= 2) continue;
    const nearestK = Math.round(b / f0Bins);
    if (nearestK >= 1 && Math.abs(b - nearestK * f0Bins) <= 2.1) continue;
    samples.push(power[b]);
  }
  if (samples.length === 0) return DEFAULT_BIN_FLOOR;
  samples.sort((a, b) => a - b);
  return Math.max(DEFAULT_BIN_FLOOR, samples[samples.length >> 1]);
}

function measureBand(
  power: Float64Array,
  binFloor: Float64Array,
  freqHz: number,
  df: number,
  f0Bins: number,
  maxBin: number,
): {
  bandPower: number;
  noisePower: number;
  snrDb: number;
  peakHz: number;
  peakBin: number;
  isLocalPeak: boolean;
} {
  const exactBin = freqHz / df;
  const center = Math.round(exactBin);
  const searchLo = Math.max(1, center - 1);
  const searchHi = Math.min(maxBin, center + 1);

  let peakBin = center;
  let peakPower = -1;
  for (let b = searchLo; b <= searchHi; b += 1) {
    const p = power[b];
    if (p > peakPower) {
      peakPower = p;
      peakBin = b;
    }
  }

  // Verify whether this bin is a genuine local spectral maximum (not a neighboring harmonic's skirt).
  const leftP = peakBin > 0 ? power[peakBin - 1] : 0;
  const rightP = peakBin < maxBin ? power[peakBin + 1] : 0;
  const isLocalPeak = peakPower > 0 && peakPower >= leftP && peakPower >= rightP;

  // Sum 3-bin core around peakBin (captures >96% of Blackman mainlobe without overlapping adjacent harmonics).
  const lo = Math.max(1, peakBin - 1);
  const hi = Math.min(maxBin, peakBin + 1);
  let bandPower = 0;
  let ambientNoise = 0;
  for (let b = lo; b <= hi; b += 1) {
    bandPower += power[b];
    ambientNoise += binFloor[b];
  }

  const localPerBin = localNoiseFloor(power, peakBin, f0Bins, maxBin);
  const binCount = hi - lo + 1;
  const localBandNoise = localPerBin * 1.44 * binCount;
  const noisePower = Math.max(ambientNoise, localBandNoise, DEFAULT_BIN_FLOOR * binCount);
  const excess = Math.max(0, bandPower - noisePower);
  const snrDb = excess > 0 ? 10 * Math.log10(excess / noisePower) : -30;

  let peakHz = peakBin * df;
  if (isLocalPeak && peakBin > 1 && peakBin < maxBin && leftP > 0 && rightP > 0) {
    const l0 = Math.log(leftP);
    const l1 = Math.log(peakPower);
    const l2 = Math.log(rightP);
    const denom = l0 - 2 * l1 + l2;
    if (denom < -1e-12) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (l0 - l2)) / denom));
      peakHz = (peakBin + delta) * df;
    }
  }

  return { bandPower, noisePower, snrDb, peakHz, peakBin, isLocalPeak };
}

function isColdStationaryMainsHum(
  power: Float64Array,
  df: number,
  rmsDb: number,
  hadRecentOnset: boolean,
): boolean {
  if (hadRecentOnset || rmsDb > -26) return false;
  const maxBin = Math.min(power.length - 1, Math.ceil(MAX_HARMONIC_HZ / df));
  const minBin = Math.max(1, Math.floor(38 / df));

  let totalPower = 0;
  let peakBin = minBin;
  let peakPower = 0;
  for (let b = minBin; b <= maxBin; b += 1) {
    const p = power[b];
    totalPower += p;
    if (p > peakPower) {
      peakPower = p;
      peakBin = b;
    }
  }
  if (totalPower <= 1e-12) return false;

  // Interpolate dominant spectral peak frequency with sub-Hz precision.
  let domHz = peakBin * df;
  if (peakBin > 1 && peakBin < maxBin) {
    const p0 = power[peakBin - 1];
    const p1 = power[peakBin];
    const p2 = power[peakBin + 1];
    if (p0 > 0 && p1 > 0 && p2 > 0 && p1 >= p0 && p1 >= p2) {
      const l0 = Math.log(p0);
      const l1 = Math.log(p1);
      const l2 = Math.log(p2);
      const denom = l0 - 2 * l1 + l2;
      if (denom < -1e-12) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (l0 - l2)) / denom));
        domHz = (peakBin + delta) * df;
      }
    }
  }

  const checkFamily = (freqs: readonly number[]): boolean => {
    // Dominant line must sit tightly (+/-1.5 Hz) on a mains frequency (never G2=98 Hz or A2=110 Hz).
    const onMainsPeak = freqs.some((f) => Math.abs(domHz - f) <= 1.5);
    if (!onMainsPeak) return false;

    let mainsPower = 0;
    let baseMainsPower = 0;
    const countedBins = new Uint8Array(maxBin + 1);
    for (let idx = 0; idx < freqs.length; idx += 1) {
      const f = freqs[idx];
      const center = Math.round(f / df);
      const lo = Math.max(minBin, center - 2);
      const hi = Math.min(maxBin, center + 2);
      for (let b = lo; b <= hi; b += 1) {
        if (!countedBins[b]) {
          countedBins[b] = 1;
          mainsPower += power[b];
          // Require fundamental (50/60 Hz) or 2nd harmonic (100/120 Hz) mains presence
          // so a quiet guitar D3 near 150 Hz without 50/100 Hz hum is never suppressed.
          if (idx < 2) {
            baseMainsPower += power[b];
          }
        }
      }
    }
    return mainsPower / totalPower >= 0.88 && baseMainsPower / Math.max(mainsPower, 1e-14) >= 0.1;
  };

  return checkFamily(MAINS_FREQS_50) || checkFamily(MAINS_FREQS_60);
}

function snapSubharmonicToNsdf(
  targetHz: number,
  sampleRate: number,
  nsdf: Float64Array,
  peaks: readonly KeyPeak[],
): { hz: number; clarity: number; period: number } | null {
  const targetTau = sampleRate / targetHz;
  if (targetTau >= nsdf.length - 2 || targetTau < 2) return null;
  const tol = Math.max(3, Math.round(targetTau * 0.03));

  let bestPeak: KeyPeak | null = null;
  for (const peak of peaks) {
    if (Math.abs(peak.index - targetTau) <= tol) {
      if (!bestPeak || peak.value > bestPeak.value) {
        bestPeak = peak;
      }
    }
  }

  if (bestPeak) {
    const refined = parabolicPeak(nsdf, bestPeak.index);
    const period = refined.index > 0 ? refined.index : bestPeak.index;
    return {
      hz: sampleRate / period,
      clarity: Math.max(0, Math.min(1, refined.value)),
      period,
    };
  }

  // Fallback: directly inspect NSDF around targetTau.
  const idx = Math.round(targetTau);
  let bestIdx = idx;
  let bestVal = -Infinity;
  const lo = Math.max(2, idx - 2);
  const hi = Math.min(nsdf.length - 2, idx + 2);
  for (let i = lo; i <= hi; i += 1) {
    if (nsdf[i] > bestVal) {
      bestVal = nsdf[i];
      bestIdx = i;
    }
  }
  if (bestVal < MIN_SUBHARMONIC_CLARITY) return null;
  const refined = parabolicPeak(nsdf, bestIdx);
  const period = refined.index > 0 ? refined.index : bestIdx;
  return {
    hz: sampleRate / period,
    clarity: Math.max(0, Math.min(1, refined.value)),
    period,
  };
}

function evaluateCandidate(
  hz: number,
  clarity: number,
  period: number,
  power: Float64Array,
  binFloor: Float64Array,
  df: number,
  totalBandPower: number,
  explainedMask: Uint8Array,
): EvaluatedCandidate {
  const maxBin = Math.min(power.length - 1, Math.ceil(MAX_HARMONIC_HZ / df));
  const minBin = Math.max(1, Math.floor(50 / df));
  const f0Bins = hz / df;
  const maxK = Math.min(10, Math.floor(MAX_HARMONIC_HZ / hz));

  explainedMask.fill(0, 0, maxBin + 1);

  let explainedPower = 0;
  let harmonicNoisePower = 0;
  let activeHarmonicCount = 0;
  const harmonicPowers: number[] = [];
  const harmonicSnrDbs: number[] = [];
  const harmonicPeakHz: number[] = [];
  const harmonicIsPeak: boolean[] = [];

  for (let k = 1; k <= maxK; k += 1) {
    const fk = hz * k;
    const m = measureBand(power, binFloor, fk, df, f0Bins, maxBin);
    const excess = Math.max(0, m.bandPower - m.noisePower);
    harmonicPowers.push(excess);
    harmonicSnrDbs.push(m.snrDb);
    harmonicPeakHz.push(m.peakHz);
    harmonicIsPeak.push(m.isLocalPeak && centsAbs(m.peakHz, fk) <= 45);

    const center = Math.round(fk / df);
    const maskHalf = f0Bins < 10 ? 1 : 2;
    const lo = Math.max(minBin, center - maskHalf);
    const hi = Math.min(maxBin, center + maskHalf);
    for (let b = lo; b <= hi; b += 1) {
      explainedMask[b] = 1;
    }

    if (m.snrDb >= 4 && excess > totalBandPower * BLACKMAN_SIDELOBE_GUARD) {
      explainedPower += excess;
      harmonicNoisePower += m.noisePower;
      activeHarmonicCount += 1;
    }
  }

  // Compute unexplained tonal excess power (for sympathetic bleed and two-string mixed detection).
  // Only count genuine local spectral peaks (not Blackman mainlobe skirts of explained harmonics)
  // that stand cleanly above the ambient noise floor.
  let residualPower = 0;
  const tonalThreshold = Math.max(totalBandPower * 0.002, 1e-11);
  for (let b = minBin; b <= maxBin; b += 1) {
    if (explainedMask[b]) continue;
    const p = power[b];
    if (p <= tonalThreshold) continue;
    if (p <= binFloor[b] * 8) continue;
    const leftP = b > 0 ? power[b - 1] : 0;
    const rightP = b < maxBin ? power[b + 1] : 0;
    if (p >= leftP && p >= rightP) {
      // Include peak bin and immediate neighbors for full tonal peak energy.
      const peakEnergy =
        p +
        (b > minBin && !explainedMask[b - 1] ? leftP : 0) +
        (b < maxBin && !explainedMask[b + 1] ? rightP : 0);
      residualPower += Math.max(0, peakEnergy - binFloor[b] * 3);
    }
  }

  const harmonicSnrDb =
    explainedPower > 0
      ? 10 * Math.log10(explainedPower / Math.max(harmonicNoisePower, 1e-14))
      : -30;
  const residualRatio = residualPower / Math.max(explainedPower, 1e-14);
  const refinedHz = hz;
  const score = clarity * (1 - Math.min(0.6, residualRatio)) * (explainedPower / Math.max(totalBandPower, 1e-14));

  return {
    hz,
    refinedHz,
    clarity,
    period,
    explainedPower,
    harmonicNoisePower,
    harmonicSnrDb,
    residualRatio,
    activeHarmonicCount,
    harmonicPowers,
    harmonicSnrDbs,
    harmonicPeakHz,
    harmonicIsPeak,
    score,
  };
}

export class HarmonicPitchAnalyzer {
  private readonly noiseTracker = new AmbientNoiseTracker();
  private nsdfScratch: Float64Array = new Float64Array(0);
  private explainedMask: Uint8Array = new Uint8Array(0);
  private smoothedB = 0;
  private bSum = 0;
  private bCount = 0;
  private lastTrackedHz = 0;

  reset(): void {
    this.noiseTracker.reset();
    this.smoothedB = 0;
    this.bSum = 0;
    this.bCount = 0;
    this.lastTrackedHz = 0;
  }

  getNoiseFloorDb(): number {
    return this.noiseTracker.getNoiseFloorDb();
  }

  analyze(
    signal: Float32Array,
    sampleRate: number,
    options: HarmonicAnalysisOptions,
  ): HarmonicAnalysisResult {
    const { power, fftSize } = computeBlackmanPowerSpectrum(signal);
    const df = sampleRate / fftSize;
    this.noiseTracker.ensureSize(power.length);
    if (this.explainedMask.length < power.length) {
      this.explainedMask = new Uint8Array(power.length);
    }

    const minBin = Math.max(1, Math.floor(Math.min(50, options.minHz * 0.85) / df));
    const maxBin = Math.min(power.length - 1, Math.ceil(MAX_HARMONIC_HZ / df));
    let totalBandPower = 0;
    for (let b = minBin; b <= maxBin; b += 1) {
      totalBandPower += power[b];
    }

    const makeRejected = (
      status: AnalysisStatus,
      reason: string,
      clarity = 0,
      snrDb = -30,
      candidateHz: number | null = null,
      candidates: PitchCandidate[] = [],
      updateNoiseFloor = false,
    ): HarmonicAnalysisResult => {
      if (updateNoiseFloor) {
        this.noiseTracker.updateIdle(power, totalBandPower);
      }
      this.smoothedB = 0;
      this.bSum = 0;
      this.bCount = 0;
      this.lastTrackedHz = 0;
      return {
        hz: 0,
        candidateHz,
        clarity,
        snrDb,
        noiseFloorDb: this.noiseTracker.getNoiseFloorDb(),
        status,
        rejectionReason: reason,
        voiced: false,
        candidates,
        updateNoiseFloor,
        powerSpectrum: power,
        totalBandPower,
      };
    };

    if (options.rmsDb < MIN_RMS_DB || totalBandPower <= 1e-12) {
      return makeRejected("unvoiced", "below_rms_floor", 0, -30, null, [], true);
    }

    // Explicitly reject cold stationary 50/100 Hz or 60/120 Hz mains hum and absorb into floor.
    if (isColdStationaryMainsHum(power, df, options.rmsDb, options.hadRecentOnset)) {
      return makeRejected("low_snr", "mains_hum", 0, 0, null, [], true);
    }

    const maxTau = Math.min(signal.length >> 1, Math.ceil(sampleRate / options.minHz) + 4);
    if (this.nsdfScratch.length < maxTau) {
      this.nsdfScratch = new Float64Array(maxTau);
    }

    const { nsdf, peaks, candidates: nsdfCandidates, maxClarity } = extractNsdfCandidates(
      signal,
      sampleRate,
      {
        minHz: options.minHz,
        maxHz: options.maxHz,
        maxCandidates: 6,
        minPeakValue: 0.55,
      },
      this.nsdfScratch,
    );

    if (nsdfCandidates.length === 0 || maxClarity < MIN_VOICED_CLARITY) {
      // If two strings are ringing together, NSDF clarity drops below 0.78 while
      // strong unexplained tonal peaks remain in the spectrum. Report explicit "mixed".
      if (options.rmsDb >= -42) {
        const specMaxBin = Math.min(maxBin, Math.ceil(1200 / df));
        let domBin = minBin;
        let domPower = 0;
        for (let b = minBin; b <= specMaxBin; b += 1) {
          if (power[b] > domPower) {
            domPower = power[b];
            domBin = b;
          }
        }
        const domHz = domBin * df;
        const probeHz =
          nsdfCandidates.length > 0
            ? nsdfCandidates[0].hz
            : domHz >= options.minHz && domHz <= options.maxHz
              ? domHz
              : 0;
        if (probeHz > 0) {
          const probe = evaluateCandidate(
            probeHz,
            maxClarity,
            sampleRate / probeHz,
            power,
            this.noiseTracker.getBinFloor(),
            df,
            totalBandPower,
            this.explainedMask,
          );
          if (probe.harmonicSnrDb >= ACQUIRE_SNR_DB && probe.residualRatio > MIXED_RESIDUAL_RATIO) {
            return makeRejected(
              "mixed",
              "polyphonic_low_clarity_residual",
              maxClarity,
              probe.harmonicSnrDb,
              probe.hz,
              [],
              false,
            );
          }
        }
      }
      return makeRejected("unvoiced", "low_clarity", maxClarity, -10, null, [], maxClarity < 0.65);
    }

    // Build deduplicated candidate list: top 3 NSDF peaks + subharmonic divisors f/2, f/3, f/4.
    const rawPool: Array<{ hz: number; clarity: number; period: number }> = [];
    const addToPool = (item: { hz: number; clarity: number; period: number }): void => {
      if (item.hz < options.minHz || item.hz > options.maxHz) return;
      for (let i = 0; i < rawPool.length; i += 1) {
        if (centsAbs(rawPool[i].hz, item.hz) < 15) {
          if (item.clarity > rawPool[i].clarity) {
            rawPool[i] = item;
          }
          return;
        }
      }
      rawPool.push(item);
    };

    // Include first key-maximum above cutoff (standard MPM anchor) plus top 3 NSDF peaks.
    const cutoff = maxClarity * 0.85;
    const firstKeyPeak = peaks.find((p) => p.value >= cutoff);
    if (firstKeyPeak) {
      const refined = parabolicPeak(nsdf, firstKeyPeak.index);
      const period = refined.index > 0 ? refined.index : firstKeyPeak.index;
      const hz = sampleRate / period;
      addToPool({ hz, clarity: Math.max(0, Math.min(1, refined.value)), period });
    }

    const topSeeds = nsdfCandidates.slice(0, 3);
    for (const c of topSeeds) {
      addToPool({ hz: c.hz, clarity: c.clarity, period: c.period });
    }

    const seedsSnapshot = [...rawPool];
    for (const seed of seedsSnapshot) {
      for (const div of [2, 3, 4]) {
        const subHz = seed.hz / div;
        if (subHz < options.minHz) continue;
        const snapped = snapSubharmonicToNsdf(subHz, sampleRate, nsdf, peaks);
        if (snapped && snapped.clarity >= MIN_SUBHARMONIC_CLARITY) {
          addToPool(snapped);
        }
      }
    }

    const binFloor = this.noiseTracker.getBinFloor();
    const evaluated = rawPool.map((item) =>
      evaluateCandidate(
        item.hz,
        item.clarity,
        item.period,
        power,
        binFloor,
        df,
        totalBandPower,
        this.explainedMask,
      ),
    );

    if (evaluated.length === 0) {
      return makeRejected("unvoiced", "no_candidates", maxClarity, -10, null, [], false);
    }

    // Start from the first qualifying key-maximum (shortest period with high NSDF clarity)
    // and promote to a lower subharmonic whenever genuine distinguishing partials exist.
    const sortedByPeriod = [...evaluated].sort((a, b) => a.period - b.period);
    const primaryCutoff = maxClarity * 0.85;
    let chosen =
      sortedByPeriod.find((c) => c.clarity >= primaryCutoff) ??
      [...evaluated].sort((a, b) => b.clarity - a.clarity)[0];

    let ambiguousReason: string | null = null;
    let bestDistinguishingSnrDb = -30;

    // Test subharmonic candidates (longer periods: lower frequency) in descending divisor order
    // (prefer checking m=4, m=3, m=2 so true fundamental beats intermediate multiples).
    const subCandidates = evaluated
      .filter((c) => c.hz < chosen.hz * 0.65 && c.clarity >= MIN_SUBHARMONIC_CLARITY)
      .sort((a, b) => a.hz - b.hz);

    for (const sub of subCandidates) {
      const ratio = chosen.hz / sub.hz;
      const m = Math.round(ratio);
      if (m < 2 || m > 4) continue;
      if (centsAbs(chosen.hz, sub.hz * m) > 40) continue;

      // Measure distinguishing partials of `sub` (harmonics h not divisible by m).
      // For m=4, require genuine odd harmonics (h % 2 === 1) because even harmonics (h=2, 6)
      // are already explained by the intermediate octave candidate f_c / 2!
      let distCountStrong = 0;
      let distCountWeak = 0;
      let oddStrongCount = 0;
      let subLowStrongCount = 0;
      let distPower = 0;
      let maxDistSnr = -30;
      const sidelobeGuard = totalBandPower * BLACKMAN_SIDELOBE_GUARD;
      const checkLimit = Math.min(sub.harmonicPowers.length, Math.max(6, m * 2));

      for (let idx = 0; idx < checkLimit; idx += 1) {
        const h = idx + 1;
        if (h % m === 0) continue;
        // Must be a genuine local spectral peak at h * f_sub (not a neighboring harmonic's mainlobe skirt).
        if (!sub.harmonicIsPeak[idx]) continue;
        const p = sub.harmonicPowers[idx];
        const snr = sub.harmonicSnrDbs[idx];
        if (p > sidelobeGuard && snr >= 10) {
          distCountStrong += 1;
          if (h % 2 === 1) oddStrongCount += 1;
          if (h <= 2) subLowStrongCount += 1;
          distPower += p;
          if (snr > maxDistSnr) maxDistSnr = snr;
        } else if (p > sidelobeGuard * 0.5 && snr >= 6) {
          distCountWeak += 1;
          if (snr > maxDistSnr) maxDistSnr = snr;
        }
      }

      if (maxDistSnr > bestDistinguishingSnrDb) {
        bestDistinguishingSnrDb = maxDistSnr;
      }

      const chosenDefect = Math.max(0, 1 - chosen.clarity);
      const subDefect = Math.max(0, 1 - sub.clarity);
      const nsdfConfirmsSub =
        subDefect < chosenDefect * 0.7 ||
        (sub.clarity >= chosen.clarity - 0.002 && distPower >= chosen.explainedPower * 0.12);

      // For m=3 or m=4, require at least one low harmonic (h=1 or h=2 below chosen) so
      // perfect-fourth sympathetic bleed (e.g. B3+E4 sharing ghost subharmonic E2 with zero h=1,2)
      // NEVER pulls B3 or E4 down to E2!
      const satisfiesSubParity =
        m === 2 || (subLowStrongCount >= 1 && (m !== 4 || oddStrongCount >= 1));
      const strongEvidence =
        satisfiesSubParity &&
        nsdfConfirmsSub &&
        (distCountStrong >= 2 ||
          (distCountStrong >= 1 &&
            maxDistSnr >= 13 &&
            distPower >= chosen.explainedPower * 0.00015));

      if (strongEvidence) {
        chosen = sub;
        ambiguousReason = null;
        break;
      }

      // Check manual target tie-break if user explicitly pinned this string and signal is compatible.
      if (
        options.manualTargetHz &&
        centsAbs(sub.hz, options.manualTargetHz) <= 250 &&
        sub.clarity >= 0.85 &&
        distCountWeak >= 1
      ) {
        chosen = sub;
        ambiguousReason = null;
        break;
      }

      // If borderline distinguishing evidence exists AND NSDF also improves at sub,
      // mark octave ambiguity instead of locking onto the wrong harmonic.
      if (distCountWeak >= 1 && nsdfConfirmsSub && !options.manualTargetHz) {
        ambiguousReason = "marginal_subharmonic_evidence";
      }
    }

    // Even-only / sparse harmonic ambiguity guard in auto preset mode:
    // If chosen has <= 2 active harmonics and is > 100 cents away from all preset strings
    // while a clean subharmonic sits within 50 cents of a preset string, withhold identity
    // instead of displaying D3 +200c for an odd-suppressed E2.
    if (
      !ambiguousReason &&
      !options.chromatic &&
      !options.manualTargetHz &&
      options.targets &&
      options.targets.length > 0 &&
      chosen.activeHarmonicCount <= 2
    ) {
      const chosenTargetDist = nearestTargetDistanceCents(chosen.hz, options.targets);
      if (chosenTargetDist > 100) {
        for (const sub of subCandidates) {
          const ratio = chosen.hz / sub.hz;
          const m = Math.round(ratio);
          if (m >= 2 && m <= 4 && centsAbs(chosen.hz, sub.hz * m) <= 40 && sub.clarity >= 0.85) {
            if (nearestTargetDistanceCents(sub.hz, options.targets) <= 50) {
              ambiguousReason = "even_harmonic_octave_ambiguity";
              break;
            }
          }
        }
      }
    }

    const telemetryCandidates: PitchCandidate[] = evaluated.slice(0, 4).map((c) => ({
      hz: c.refinedHz,
      clarity: c.clarity,
      harmonicScore: c.score,
      residualRatio: c.residualRatio,
      distinguishingSnrDb: bestDistinguishingSnrDb,
    }));

    // Gate on harmonic-band SNR (10 dB acquire, 7 dB hold).
    const requiredSnrDb = options.isTracking ? HOLD_SNR_DB : ACQUIRE_SNR_DB;
    if (chosen.harmonicSnrDb < requiredSnrDb) {
      return makeRejected(
        "low_snr",
        "below_harmonic_snr",
        chosen.clarity,
        chosen.harmonicSnrDb,
        chosen.refinedHz,
        telemetryCandidates,
        !options.hadRecentOnset && chosen.harmonicSnrDb < 4,
      );
    }

    if (ambiguousReason) {
      return makeRejected(
        "ambiguous",
        ambiguousReason,
        chosen.clarity,
        chosen.harmonicSnrDb,
        chosen.refinedHz,
        telemetryCandidates,
        false,
      );
    }

    // Reject polyphonic / two-string mixed frames where unexplained tonal energy > 28%.
    if (chosen.residualRatio > MIXED_RESIDUAL_RATIO) {
      return makeRejected(
        "mixed",
        "excess_unexplained_residual",
        chosen.clarity,
        chosen.harmonicSnrDb,
        chosen.refinedHz,
        telemetryCandidates,
        false,
      );
    }

    if (chosen.clarity < MIN_SUBHARMONIC_CLARITY) {
      return makeRejected(
        "unvoiced",
        "low_chosen_clarity",
        chosen.clarity,
        chosen.harmonicSnrDb,
        chosen.refinedHz,
        telemetryCandidates,
        false,
      );
    }

    if (this.lastTrackedHz > 0 && centsAbs(chosen.refinedHz, this.lastTrackedHz) > 60) {
      this.smoothedB = 0;
      this.bSum = 0;
      this.bCount = 0;
    }
    const refined = refineFrequencyWithHannHarmonics(
      signal,
      sampleRate,
      chosen.refinedHz,
      chosen.harmonicPowers,
      chosen.harmonicSnrDbs,
      this.smoothedB,
      this.bCount < 8,
    );
    const isSteadyForB =
      this.lastTrackedHz > 0 && centsAbs(refined.hz, this.lastTrackedHz) <= 8.0;
    // Physical string stiffness B is constant during a pluck: estimate over the first 8 steady frames
    // and lock it for the remainder of the sustain so B never adds drift or jitter.
    if (refined.estimatedB !== null && isSteadyForB && this.bCount < 8) {
      this.bSum += refined.estimatedB;
      this.bCount += 1;
      this.smoothedB = this.bSum / this.bCount;
    }
    const finalHz = refined.hz;
    this.lastTrackedHz = finalHz;

    return {
      hz: finalHz,
      candidateHz: finalHz,
      clarity: chosen.clarity,
      snrDb: chosen.harmonicSnrDb,
      noiseFloorDb: this.noiseTracker.getNoiseFloorDb(),
      status: "voiced",
      rejectionReason: null,
      voiced: true,
      candidates: telemetryCandidates,
      updateNoiseFloor: false,
      powerSpectrum: power,
      totalBandPower,
    };
  }
}
