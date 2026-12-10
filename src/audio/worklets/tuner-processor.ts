import type { AnalysisFrame, AnalysisTarget, WorkletConfig } from "../frame-protocol";
import { ButterworthHighPass, OnePoleLowPass } from "../dsp/filters";
import { isStableTail, isTransientSuppressed } from "../dsp/frame-flags";
import { HarmonicPitchAnalyzer } from "../dsp/harmonic";
import { DEFAULT_MAX_HZ, DEFAULT_MIN_HZ } from "../dsp/mpm";
import { detectOnset, type OnsetState } from "../dsp/onset";
import { ema, medianLogHz, rms, toDb } from "../dsp/smoothing";
import { APP_VERSION } from "../../pwa/release";

export const BUFFER_SIZE = 4096;
export const HOP_SECONDS = 0.02;
const SHORT_RMS_WINDOW = 512;
const ONSET_FLOOR_DB = -48;
const MAX_JUMP_CENTS = 60;
const ONSET_FAST_SWITCH_MS = 300;
const ONSET_RECENT_WINDOW_MS = 600;
const MEDIAN_WINDOW = 3;

interface WorkletProcessorOptions {
  processorOptions?: Partial<WorkletConfig>;
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: WorkletProcessorOptions);
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: WorkletProcessorOptions) => AudioWorkletProcessor,
): void;

declare const sampleRate: number;

function centsDiffAbs(a: number, b: number): number {
  return Math.abs(1200 * Math.log2(a / b));
}

export class TunerAnalysisCore {
  readonly sampleRate: number;
  readonly hopSize: number;
  private readonly hpf: ButterworthHighPass;
  private readonly lpf: OnePoleLowPass;
  private readonly analyzer = new HarmonicPitchAnalyzer();
  private readonly ring = new Float32Array(BUFFER_SIZE);
  private readonly ordered = new Float32Array(BUFFER_SIZE);
  private readonly shortWindow = new Float32Array(SHORT_RMS_WINDOW);

  private writeIndex = 0;
  private totalSamples = 0;
  private samplesSinceHop = 0;
  private sequence = 0;
  private generation = 0;

  private onsetThresholdDb = 6;
  private onsetDebounceMs = 100;
  private minHz = DEFAULT_MIN_HZ;
  private maxHz = DEFAULT_MAX_HZ;
  private targets: AnalysisTarget[] = [];
  private manualTargetHz: number | null = null;
  private chromatic = false;

  private onsetState: OnsetState = {
    slowRmsDb: -72,
    lastOnsetMs: -10_000,
  };
  private lastOnsetSample = -BUFFER_SIZE;
  private rmsInitialized = false;
  private hzHistory: number[] = [];
  private recentHz: number[] = [];
  private pendingJumpHz: number | null = null;

  constructor(sr: number, options?: Partial<WorkletConfig>) {
    this.sampleRate = sr;
    this.hopSize = Math.max(128, Math.round(HOP_SECONDS * sr));
    this.hpf = new ButterworthHighPass(sr);
    this.lpf = new OnePoleLowPass(sr);
    if (options) {
      this.applyConfig(options);
    }
  }

  applyConfig(config: Partial<WorkletConfig>): void {
    if (typeof config.onsetThresholdDb === "number") {
      this.onsetThresholdDb = config.onsetThresholdDb;
    }
    if (typeof config.onsetDebounceMs === "number") {
      this.onsetDebounceMs = config.onsetDebounceMs;
    }
    if (typeof config.minHz === "number" && config.minHz > 15) {
      this.minHz = config.minHz;
    }
    if (typeof config.maxHz === "number" && config.maxHz > this.minHz) {
      this.maxHz = config.maxHz;
    }
    if (Array.isArray(config.targets)) {
      this.targets = config.targets;
    }
    if (config.manualTargetHz !== undefined) {
      this.manualTargetHz = config.manualTargetHz;
    }
    if (typeof config.chromatic === "boolean") {
      this.chromatic = config.chromatic;
    }
    if (typeof config.generation === "number") {
      this.generation = config.generation;
      this.resetTracking();
    }
  }

  private resetTracking(): void {
    this.hzHistory = [];
    this.recentHz = [];
    this.pendingJumpHz = null;
  }

  processBlock(input: Float32Array, onFrame: (frame: AnalysisFrame) => void): void {
    for (let i = 0; i < input.length; i += 1) {
      const filtered = this.lpf.processSample(this.hpf.processSample(input[i]));
      this.ring[this.writeIndex] = filtered;
      this.writeIndex = (this.writeIndex + 1) % BUFFER_SIZE;
      this.totalSamples += 1;

      if (this.totalSamples === BUFFER_SIZE) {
        this.samplesSinceHop = 0;
        onFrame(this.analyzeCurrentWindow());
      } else if (this.totalSamples > BUFFER_SIZE) {
        this.samplesSinceHop += 1;
        if (this.samplesSinceHop >= this.hopSize) {
          this.samplesSinceHop -= this.hopSize;
          onFrame(this.analyzeCurrentWindow());
        }
      }
    }
  }

  private copyOrderedWindow(): void {
    const firstPart = BUFFER_SIZE - this.writeIndex;
    this.ordered.set(this.ring.subarray(this.writeIndex), 0);
    if (this.writeIndex > 0) {
      this.ordered.set(this.ring.subarray(0, this.writeIndex), firstPart);
    }
    const shortStart = BUFFER_SIZE - SHORT_RMS_WINDOW;
    this.shortWindow.set(this.ordered.subarray(shortStart), 0);
  }

  private analyzeCurrentWindow(): AnalysisFrame {
    this.copyOrderedWindow();
    const windowEndSample = this.totalSamples;
    const windowStartSample = windowEndSample - BUFFER_SIZE;
    const timestampMs = (((windowStartSample + windowEndSample) * 0.5) / this.sampleRate) * 1000;
    const sequence = (this.sequence += 1);

    const longRms = rms(this.ordered);
    const shortRms = rms(this.shortWindow);
    const rmsDb = toDb(longRms);
    const shortRmsDb = toDb(shortRms);
    const amplitude = Math.min(1, shortRms * 4);

    if (!this.rmsInitialized) {
      this.onsetState = { slowRmsDb: shortRmsDb, lastOnsetMs: -10_000 };
      this.rmsInitialized = true;
    }

    const onsetResult = detectOnset(this.onsetState, shortRmsDb, timestampMs, {
      floorDb: ONSET_FLOOR_DB,
      marginDb: this.onsetThresholdDb,
      debounceMs: this.onsetDebounceMs,
    });
    this.onsetState = onsetResult.next;
    const onset = onsetResult.onset;

    if (onset) {
      this.lastOnsetSample = windowEndSample;
      this.resetTracking();
    }

    const transientSuppressed = isTransientSuppressed(timestampMs, this.onsetState.lastOnsetMs);
    const prevSlowRmsDb = this.onsetState.slowRmsDb;
    const slowAlpha = shortRmsDb > prevSlowRmsDb ? 0.14 : 0.22;
    this.onsetState = {
      slowRmsDb: ema(prevSlowRmsDb, shortRmsDb, slowAlpha),
      lastOnsetMs: this.onsetState.lastOnsetMs,
    };

    if (transientSuppressed) {
      return {
        version: APP_VERSION,
        sequence,
        generation: this.generation,
        sampleRate: this.sampleRate,
        windowStartSample,
        windowEndSample,
        hz: 0,
        rawHz: 0,
        candidateHz: null,
        status: "transient",
        rejectionReason: onset ? "onset_transient" : "transient_suppressed",
        voiced: false,
        clarity: 0,
        confidence: 0,
        rmsDb,
        shortRmsDb,
        slowRmsDb: this.onsetState.slowRmsDb,
        noiseFloorDb: this.analyzer.getNoiseFloorDb(),
        snrDb: 0,
        onset,
        amplitude,
        sampleWindow: BUFFER_SIZE,
        timestampMs,
        lowConfidence: true,
        stableTail: false,
        transientSuppressed: true,
      };
    }

    const hadRecentOnset = timestampMs - this.onsetState.lastOnsetMs <= ONSET_RECENT_WINDOW_MS;
    const isTracking = this.hzHistory.length > 0;
    const analysis = this.analyzer.analyze(this.ordered, this.sampleRate, {
      minHz: this.minHz,
      maxHz: this.maxHz,
      targets: this.targets,
      manualTargetHz: this.manualTargetHz,
      chromatic: this.chromatic,
      isTracking,
      hadRecentOnset,
      rmsDb,
    });

    if (!analysis.voiced || analysis.hz <= 0) {
      this.resetTracking();
      return {
        version: APP_VERSION,
        sequence,
        generation: this.generation,
        sampleRate: this.sampleRate,
        windowStartSample,
        windowEndSample,
        hz: 0,
        rawHz: 0,
        candidateHz: analysis.candidateHz,
        status: analysis.status,
        rejectionReason: analysis.rejectionReason,
        voiced: false,
        clarity: analysis.clarity,
        confidence: analysis.clarity,
        rmsDb,
        shortRmsDb,
        slowRmsDb: this.onsetState.slowRmsDb,
        noiseFloorDb: analysis.noiseFloorDb,
        snrDb: analysis.snrDb,
        onset: false,
        amplitude,
        sampleWindow: BUFFER_SIZE,
        timestampMs,
        lowConfidence: true,
        stableTail: false,
        transientSuppressed: false,
        candidates: analysis.candidates,
      };
    }

    const rawHz = analysis.hz;
    const lastTrackedHz =
      this.hzHistory.length > 0 ? this.hzHistory[this.hzHistory.length - 1] : 0;

    if (lastTrackedHz > 0 && centsDiffAbs(rawHz, lastTrackedHz) > MAX_JUMP_CENTS) {
      if (timestampMs - this.onsetState.lastOnsetMs <= ONSET_FAST_SWITCH_MS) {
        this.hzHistory = [rawHz];
        this.recentHz = [rawHz];
        this.pendingJumpHz = null;
      } else if (
        this.pendingJumpHz !== null &&
        centsDiffAbs(rawHz, this.pendingJumpHz) <= MAX_JUMP_CENTS
      ) {
        this.hzHistory = [this.pendingJumpHz, rawHz];
        this.recentHz = [this.pendingJumpHz, rawHz];
        this.pendingJumpHz = null;
      } else {
        this.pendingJumpHz = rawHz;
        return {
          version: APP_VERSION,
          sequence,
          generation: this.generation,
          sampleRate: this.sampleRate,
          windowStartSample,
          windowEndSample,
          hz: 0,
          rawHz: 0,
          candidateHz: rawHz,
          status: "unvoiced",
          rejectionReason: "pending_pitch_jump",
          voiced: false,
          clarity: analysis.clarity,
          confidence: analysis.clarity,
          rmsDb,
          shortRmsDb,
          slowRmsDb: this.onsetState.slowRmsDb,
          noiseFloorDb: analysis.noiseFloorDb,
          snrDb: analysis.snrDb,
          onset: false,
          amplitude,
          sampleWindow: BUFFER_SIZE,
          timestampMs,
          lowConfidence: true,
          stableTail: false,
          transientSuppressed: false,
          candidates: analysis.candidates,
        };
      }
    } else {
      this.pendingJumpHz = null;
      this.hzHistory.push(rawHz);
      if (this.hzHistory.length > MEDIAN_WINDOW) {
        this.hzHistory.shift();
      }
      this.recentHz.push(rawHz);
      if (this.recentHz.length > MEDIAN_WINDOW) {
        this.recentHz.shift();
      }
    }

    let trackedHz = medianLogHz(this.hzHistory);
    if (this.hzHistory.length === 3) {
      // Zero-lag-overhead [0.25, 0.5, 0.25] Nyquist notch on median-clamped 3-hop log-Hz
      // kills alternating ~25 Hz adjacent-string bleed beats without adding EMA lag.
      const logMed = Math.log(trackedHz);
      const maxDev = (6 / 1200) * Math.LN2;
      const clampLog = (v: number): number => {
        const l = Math.log(v);
        return Math.max(logMed - maxDev, Math.min(logMed + maxDev, l));
      };
      trackedHz = Math.exp(
        0.25 * clampLog(this.hzHistory[0]) +
          0.5 * clampLog(this.hzHistory[1]) +
          0.25 * clampLog(this.hzHistory[2]),
      );
    }
    const fullPostOnsetWindow = windowStartSample >= this.lastOnsetSample;
    const stableTail = fullPostOnsetWindow && isStableTail(this.recentHz);

    return {
      version: APP_VERSION,
      sequence,
      generation: this.generation,
      sampleRate: this.sampleRate,
      windowStartSample,
      windowEndSample,
      hz: trackedHz,
      rawHz,
      candidateHz: rawHz,
      status: "voiced",
      rejectionReason: null,
      voiced: true,
      clarity: analysis.clarity,
      confidence: analysis.clarity,
      rmsDb,
      shortRmsDb,
      slowRmsDb: this.onsetState.slowRmsDb,
      noiseFloorDb: analysis.noiseFloorDb,
      snrDb: analysis.snrDb,
      onset: false,
      amplitude,
      sampleWindow: BUFFER_SIZE,
      timestampMs,
      lowConfidence: false,
      stableTail,
      transientSuppressed: false,
      candidates: analysis.candidates,
    };
  }
}

if (typeof AudioWorkletProcessor !== "undefined" && typeof registerProcessor === "function") {
  class TunerProcessor extends AudioWorkletProcessor {
    private readonly core: TunerAnalysisCore;

    constructor(options?: WorkletProcessorOptions) {
      super(options);
      this.core = new TunerAnalysisCore(sampleRate, options?.processorOptions);
      this.port.onmessage = (event: MessageEvent<Partial<WorkletConfig> & { type?: string }>) => {
        const data = event.data;
        if (!data || typeof data !== "object") return;
        if (data.type === "config") {
          this.core.applyConfig(data);
        }
      };
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const output = outputs[0]?.[0];
      if (output) {
        output.fill(0);
      }

      const input = inputs[0]?.[0];
      if (!input || input.length === 0) {
        return true;
      }

      this.core.processBlock(input, (frame) => {
        this.port.postMessage(frame);
      });

      return true;
    }
  }

  registerProcessor("tuner-processor", TunerProcessor);
}
