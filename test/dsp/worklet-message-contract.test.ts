import { readFileSync } from "node:fs";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

const SAMPLE_RATE = 44_100;
const LOW_E_HZ = 82.4069;
const B3_HZ = 246.9417;
const D4_HZ = 293.6648;
const E4_HZ = 329.6276;

interface PostedFrame {
  hz: number;
  rawHz: number;
  clarity: number;
  confidence: number;
  rmsDb: number;
  onset: boolean;
  lowConfidence: boolean;
  stableTail: boolean;
  transientSuppressed: boolean;
  sampleWindow: number;
  timestampMs: number;
}

function createWorkletHarness(sampleRate = SAMPLE_RATE, processorOptions: Record<string, unknown> = {}) {
  let ProcessorClass!: new (options: unknown) => {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  };
  const posted: PostedFrame[] = [];
  const context = {
    console,
    sampleRate,
    currentTime: 0,
    AudioWorkletProcessor: class {
      port = { postMessage: (message: PostedFrame) => posted.push(message), onmessage: null };
    },
    registerProcessor: (_name: string, cls: typeof ProcessorClass) => {
      ProcessorClass = cls;
    },
  };
  vm.createContext(context);
  vm.runInContext(readFileSync("public/worklets/tuner-processor.js", "utf8"), context);
  const processor = new ProcessorClass({ processorOptions });
  return { processor, posted, context };
}

function makePluck(
  frequency: number,
  seconds: number,
  harmonics: readonly number[],
  sampleRate = SAMPLE_RATE,
): Float32Array {
  const length = Math.floor(sampleRate * seconds);
  const signal = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.exp(-t * 1.6);
    let sample = 0;
    harmonics.forEach((weight, index) => {
      sample += weight * Math.sin(2 * Math.PI * frequency * (index + 1) * t + index * 0.5);
    });
    signal[i] = sample * envelope * 0.14;
  }
  return signal;
}

function feedSignal(
  harness: ReturnType<typeof createWorkletHarness>,
  signal: Float32Array,
  sampleRate = SAMPLE_RATE,
  startSample = 0,
): number {
  const output = new Float32Array(128);
  let cursor = startSample;
  for (let offset = 0; offset + 128 <= signal.length; offset += 128) {
    harness.context.currentTime = cursor / sampleRate;
    harness.processor.process([[signal.slice(offset, offset + 128)]], [[output]]);
    cursor += 128;
  }
  return cursor;
}

describe("production worklet frame contract", () => {
  it("reports exact F0 and stableTail on harmonic E4 without target snapping", () => {
    const harness = createWorkletHarness(SAMPLE_RATE);
    const signal = makePluck(E4_HZ, 0.8, [0.42, 1, 0.78, 0.55, 0.34]);
    feedSignal(harness, signal);

    const stableFrames = harness.posted.filter((frame) => frame.stableTail && frame.hz > 0);
    const last = stableFrames.at(-1);

    expect(last).toBeDefined();
    expect(Math.abs(1200 * Math.log2((last?.hz ?? 0) / E4_HZ))).toBeLessThan(0.5);
    expect(Math.abs(1200 * Math.log2((last?.rawHz ?? 0) / E4_HZ))).toBeLessThan(0.5);
    expect(last?.clarity).toBeGreaterThan(0.95);
    expect(last?.sampleWindow).toBe(4096);
  });

  it("rejects single-frame octave glitches without corrupting frame.hz or stableTail", () => {
    const harness = createWorkletHarness(SAMPLE_RATE);
    let calls = 0;
    (harness.context as Record<string, unknown>).estimatePitchMpm = () => {
      calls += 1;
      return {
        hz: calls % 4 === 0 ? E4_HZ * 2 : E4_HZ,
        clarity: 0.96,
        period: SAMPLE_RATE / E4_HZ,
      };
    };

    const signal = makePluck(E4_HZ, 0.6, [0.42, 1, 0.78, 0.55, 0.34]);
    feedSignal(harness, signal);

    const emittedHz = harness.posted.filter((frame) => frame.hz > 0).map((frame) => frame.hz);
    expect(emittedHz.length).toBeGreaterThan(0);
    for (const hz of emittedHz) {
      expect(Math.abs(1200 * Math.log2(hz / E4_HZ))).toBeLessThan(2);
    }
  });

  it("keeps B3 and D4 exact without slipping onto lower octaves or other strings", () => {
    for (const freq of [B3_HZ, D4_HZ]) {
      const harness = createWorkletHarness(SAMPLE_RATE);
      const signal = makePluck(freq, 0.8, [0.42, 1, 0.78, 0.55, 0.34]);
      feedSignal(harness, signal);

      const stableFrames = harness.posted.filter((frame) => frame.stableTail && frame.hz > 0);
      expect(stableFrames.length).toBeGreaterThan(0);
      for (const frame of stableFrames) {
        expect(Math.abs(1200 * Math.log2(frame.hz / freq))).toBeLessThan(0.5);
      }
    }
  });

  it("recovers weak-fundamental E2 directly and switches crisply to E4 on new pluck", () => {
    const harness = createWorkletHarness(SAMPLE_RATE, { onsetThresholdDb: 6, onsetDebounceMs: 100 });
    const lowESig = makePluck(LOW_E_HZ, 0.5, [0.05, 0.4, 1, 0.5, 0.25]);
    const highESig = makePluck(E4_HZ, 0.5, [0.5, 1, 0.7, 0.4]);

    const cursor = feedSignal(harness, lowESig, SAMPLE_RATE, 0);
    const lowEValid = harness.posted.filter((frame) => !frame.lowConfidence && frame.hz > 0);
    expect(lowEValid.length).toBeGreaterThan(0);
    expect(lowEValid[0].timestampMs).toBeLessThan(160);
    expect(Math.abs(1200 * Math.log2(lowEValid[0].hz / LOW_E_HZ))).toBeLessThan(1.0);

    const switchMs = (cursor / SAMPLE_RATE) * 1000;
    const beforeSwitch = harness.posted.length;
    feedSignal(harness, highESig, SAMPLE_RATE, cursor);

    const highEValid = harness.posted
      .slice(beforeSwitch)
      .filter((frame) => !frame.lowConfidence && frame.hz > 0 && Math.abs(1200 * Math.log2(frame.hz / E4_HZ)) < 2);
    expect(highEValid.length).toBeGreaterThan(0);
    expect(highEValid[0].timestampMs - switchMs).toBeLessThan(140);
  });

  it("emits hz=0 during silence and never repeats stale frozen frequencies", () => {
    const harness = createWorkletHarness(SAMPLE_RATE);
    const pluck = makePluck(LOW_E_HZ, 0.35, [0.4, 1, 0.8, 0.4]);
    const silence = new Float32Array(Math.floor(SAMPLE_RATE * 0.4));
    const combined = new Float32Array(pluck.length + silence.length);
    combined.set(pluck, 0);
    combined.set(silence, pluck.length);

    feedSignal(harness, combined);
    const tailFrames = harness.posted.filter((frame) => frame.timestampMs >= 500);
    expect(tailFrames.length).toBeGreaterThan(0);
    for (const frame of tailFrames) {
      expect(frame.hz).toBe(0);
      expect(frame.lowConfidence).toBe(true);
    }
  });
});
