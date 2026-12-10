/*!
 * tuner-processor: McLeod Pitch Method (Fixed-Window FFT-NSDF) F0 estimator.
 * Runs off the main thread in an AudioWorklet with a single 4096-sample ring
 * buffer, 1024-sample hop (~21 ms at 48 kHz), exact parabolic interpolation,
 * and zero target-frequency snapping.
 */

const BUFFER_SIZE = 4096;
const HOP_SIZE = 1024;
const DEFAULT_MIN_HZ = 55;
const DEFAULT_MAX_HZ = 1600;
const CLARITY_THRESHOLD = 0.78;
const KEY_MAX_RATIO = 0.85;
const VOICED_RMS_FLOOR_DB = -54;
const ONSET_FLOOR_DB = -52;
const TRANSIENT_SUPPRESS_MS = 50;
const STABLE_TAIL_CENTS = 10;
const STABLE_TAIL_FRAMES = 3;
const OUTLIER_JUMP_CENTS = 100;
const JUMP_CONFIRM_CENTS = 50;

function toDb(value) {
  return 20 * Math.log10(Math.max(value, 1e-9));
}

function centsBetween(hz, referenceHz) {
  return 1200 * Math.log2(hz / referenceHz);
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// ---- FFT-accelerated Fixed-Window NSDF (MPM) ----
const fftPlans = new Map();

function getFftPlan(size) {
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

  plan = {
    size,
    bitrev,
    cos,
    sin,
    re: new Float64Array(size),
    im: new Float64Array(size),
    prefixSq: new Float64Array(size + 1),
  };
  fftPlans.set(size, plan);
  return plan;
}

function fftInPlace(re, im, plan) {
  const n = plan.size;
  const bitrev = plan.bitrev;
  const cos = plan.cos;
  const sin = plan.sin;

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

function computeNsdf(input, maxTau) {
  const n = input.length;
  const windowLength = n - maxTau;
  if (maxTau <= 2 || windowLength <= 0) return new Float64Array(0);

  let fftSize = 1;
  while (fftSize < n) fftSize <<= 1;

  const plan = getFftPlan(fftSize);
  const re = plan.re;
  const im = plan.im;
  const prefixSq = plan.prefixSq;

  let mean = 0;
  for (let i = 0; i < n; i += 1) {
    mean += input[i];
  }
  mean /= n;

  re.fill(0);
  im.fill(0);
  prefixSq[0] = 0;
  for (let i = 0; i < n; i += 1) {
    const v = input[i] - mean;
    if (i < windowLength) re[i] = v;
    im[i] = v;
    prefixSq[i + 1] = prefixSq[i] + v * v;
  }

  const e0 = prefixSq[windowLength];
  const out = new Float64Array(maxTau);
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
  for (let tau = 1; tau < maxTau; tau += 1) {
    const eTau = prefixSq[tau + windowLength] - prefixSq[tau];
    const denom = e0 + eTau;
    if (denom > 1e-12) {
      const corr = re[tau] * invSize;
      out[tau] = Math.max(-1, Math.min(1, (2 * corr) / denom));
    }
  }
  return out;
}

function parabolicPeak(buffer, index) {
  if (index <= 0 || index >= buffer.length - 1) {
    return { index, value: buffer[index] };
  }
  const y0 = buffer[index - 1];
  const y1 = buffer[index];
  const y2 = buffer[index + 1];
  const denom = y0 - 2 * y1 + y2;
  if (denom >= 0 || Math.abs(denom) < 1e-12) {
    return { index, value: y1 };
  }
  const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
  const value = y1 - 0.25 * (y0 - y2) * delta;
  return { index: index + delta, value };
}

function estimatePitchMpm(input, sr, minHz, maxHz) {
  const safeMinHz = minHz > 0 ? minHz : DEFAULT_MIN_HZ;
  const safeMaxHz = maxHz > safeMinHz ? maxHz : DEFAULT_MAX_HZ;
  const maxTau = Math.min(input.length >> 1, Math.ceil(sr / safeMinHz) + 3);
  const minTau = Math.max(2, Math.floor(sr / safeMaxHz) - 1);
  if (maxTau <= minTau + 2) return { hz: 0, clarity: 0, period: 0 };

  const nsdf = computeNsdf(input, maxTau);
  if (nsdf.length === 0) return { hz: 0, clarity: 0, period: 0 };

  const limit = maxTau - 1;
  let startTau = 1;
  while (startTau < limit && nsdf[startTau] > 0) {
    startTau += 1;
  }
  if (startTau >= limit - 1) return { hz: 0, clarity: 0, period: 0 };

  const peaks = [];
  let inPositive = false;
  let peakIdx = -1;
  let peakVal = -Infinity;

  for (let tau = startTau; tau < limit; tau += 1) {
    const v = nsdf[tau];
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
    nsdf[peakIdx] >= nsdf[peakIdx - 1] &&
    nsdf[peakIdx] >= nsdf[peakIdx + 1]
  ) {
    peaks.push({ index: peakIdx, value: peakVal });
  }

  if (peaks.length === 0) return { hz: 0, clarity: 0, period: 0 };

  let maxVal = -Infinity;
  for (let i = 0; i < peaks.length; i += 1) {
    if (peaks[i].value > maxVal) maxVal = peaks[i].value;
  }
  if (maxVal < CLARITY_THRESHOLD) {
    return { hz: 0, clarity: Math.max(0, Math.min(1, maxVal)), period: 0 };
  }

  const cutoff = maxVal * KEY_MAX_RATIO;
  let chosen = peaks[0];
  for (let i = 0; i < peaks.length; i += 1) {
    if (peaks[i].value >= cutoff) {
      chosen = peaks[i];
      break;
    }
  }

  // Harmonic-aware check for weak-fundamental low strings:
  // If T/2 or T/3 was chosen with noticeable defect (1 - nsdf), verify whether
  // 2*tau or 3*tau aligns all harmonics with a markedly smaller defect.
  const chosenDefect = 1 - chosen.value;
  if (chosen.index >= 8 && chosenDefect >= 0.035) {
    let bestPeak = chosen;
    let bestDefect = chosenDefect;
    for (const mult of [2, 3]) {
      const targetTau = chosen.index * mult;
      if (targetTau >= limit - 1) continue;
      const tol = Math.max(2, Math.round(targetTau * 0.02));
      let localBest = null;
      for (let i = 0; i < peaks.length; i += 1) {
        const peak = peaks[i];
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
    chosen = bestPeak;
  }

  const refined = parabolicPeak(nsdf, chosen.index);
  const period = refined.index > 0 ? refined.index : chosen.index;
  const hz = period > 0 ? sr / period : 0;
  const clarity = Math.max(0, Math.min(1, refined.value));
  if (hz < safeMinHz || hz > safeMaxHz) {
    return { hz: 0, clarity, period: 0 };
  }

  return { hz, clarity, period };
}

class TunerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const {
      onsetThresholdDb = 6,
      onsetDebounceMs = 100,
      minHz = DEFAULT_MIN_HZ,
      maxHz = DEFAULT_MAX_HZ,
    } = options.processorOptions || {};

    this.onsetThresholdDb = onsetThresholdDb;
    this.onsetDebounceMs = onsetDebounceMs;
    this.minHz = minHz;
    this.maxHz = maxHz;

    this.buffer = new Float32Array(BUFFER_SIZE);
    this.analysisWindow = new Float32Array(BUFFER_SIZE);
    this.writeIndex = 0;
    this.totalSamples = 0;
    this.analysisCounter = 0;

    // Sample-rate-invariant 2nd-order Butterworth HPF (0.85 * minHz) and gentle LP (~2.8 kHz)
    this.lpAlpha = 1 - Math.exp((-2 * Math.PI * 2800) / sampleRate);
    this.hpX1 = 0;
    this.hpX2 = 0;
    this.hpY1 = 0;
    this.hpY2 = 0;
    this.lpState = 0;
    this.updateHighPass();

    this.slowRmsDb = -120;
    this.hasSlowRms = false;
    this.lastOnsetMs = -10_000;

    // Lightweight outlier / octave-glitch rejector
    this.hzHistory = [];
    this.recentHz = [];
    this.pendingJumpHz = 0;
    this.unvoicedStreak = 0;

    this.port.onmessage = (event) => {
      if (event.data?.type === "config") {
        const prevMinHz = this.minHz;
        this.onsetThresholdDb = event.data.onsetThresholdDb ?? this.onsetThresholdDb;
        this.onsetDebounceMs = event.data.onsetDebounceMs ?? this.onsetDebounceMs;
        this.minHz = event.data.minHz ?? this.minHz;
        this.maxHz = event.data.maxHz ?? this.maxHz;
        if (this.minHz !== prevMinHz) {
          this.updateHighPass();
        }
      }
    };
  }

  updateHighPass() {
    const fc = Math.max(18, Math.min(this.minHz * 0.85, sampleRate * 0.2));
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / Math.SQRT2;
    const a0 = 1 + alpha;
    this.hpB0 = ((1 + cosW0) * 0.5) / a0;
    this.hpB1 = -(1 + cosW0) / a0;
    this.hpB2 = ((1 + cosW0) * 0.5) / a0;
    this.hpA1 = (-2 * cosW0) / a0;
    this.hpA2 = (1 - alpha) / a0;
  }

  copyWindowInto(out) {
    const size = out.length;
    const start = (this.writeIndex - size + BUFFER_SIZE) % BUFFER_SIZE;
    for (let i = 0; i < size; i += 1) {
      out[i] = this.buffer[(start + i) % BUFFER_SIZE];
    }
    return out;
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (output) output.fill(0);
    if (!input) return true;

    const b0 = this.hpB0;
    const b1 = this.hpB1;
    const b2 = this.hpB2;
    const a1 = this.hpA1;
    const a2 = this.hpA2;
    const lpAlpha = this.lpAlpha;
    for (let i = 0; i < input.length; i += 1) {
      const x0 = input[i];
      const hp = b0 * x0 + b1 * this.hpX1 + b2 * this.hpX2 - a1 * this.hpY1 - a2 * this.hpY2;
      this.hpX2 = this.hpX1;
      this.hpX1 = x0;
      this.hpY2 = this.hpY1;
      this.hpY1 = hp;
      this.lpState += lpAlpha * (hp - this.lpState);
      this.buffer[this.writeIndex] = this.lpState;
      this.writeIndex = (this.writeIndex + 1) % BUFFER_SIZE;
      this.totalSamples += 1;
    }

    this.analysisCounter += input.length;
    if (this.analysisCounter < HOP_SIZE || this.totalSamples < BUFFER_SIZE) {
      return true;
    }
    this.analysisCounter = 0;

    const signal = this.copyWindowInto(this.analysisWindow);

    // Measure hop RMS over the newest HOP_SIZE samples (~21 ms at 48 kHz)
    let sumSq = 0;
    const rmsOffset = BUFFER_SIZE - HOP_SIZE;
    for (let i = 0; i < HOP_SIZE; i += 1) {
      const v = signal[rmsOffset + i];
      sumSq += v * v;
    }
    const shortRms = Math.sqrt(sumSq / HOP_SIZE);
    const shortRmsDb = toDb(shortRms);
    const nowMs = currentTime * 1000;

    if (!this.hasSlowRms) {
      this.slowRmsDb = shortRmsDb;
      this.hasSlowRms = true;
    }
    const prevSlowRmsDb = this.slowRmsDb;
    const onset =
      shortRmsDb >= ONSET_FLOOR_DB &&
      shortRmsDb - prevSlowRmsDb >= this.onsetThresholdDb &&
      nowMs - this.lastOnsetMs >= this.onsetDebounceMs;

    const hopMs = (HOP_SIZE / sampleRate) * 1000;
    const tauMs = shortRmsDb > prevSlowRmsDb ? 80 : 220;
    const alpha = 1 - Math.exp(-hopMs / tauMs);
    this.slowRmsDb = onset ? shortRmsDb : prevSlowRmsDb + alpha * (shortRmsDb - prevSlowRmsDb);

    if (onset) {
      this.lastOnsetMs = nowMs;
      this.hzHistory = [];
      this.recentHz = [];
      this.pendingJumpHz = 0;
      this.unvoicedStreak = 0;
    }

    const transientSuppressed = nowMs - this.lastOnsetMs < TRANSIENT_SUPPRESS_MS;
    const estimate =
      shortRmsDb >= VOICED_RMS_FLOOR_DB && !transientSuppressed
        ? estimatePitchMpm(signal, sampleRate, this.minHz, this.maxHz)
        : { hz: 0, clarity: 0, period: 0 };

    const rawHz = estimate.hz;
    const clarity = estimate.clarity;
    const voiced = !transientSuppressed && rawHz > 0 && clarity >= CLARITY_THRESHOLD;

    let hz = 0;
    let stableTail = false;

    if (voiced) {
      this.unvoicedStreak = 0;
      if (this.hzHistory.length > 0) {
        const prevMedian = medianOf(this.hzHistory);
        if (Math.abs(centsBetween(rawHz, prevMedian)) > OUTLIER_JUMP_CENTS) {
          if (
            this.pendingJumpHz > 0 &&
            Math.abs(centsBetween(rawHz, this.pendingJumpHz)) <= JUMP_CONFIRM_CENTS
          ) {
            this.hzHistory = [this.pendingJumpHz, rawHz];
            this.recentHz = [this.pendingJumpHz, rawHz];
            this.pendingJumpHz = 0;
            hz = medianOf(this.hzHistory);
          } else {
            // Hold one frame before committing a large jump to reject single-frame glitches.
            this.pendingJumpHz = rawHz;
            hz = 0;
          }
        } else {
          this.pendingJumpHz = 0;
          this.hzHistory.push(rawHz);
          if (this.hzHistory.length > 3) this.hzHistory.shift();
          hz = medianOf(this.hzHistory);
          this.recentHz.push(rawHz);
          if (this.recentHz.length > STABLE_TAIL_FRAMES) this.recentHz.shift();
        }
      } else {
        this.pendingJumpHz = 0;
        this.hzHistory.push(rawHz);
        this.recentHz.push(rawHz);
        hz = rawHz;
      }

      if (hz > 0 && this.recentHz.length === STABLE_TAIL_FRAMES) {
        const ref = this.recentHz[STABLE_TAIL_FRAMES - 1];
        stableTail = this.recentHz.every(
          (value) => Math.abs(centsBetween(value, ref)) <= STABLE_TAIL_CENTS,
        );
      }
    } else {
      this.pendingJumpHz = 0;
      this.unvoicedStreak += 1;
      if (this.unvoicedStreak >= 2 || transientSuppressed) {
        this.hzHistory = [];
        this.recentHz = [];
      }
      hz = 0;
      stableTail = false;
    }

    this.port.postMessage({
      hz,
      rawHz,
      clarity,
      confidence: clarity,
      rmsDb: shortRmsDb,
      shortRmsDb,
      slowRmsDb: this.slowRmsDb,
      onset,
      amplitude: shortRms,
      sampleWindow: BUFFER_SIZE,
      stableTail,
      transientSuppressed,
      lowConfidence: !voiced,
      timestampMs: nowMs,
    });

    return true;
  }
}

registerProcessor("tuner-processor", TunerProcessor);
