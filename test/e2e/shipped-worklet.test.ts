import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { performance as nodePerf } from "node:perf_hooks";
import vm from "node:vm";

import { beforeAll, describe, expect, it } from "vitest";

import {
  applyAnalysisFrame,
  createInitialState,
  expireStaleReadings,
  setManualTarget,
} from "../../src/app/state";
import type { AnalysisFrame } from "../../src/audio/frame-protocol";
import { chromaticPreset, guitarPresets } from "../../src/domain/instruments/guitar/presets";
import type { TuningPreset } from "../../src/domain/instrument";
import { Renderer, type DrawnMeterTelemetry } from "../../src/ui/renderer";
import { buildRenderState } from "../../src/ui/scene";

const ROOT = process.cwd();
const STANDARD_E = guitarPresets[0];
const SAMPLE_RATES = [44_100, 48_000] as const;

interface ReleaseManifest {
  appVersion: string;
  buildTime: string;
  worklet: string;
  mainJs: string;
  artifacts: Record<string, { bytes: number; sha256: string }>;
}

let releaseManifest: ReleaseManifest;
let shippedWorkletCode: string;

function latestSourceMtimeMs(paths: string[]): number {
  let latest = 0;
  const walk = (p: string): void => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) {
        walk(resolve(p, entry));
      }
    } else if (st.mtimeMs > latest) {
      latest = st.mtimeMs;
    }
  };
  for (const rel of paths) {
    walk(resolve(ROOT, rel));
  }
  return latest;
}

beforeAll(() => {
  const manifestPath = resolve(ROOT, "dist/release-manifest.json");
  const needsBuild =
    !existsSync(manifestPath) ||
    statSync(manifestPath).mtimeMs <
      latestSourceMtimeMs(["src", "public", "scripts/build-meta.mjs", "vite.config.ts", "package.json"]);
  if (needsBuild) {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "pipe" });
  }
  releaseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReleaseManifest;
  shippedWorkletCode = readFileSync(resolve(ROOT, "dist", releaseManifest.worklet.slice(1)), "utf8");
});

function createSpyCanvas(width = 390, height = 844): HTMLCanvasElement {
  const noop = () => undefined;
  const fakeCtx = {
    setTransform: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    fillRect: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    shadowBlur: 0,
    shadowColor: "",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
  };
  return {
    width,
    height,
    style: { width: `${width}px`, height: `${height}px` },
    getContext: () => fakeCtx,
  } as unknown as HTMLCanvasElement;
}

function instantiateShippedWorklet(
  sampleRate: number,
  processorOptions: Record<string, unknown> = {},
) {
  let ProcessorClass!: new (options: unknown) => {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
    port: { onmessage: ((ev: { data: unknown }) => void) | null };
  };
  let registeredCount = 0;
  let registeredName = "";
  const posted: AnalysisFrame[] = [];

  const context = {
    console,
    sampleRate,
    currentTime: 0,
    AudioWorkletProcessor: class {
      port = {
        postMessage: (msg: AnalysisFrame) => posted.push(msg),
        onmessage: null as ((ev: { data: unknown }) => void) | null,
      };
    },
    registerProcessor: (name: string, cls: typeof ProcessorClass) => {
      registeredCount += 1;
      registeredName = name;
      ProcessorClass = cls;
    },
  };

  vm.createContext(context);
  vm.runInContext(shippedWorkletCode, context);

  expect(registeredCount).toBe(1);
  expect(registeredName).toBe("tuner-processor");

  const processor = new ProcessorClass({
    processorOptions: {
      onsetThresholdDb: 6,
      onsetDebounceMs: 100,
      minHz: 55,
      maxHz: 1600,
      ...processorOptions,
    },
  });

  return { processor, posted, context };
}

interface E2EPoint {
  tMs: number;
  frame: AnalysisFrame;
  activeStringId: string | null;
  activeLabel: string | null;
  cents: number | null;
  rawCents: number | null;
  liveLocked: boolean;
  sessionLocked: boolean;
  drawn: DrawnMeterTelemetry;
}

function runShippedPipeline(
  signal: Float32Array,
  sampleRate: number,
  options: {
    preset?: TuningPreset;
    manualStringId?: string | null;
    viewportWidth?: number;
    viewportHeight?: number;
    dpr?: number;
    fps?: number;
    blockSize?: number;
  } = {},
): E2EPoint[] {
  const preset = options.preset ?? STANDARD_E;
  const targets = preset.strings.map((s) => ({ id: s.id, hz: s.hz }));
  const manualDef = options.manualStringId
    ? preset.strings.find((s) => s.id === options.manualStringId) ?? null
    : null;

  const { processor, posted, context } = instantiateShippedWorklet(sampleRate, {
    targets,
    manualTargetHz: manualDef?.hz ?? null,
    chromatic: preset.isChromatic === true,
  });

  const state = createInitialState(preset);
  if (options.manualStringId) {
    setManualTarget(state, preset, options.manualStringId, 0);
  }

  const width = options.viewportWidth ?? 390;
  const height = options.viewportHeight ?? 844;
  const canvas = createSpyCanvas(width, height);
  const renderer = new Renderer(canvas, {
    autoStart: false,
    width,
    height,
    dpr: options.dpr ?? 3,
  });

  const blockSize = options.blockSize ?? 128;
  const out = new Float32Array(blockSize);
  const trace: E2EPoint[] = [];
  let cursor = 0;

  for (let offset = 0; offset + blockSize <= signal.length; offset += blockSize) {
    context.currentTime = offset / sampleRate;
    processor.process([[signal.subarray(offset, offset + blockSize)]], [[out]]);
    while (cursor < posted.length) {
      const frame = posted[cursor];
      cursor += 1;
      applyAnalysisFrame(state, frame, preset, frame.timestampMs);
      const renderState = buildRenderState(state, preset, false, frame.timestampMs);
      renderer.setState(renderState);
      const drawn = renderer.renderAt(frame.timestampMs);
      const active = renderState.strings.find((s) => s.active) ?? null;
      trace.push({
        tMs: frame.timestampMs,
        frame,
        activeStringId: state.activeStringId,
        activeLabel: renderState.meter.activeLabel,
        cents: renderState.meter.cents,
        rawCents: renderState.meter.rawCents,
        liveLocked: renderState.meter.liveLocked,
        sessionLocked: active?.locked ?? false,
        drawn,
      });
    }
  }

  return trace;
}

// Independent signal generators (zero shared DSP code).
function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 0xffffffff) * 2 - 1;
  };
}

function generatePinkNoise(length: number, rmsTargetDbfs: number, seed: number): Float32Array {
  const rand = makePrng(seed);
  const out = new Float32Array(length);
  // Paul Kellet's pink noise filter.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let sumSq = 0;
  for (let i = 0; i < length; i += 1) {
    const white = rand();
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    const pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
    b6 = white * 0.115926;
    out[i] = pink;
    sumSq += pink * pink;
  }
  const currentRms = Math.sqrt(sumSq / Math.max(1, length));
  const targetRms = 10 ** (rmsTargetDbfs / 20);
  const gain = targetRms / Math.max(currentRms, 1e-12);
  for (let i = 0; i < length; i += 1) {
    out[i] *= gain;
  }
  return out;
}

function applySecondOrderHighPass(signal: Float32Array, sampleRate: number, cutoffHz: number): Float32Array {
  const k = Math.tan((Math.PI * cutoffHz) / sampleRate);
  const k2 = k * k;
  const s2k = Math.SQRT2 * k;
  const d = 1 + s2k + k2;
  const b0 = 1 / d;
  const b1 = -2 / d;
  const b2 = 1 / d;
  const a1 = (2 * (k2 - 1)) / d;
  const a2 = (1 - s2k + k2) / d;

  const out = new Float32Array(signal.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < signal.length; i += 1) {
    const x = signal[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

function synthModalGuitarPluck(
  nominalHz: number,
  sampleRate: number,
  seconds: number,
  options: {
    tuningCents?: (tSec: number) => number;
    attackCents?: number;
    bendDecaySec?: number;
    stiffnessB?: number;
    pickPosition?: number;
    amp?: number;
    numModes?: number;
    bleedHz?: number;
    bleedDb?: number;
    micHpfHz?: number;
    pinkNoiseDbfs?: number;
    seed?: number;
  } = {},
): { signal: Float32Array; trueCentsAt: (tSec: number) => number } {
  const length = Math.floor(sampleRate * seconds);
  const tuningCents = options.tuningCents ?? (() => 0);
  const attackCents = options.attackCents ?? 20;
  const bendDecaySec = options.bendDecaySec ?? 0.22;
  const stiffnessB = options.stiffnessB ?? 0.0001;
  const p = options.pickPosition ?? 0.21;
  const amp = options.amp ?? 0.24;
  const numModes = options.numModes ?? 7;

  const trueCentsAt = (tSec: number): number =>
    tuningCents(tSec) + attackCents * Math.exp(-tSec / bendDecaySec);

  const phases = new Float64Array(numModes);
  const modeWeights = new Float64Array(numModes);
  const modeDecays = new Float64Array(numModes);
  for (let idx = 0; idx < numModes; idx += 1) {
    const k = idx + 1;
    // Triangular pluck displacement weights ~ sin(pi * k * p) / k^1.5 (realistic steel string).
    modeWeights[idx] = Math.abs(Math.sin(Math.PI * k * p)) / Math.pow(k, 1.35) + 0.06 / k;
    modeDecays[idx] = 2.6 / (1 + 0.25 * (k - 1));
    phases[idx] = idx * 0.73;
  }

  let signal: Float32Array = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const attackEnv = 1 - Math.exp(-t / 0.004);
    const f1 = nominalHz * 2 ** (trueCentsAt(t) / 1200);
    let sample = 0;
    for (let idx = 0; idx < numModes; idx += 1) {
      const k = idx + 1;
      const fk = k * f1 * Math.sqrt((1 + stiffnessB * k * k) / (1 + stiffnessB));
      phases[idx] += (2 * Math.PI * fk) / sampleRate;
      sample += modeWeights[idx] * Math.exp(-t / modeDecays[idx]) * Math.sin(phases[idx]);
    }
    signal[i] = sample * attackEnv * amp;
  }

  if (options.bleedHz && options.bleedDb !== undefined) {
    const bleedRatio = 10 ** (options.bleedDb / 20);
    for (let i = 0; i < length; i += 1) {
      const t = i / sampleRate;
      const env = Math.exp(-t / 1.8) * amp * bleedRatio;
      signal[i] +=
        env *
        (0.55 * Math.sin(2 * Math.PI * options.bleedHz * t + 0.4) +
          0.35 * Math.sin(2 * Math.PI * options.bleedHz * 2 * t + 1.1) +
          0.2 * Math.sin(2 * Math.PI * options.bleedHz * 3 * t + 1.9));
    }
  }

  if (options.micHpfHz) {
    signal = applySecondOrderHighPass(signal, sampleRate, options.micHpfHz);
  }

  if (options.pinkNoiseDbfs !== undefined) {
    const noise = generatePinkNoise(length, options.pinkNoiseDbfs, options.seed ?? 9001);
    for (let i = 0; i < length; i += 1) {
      signal[i] += noise[i];
    }
  }

  return { signal, trueCentsAt };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

describe("brutal real-guitar E2E against shipped bundled worklet", () => {
  it("verifies release manifest, baked v0.2.0 identity, and single-worklet registration", () => {
    expect(releaseManifest.appVersion).toBe("0.2.0");
    expect(releaseManifest.worklet).toMatch(/^\/assets\/tuner-processor-[A-Za-z0-9_-]+\.js$/);
    expect(shippedWorkletCode).toContain("tuner-processor");
    expect(shippedWorkletCode).toContain("registerProcessor");
    expect(shippedWorkletCode).not.toMatch(/^\s*import\s+/m);

    const swText = readFileSync(resolve(ROOT, "dist/sw.js"), "utf8");
    expect(swText).toContain('const VERSION = "0.2.0"');
    expect(swText).toContain(releaseManifest.worklet);
    expect(swText).not.toContain("__APP_VERSION__");
    expect(swText).not.toContain("__SHELL_ASSETS__");

    const versionJson = JSON.parse(readFileSync(resolve(ROOT, "dist/version.json"), "utf8")) as {
      appVersion: string;
      worklet: string;
    };
    expect(versionJson.appVersion).toBe("0.2.0");
    expect(versionJson.worklet).toBe(releaseManifest.worklet);
  });

  it("DECISIVE A1 TEST: constant E2 with drifting 3rd harmonic (0.03 -> 0.8 -> 0.03) has 0 D3 jumps and 0 false B3/E4 locks", () => {
    const e2Hz = 82.4069;
    const a2Hz = 110.0;

    for (const sr of SAMPLE_RATES) {
      // 1. Drifting 3rd harmonic at constant E2 pitch
      const totalSamples = Math.floor(sr * 1.8);
      const drifting = new Float32Array(totalSamples);
      for (let i = 0; i < totalSamples; i += 1) {
        const t = i / sr;
        const a3 = t >= 0.6 && t < 1.2 ? 0.8 : 0.03;
        const env = 0.13 * Math.exp(-t / 2.2);
        drifting[i] =
          env *
          (0.02 * Math.sin(2 * Math.PI * e2Hz * t) +
            1.0 * Math.sin(2 * Math.PI * 2 * e2Hz * t) +
            a3 * Math.sin(2 * Math.PI * 3 * e2Hz * t) +
            0.5 * Math.sin(2 * Math.PI * 4 * e2Hz * t));
      }

      const driftTrace = runShippedPipeline(drifting, sr);
      const activePoints = driftTrace.filter((p) => p.activeStringId !== null && p.cents !== null);
      expect(activePoints.length).toBeGreaterThan(40);
      for (const p of activePoints) {
        expect(p.activeStringId, `constant E2 drift @ ${sr} t=${p.tMs}`).toBe("E2");
        expect(Math.abs(p.cents ?? 999)).toBeLessThan(1.5);
      }
      const wrongLocks = driftTrace.filter((p) => p.liveLocked && p.activeStringId !== "E2");
      expect(wrongLocks.length).toBe(0);

      // 2. All 5 Astra Table A1 weak-fundamental failure vectors (E2 & A2)
      const vectors: Array<{ id: string; hz: number; harms: number[] }> = [
        { id: "E2", hz: e2Hz, harms: [0.02, 1, 0.03, 0.5] },
        { id: "E2", hz: e2Hz, harms: [0.02, 0.03, 1, 0.02, 0.01, 0.3] },
        { id: "E2", hz: e2Hz, harms: [0.015, 0.01, 0.01, 1] },
        { id: "A2", hz: a2Hz, harms: [0.02, 1, 0.03, 0.5] },
        { id: "A2", hz: a2Hz, harms: [0.02, 0.03, 1, 0.02, 0.01, 0.3] },
      ];

      for (const vec of vectors) {
        const len = Math.floor(sr * 1.0);
        const sig = new Float32Array(len);
        for (let i = 0; i < len; i += 1) {
          const t = i / sr;
          const env = 0.13 * Math.exp(-t / 2.0);
          let v = 0;
          for (let h = 0; h < vec.harms.length; h += 1) {
            v += vec.harms[h] * Math.sin(2 * Math.PI * vec.hz * (h + 1) * t);
          }
          sig[i] = env * v;
        }
        const trace = runShippedPipeline(sig, sr);
        const displayed = trace.filter((p) => p.cents !== null);
        expect(displayed.length, `${vec.id} [${vec.harms}] @ ${sr}`).toBeGreaterThan(15);
        for (const p of displayed) {
          expect(p.activeStringId, `${vec.id} [${vec.harms}] @ ${sr}`).toBe(vec.id);
          expect(Math.abs(p.cents ?? 999)).toBeLessThan(1.5);
        }
        const falseLocks = trace.filter((p) => p.liveLocked && p.activeStringId !== vec.id);
        expect(falseLocks.length).toBe(0);
      }

      // 3. Truly ambiguous even-only E2 ([0, 1, 0, 0.5]) -> 0 D3 jumps, 0 false locks!
      const evenLen = Math.floor(sr * 0.8);
      const evenOnly = new Float32Array(evenLen);
      for (let i = 0; i < evenLen; i += 1) {
        const t = i / sr;
        evenOnly[i] =
          0.13 *
          Math.exp(-t / 2.0) *
          (Math.sin(2 * Math.PI * 2 * e2Hz * t) + 0.5 * Math.sin(2 * Math.PI * 4 * e2Hz * t));
      }
      const evenTrace = runShippedPipeline(evenOnly, sr);
      expect(evenTrace.filter((p) => p.activeStringId === "D3").length).toBe(0);
      expect(evenTrace.filter((p) => p.liveLocked).length).toBe(0);
      expect(evenTrace.some((p) => p.frame.status === "ambiguous")).toBe(true);

      // 4. Two simultaneous strings (E2 + A2 equal loudness) -> explicit mixed status, 0 false locks!
      const mixLen = Math.floor(sr * 0.8);
      const mixed = new Float32Array(mixLen);
      for (let i = 0; i < mixLen; i += 1) {
        const t = i / sr;
        const env = 0.14 * Math.exp(-t / 2.0);
        mixed[i] =
          env *
          (0.6 * Math.sin(2 * Math.PI * e2Hz * t) +
            0.5 * Math.sin(2 * Math.PI * 2 * e2Hz * t) +
            0.4 * Math.sin(2 * Math.PI * 3 * e2Hz * t) +
            0.6 * Math.sin(2 * Math.PI * a2Hz * t + 0.3) +
            0.5 * Math.sin(2 * Math.PI * 2 * a2Hz * t + 0.7) +
            0.4 * Math.sin(2 * Math.PI * 3 * a2Hz * t + 1.2));
      }
      const mixTrace = runShippedPipeline(mixed, sr);
      expect(mixTrace.some((p) => p.frame.status === "mixed")).toBe(true);
      expect(mixTrace.filter((p) => p.liveLocked).length).toBe(0);
    }
  });

  it("tracks modal guitar plucks across all 6 strings with stiffness B=0..0.0003, +20c 220ms bend, 120Hz & 195Hz iPhone HPF, -14dB bleed, and -38 dBFS pink noise", () => {
    const sr = 48_000;
    const profiles = [
      { name: "flat-B0", stiffnessB: 0, micHpfHz: undefined, bleedDb: -14, pinkNoiseDbfs: -38 },
      { name: "hpf120-B0001", stiffnessB: 0.0001, micHpfHz: 120, bleedDb: -14, pinkNoiseDbfs: -38 },
      { name: "hpf195-B0003", stiffnessB: 0.0003, micHpfHz: 195, bleedDb: -14, pinkNoiseDbfs: -38 },
    ] as const;

    let worstMedianErr = 0;
    let worstJitter = 0;
    let wrongStringFrames = 0;

    for (const profile of profiles) {
      for (let sIdx = 0; sIdx < STANDARD_E.strings.length; sIdx += 1) {
        const str = STANDARD_E.strings[sIdx];
        const neighborIdx = sIdx < STANDARD_E.strings.length - 1 ? sIdx + 1 : sIdx - 1;
        const neighbor = STANDARD_E.strings[neighborIdx];
        const { signal, trueCentsAt } = synthModalGuitarPluck(str.hz, sr, 1.4, {
          attackCents: 20,
          bendDecaySec: 0.22,
          stiffnessB: profile.stiffnessB,
          micHpfHz: profile.micHpfHz,
          bleedHz: neighbor.hz,
          bleedDb: profile.bleedDb,
          pinkNoiseDbfs: profile.pinkNoiseDbfs,
          seed: 1000 + sIdx * 31,
        });

        const trace = runShippedPipeline(signal, sr);
        const displayed = trace.filter((p) => p.cents !== null && p.activeStringId !== null);
        expect(displayed.length, `${profile.name} ${str.id} coverage`).toBeGreaterThan(30);
        // First useful reading within 250 ms.
        expect(displayed[0].tMs, `${profile.name} ${str.id} first reading`).toBeLessThan(250);

        for (const p of displayed) {
          if (p.activeStringId !== str.id) {
            wrongStringFrames += 1;
          }
        }

        // Measure displayed dot sustain accuracy and jitter during stable sustain (t >= 780 ms where +20c 220ms bend < 0.6c).
        const sustain = displayed.filter((p) => p.tMs >= 780 && p.tMs <= 1350 && p.drawn.dotX !== null);
        expect(sustain.length, `${profile.name} ${str.id} sustain`).toBeGreaterThan(15);
        const errors = sustain.map((p) => {
          const u = (p.drawn.dotX! - p.drawn.meterCenterX) / p.drawn.meterRadiusPx;
          const displayedDotCents = (50 * u) / Math.max(1e-6, 1 - Math.abs(u));
          return displayedDotCents - trueCentsAt(p.tMs / 1000);
        });
        const medAbsErr = Math.abs(median(errors));
        const jitter = Math.max(...errors) - Math.min(...errors);
        worstMedianErr = Math.max(worstMedianErr, medAbsErr);
        worstJitter = Math.max(worstJitter, jitter);

        expect(medAbsErr, `${profile.name} ${str.id} median err`).toBeLessThanOrEqual(1.0);
        expect(jitter, `${profile.name} ${str.id} sustain jitter`).toBeLessThanOrEqual(1.5);
      }
    }

    expect(wrongStringFrames).toBe(0);
    expect(worstMedianErr).toBeLessThanOrEqual(1.0);
    expect(worstJitter).toBeLessThanOrEqual(1.5);
  });

  it("BUG A4: rejects -42 dBFS 50+100 Hz (Finnish) and 60+120 Hz room hum and -38 dBFS pink noise with 0 acquisitions", () => {
    for (const sr of SAMPLE_RATES) {
      const durSec = 4.0;
      const len = Math.floor(sr * durSec);

      const hum50 = new Float32Array(len);
      const hum60 = new Float32Array(len);
      for (let i = 0; i < len; i += 1) {
        const t = i / sr;
        hum50[i] = 0.0112 * (0.1 * Math.sin(2 * Math.PI * 50 * t) + Math.sin(2 * Math.PI * 100 * t));
        hum60[i] = 0.0112 * (0.1 * Math.sin(2 * Math.PI * 60 * t) + Math.sin(2 * Math.PI * 120 * t));
      }
      const pink = generatePinkNoise(len, -38, 777);

      for (const [label, sig] of [
        ["50+100Hz hum", hum50],
        ["60+120Hz hum", hum60],
        ["-38dBFS pink", pink],
      ] as const) {
        const trace = runShippedPipeline(sig, sr);
        const acquisitions = trace.filter((p) => p.activeStringId !== null || p.drawn.dotX !== null);
        const locks = trace.filter((p) => p.liveLocked);
        expect(acquisitions.length, `${label} @ ${sr} acquisitions`).toBe(0);
        expect(locks.length, `${label} @ ${sr} locks`).toBe(0);
      }

      // Now verify a real guitar pluck ON TOP of -42 dBFS 50+100 Hz hum DOES acquire cleanly!
      const idleLen = Math.floor(sr * 0.5);
      const pluckLen = Math.floor(sr * 0.9);
      const { signal: e2Pluck } = synthModalGuitarPluck(82.4069, sr, 0.9, {
        attackCents: 15,
        bendDecaySec: 0.18,
        stiffnessB: 0.0001,
      });
      const combined = new Float32Array(idleLen + pluckLen);
      for (let i = 0; i < combined.length; i += 1) {
        const t = i / sr;
        combined[i] =
          0.0112 * (0.1 * Math.sin(2 * Math.PI * 50 * t) + Math.sin(2 * Math.PI * 100 * t));
        if (i >= idleLen) {
          combined[i] += e2Pluck[i - idleLen];
        }
      }
      const trace = runShippedPipeline(combined, sr);
      const beforePluck = trace.filter((p) => p.tMs < 480 && p.activeStringId !== null);
      const afterPluck = trace.filter((p) => p.tMs >= 650 && p.activeStringId === "E2" && p.cents !== null);
      expect(beforePluck.length).toBe(0);
      expect(afterPluck.length).toBeGreaterThan(20);

      // Quiet D3 near 150 Hz (~-50 dBFS) without 50/100 Hz mains energy must NOT be suppressed as mains hum.
      const quietD3 = new Float32Array(Math.floor(sr * 0.9));
      for (let i = 0; i < quietD3.length; i += 1) {
        const t = i / sr;
        const env = 0.0045 * Math.exp(-t * 0.6);
        quietD3[i] = env * (Math.sin(2 * Math.PI * 149.8 * t) + 0.35 * Math.sin(2 * Math.PI * 299.6 * t));
      }
      const quietTrace = runShippedPipeline(quietD3, sr);
      const quietHits = quietTrace.filter((p) => p.activeStringId === "D3" && p.cents !== null);
      expect(quietHits.length, `quiet D3 @ ${sr}`).toBeGreaterThan(10);
    }
  });

  it("BUG A2: full -120 -> 0 -> +120 cent sweep moves rendered dotX strictly monotonically with ZERO +/-50c hard wall", () => {
    const sr = 48_000;
    const targetHz = 195.9977; // G3
    const durationSec = 4.0;
    const len = Math.floor(sr * durationSec);
    const signal = new Float32Array(len);
    const harms = [0.4, 1.0, 0.75, 0.45, 0.25];
    const phases = harms.map((_, i) => i * 0.5);

    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const cents = -120 + 240 * (t / durationSec);
      const f0 = targetHz * 2 ** (cents / 1200);
      let v = 0;
      for (let h = 0; h < harms.length; h += 1) {
        phases[h] += (2 * Math.PI * f0 * (h + 1)) / sr;
        v += harms[h] * Math.sin(phases[h]);
      }
      signal[i] = v * 0.16;
    }

    const trace = runShippedPipeline(signal, sr, { viewportWidth: 390, viewportHeight: 844, dpr: 3 });
    const pts = trace.filter((p) => p.tMs >= 200 && p.drawn.dotX !== null);
    expect(pts.length).toBeGreaterThan(120);

    // Every single frame must stay on G3 and stay inside the meter bounds.
    const center = pts[0].drawn.meterCenterX;
    const radius = pts[0].drawn.meterRadiusPx;
    for (const p of pts) {
      expect(p.activeStringId).toBe("G3");
      expect(Math.abs(p.drawn.dotX! - center)).toBeLessThanOrEqual(radius + 1);
    }

    // Check monotonic motion well beyond +/-50 cents (ZERO hard wall at +/-50 cents!).
    const atNeg100 = pts.find((p) => (p.cents ?? 0) >= -100 && (p.cents ?? 0) <= -90)!;
    const atNeg50 = pts.find((p) => (p.cents ?? 0) >= -52 && (p.cents ?? 0) <= -45)!;
    const atZero = pts.find((p) => Math.abs(p.cents ?? 999) <= 4)!;
    const atPos50 = pts.find((p) => (p.cents ?? 0) >= 45 && (p.cents ?? 0) <= 52)!;
    const atPos100 = pts.find((p) => (p.cents ?? 0) >= 90 && (p.cents ?? 0) <= 102)!;

    expect(atNeg100).toBeDefined();
    expect(atNeg50).toBeDefined();
    expect(atZero).toBeDefined();
    expect(atPos50).toBeDefined();
    expect(atPos100).toBeDefined();

    // Must move significantly between -100 and -50 AND between +50 and +100!
    expect(atNeg50.drawn.dotX! - atNeg100.drawn.dotX!).toBeGreaterThan(10);
    expect(atZero.drawn.dotX! - atNeg50.drawn.dotX!).toBeGreaterThan(40);
    expect(atPos50.drawn.dotX! - atZero.drawn.dotX!).toBeGreaterThan(40);
    expect(atPos100.drawn.dotX! - atPos50.drawn.dotX!).toBeGreaterThan(10);

    // Monotonicity across every consecutive rendered frame.
    let minDelta = Infinity;
    for (let i = 1; i < pts.length; i += 1) {
      minDelta = Math.min(minDelta, pts[i].drawn.dotX! - pts[i - 1].drawn.dotX!);
    }
    expect(minDelta).toBeGreaterThan(-0.5);
  });

  it("BUG A3: expires stale 84->1000Hz frames, never carries lock across silence gaps, clears cents on pending switch, and expires manual mode via watchdog", () => {
    const preset = STANDARD_E;
    const makeVoiced = (hz: number, tMs: number): AnalysisFrame => ({
      hz,
      rawHz: hz,
      clarity: 0.96,
      confidence: 0.96,
      voiced: true,
      status: "voiced",
      rmsDb: -18,
      shortRmsDb: -18,
      slowRmsDb: -30,
      onset: false,
      amplitude: 0.2,
      sampleWindow: 4096,
      stableTail: true,
      timestampMs: tMs,
    });

    // 1. 84 Hz then 1000 Hz every 20 ms through 5120 ms
    const s1 = createInitialState(preset);
    applyAnalysisFrame(s1, makeVoiced(84, 100), preset, 100);
    applyAnalysisFrame(s1, makeVoiced(84, 120), preset, 120);
    expect(s1.activeStringId).toBe("E2");
    expect(s1.lastGoodFrameAtMs).toBe(120);

    for (let t = 140; t <= 5120; t += 20) {
      applyAnalysisFrame(s1, makeVoiced(1000, t), preset, t);
      expect(s1.strings.E2.cents).toBeNull();
      expect(s1.lastGoodFrameAtMs).toBe(120);
    }
    expect(s1.activeStringId).toBeNull();

    // 2. 100 ms E2 -> 400 ms silence -> E2 (ZERO lock carried across gap)
    const s2 = createInitialState(preset);
    for (let t = 100; t <= 220; t += 20) {
      applyAnalysisFrame(s2, makeVoiced(82.4069, t), preset, t);
    }
    expect(s2.strings.E2.lockStartedMs).not.toBeNull();
    applyAnalysisFrame(
      s2,
      { ...makeVoiced(0, 400), voiced: false, status: "unvoiced", clarity: 0, rmsDb: -80 },
      preset,
      400,
    );
    expect(s2.strings.E2.lockStartedMs).toBeNull();
    expect(s2.strings.E2.cents).toBeNull();
    const res = applyAnalysisFrame(s2, makeVoiced(82.4069, 650), preset, 650);
    expect(res.lockedStringId).toBeNull();
    expect(s2.strings.E2.liveLocked).toBe(false);

    // 3. Pending switch E2 -> 110 Hz (ZERO +500c old-string readings!)
    const s3 = createInitialState(preset);
    applyAnalysisFrame(s3, makeVoiced(82.4069, 80), preset, 80);
    applyAnalysisFrame(s3, makeVoiced(82.4069, 100), preset, 100);
    expect(s3.activeStringId).toBe("E2");

    applyAnalysisFrame(s3, makeVoiced(110, 121), preset, 121);
    expect(s3.activeStringId).toBe("E2");
    expect(s3.strings.E2.cents).toBeNull();

    applyAnalysisFrame(s3, makeVoiced(110, 142), preset, 142);
    expect(s3.activeStringId).toBe("E2");
    expect(s3.strings.E2.cents).toBeNull();

    applyAnalysisFrame(s3, makeVoiced(110, 163), preset, 163);
    expect(s3.activeStringId).toBe("A2");
    expect(Math.abs(s3.strings.A2.cents ?? 999)).toBeLessThan(0.5);

    // 4. Independent 120 ms watchdog expires BOTH auto and manual live dots
    const s4 = createInitialState(preset);
    setManualTarget(s4, preset, "D3", 0);
    applyAnalysisFrame(s4, makeVoiced(146.8324, 100), preset, 100);
    expect(s4.strings.D3.cents).not.toBeNull();
    expect(expireStaleReadings(s4, preset, 225)).toBe(true);
    expect(s4.strings.D3.cents).toBeNull();
    expect(s4.manualTargetStringId).toBe("D3");
    expect(s4.activeStringId).toBe("D3");
  });

  it("maintains <= 0.5 cent 44.1 kHz vs 48 kHz parity, chromatic mode accuracy, and < 1 ms/hop worklet CPU", () => {
    for (const str of STANDARD_E.strings) {
      const p44 = synthModalGuitarPluck(str.hz, 44_100, 1.0, {
        attackCents: 0,
        stiffnessB: 0.0001,
        seed: 55,
      });
      const p48 = synthModalGuitarPluck(str.hz, 48_000, 1.0, {
        attackCents: 0,
        stiffnessB: 0.0001,
        seed: 55,
      });

      const t44 = runShippedPipeline(p44.signal, 44_100).filter((p) => p.tMs >= 300 && p.cents !== null);
      const t48 = runShippedPipeline(p48.signal, 48_000).filter((p) => p.tMs >= 300 && p.cents !== null);

      expect(t44.length).toBeGreaterThan(20);
      expect(t48.length).toBeGreaterThan(20);
      expect(t44.every((p) => p.activeStringId === str.id)).toBe(true);
      expect(t48.every((p) => p.activeStringId === str.id)).toBe(true);

      const med44 = median(t44.map((p) => p.rawCents!));
      const med48 = median(t48.map((p) => p.rawCents!));
      expect(Math.abs(med44 - med48), `${str.id} 44.1 vs 48 kHz parity`).toBeLessThanOrEqual(0.5);
    }

    // Chromatic mode check (F#3 = 184.997 Hz + 12 cents)
    const fs3Hz = 184.9972 * 2 ** (12 / 1200);
    const { signal: chromSig } = synthModalGuitarPluck(fs3Hz, 48_000, 0.8, {
      attackCents: 0,
      stiffnessB: 0,
    });
    const chromTrace = runShippedPipeline(chromSig, 48_000, { preset: chromaticPreset });
    const chromSettled = chromTrace.filter((p) => p.tMs >= 300 && p.cents !== null);
    expect(chromSettled.length).toBeGreaterThan(15);
    expect(chromSettled.at(-1)!.activeLabel).toBe("F#3");
    expect(Math.abs((chromSettled.at(-1)!.cents ?? 0) - 12)).toBeLessThan(1.0);

    // Worklet CPU benchmark: warm up V8 JIT for 0.3s, then measure steady-state ms/hop (< 1.0 ms).
    const { processor, posted } = instantiateShippedWorklet(48_000, {
      targets: STANDARD_E.strings.map((s) => ({ id: s.id, hz: s.hz })),
    });
    const { signal: benchSig } = synthModalGuitarPluck(82.4069, 48_000, 2.0, {
      attackCents: 20,
      stiffnessB: 0.0001,
    });
    const out = new Float32Array(128);
    const warmupSamples = Math.floor(48_000 * 0.3);
    for (let o = 0; o + 128 <= warmupSamples; o += 128) {
      processor.process([[benchSig.subarray(o, o + 128)]], [[out]]);
    }
    posted.length = 0;
    const t0 = nodePerf.now();
    for (let o = 0; o + 128 <= benchSig.length; o += 128) {
      processor.process([[benchSig.subarray(o, o + 128)]], [[out]]);
    }
    const elapsedMs = nodePerf.now() - t0;
    const msPerHop = elapsedMs / Math.max(1, posted.length);
    expect(posted.length).toBeGreaterThan(80);
    expect(msPerHop).toBeLessThan(1.0);
  });
});
