import { readFileSync } from "node:fs";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { applyAnalysisFrame, createInitialState } from "../../src/app/state";
import { findPitchMpm } from "../../src/audio/dsp/mpm";
import type { AnalysisFrame } from "../../src/audio/frame-protocol";
import { centsBetween } from "../../src/audio/note-math";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";
import { centsToGuideShiftPx } from "../../src/ui/renderer";
import { buildRenderState } from "../../src/ui/scene";

const SAMPLE_RATES = [44_100, 48_000] as const;

const GUITAR_AND_BASS_NOTES = [
  { id: "E1", hz: 41.2034 },
  { id: "E2", hz: 82.4069 },
  { id: "A2", hz: 110.0 },
  { id: "D3", hz: 146.8324 },
  { id: "G3", hz: 195.9977 },
  { id: "B3", hz: 246.9417 },
  { id: "E4", hz: 329.6276 },
  { id: "A4", hz: 440.0 },
] as const;

const STANDARD_E_PRESET = guitarPresets[0];

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return (state / 0xffffffff) * 2 - 1;
  };
}

function synthTone(
  hz: number,
  sampleRate: number,
  length: number,
  harmonics: readonly number[],
  phaseOffset = 0.37,
): Float32Array {
  const signal = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    let value = 0;
    for (let h = 0; h < harmonics.length; h += 1) {
      value += harmonics[h] * Math.sin(2 * Math.PI * hz * (h + 1) * t + phaseOffset + h * 0.7);
    }
    signal[i] = value * 0.16;
  }
  return signal;
}

function synthPluck(
  hz: number,
  sampleRate: number,
  seconds: number,
  options: {
    harmonics?: readonly number[];
    decayRate?: number;
    pluckBendCents?: number;
    bendDecaySec?: number;
    pickNoiseAmp?: number;
    snrDb?: number;
    hum50Amp?: number;
    seed?: number;
  } = {},
): Float32Array {
  const harmonics = options.harmonics ?? [0.4, 1.0, 0.85, 0.5, 0.25];
  const decayRate = options.decayRate ?? 1.4;
  const pluckBendCents = options.pluckBendCents ?? 0;
  const bendDecaySec = options.bendDecaySec ?? 0.06;
  const pickNoiseAmp = options.pickNoiseAmp ?? 0;
  const hum50Amp = options.hum50Amp ?? 0;
  const rand = makePrng(options.seed ?? 1337);

  const length = Math.floor(sampleRate * seconds);
  const clean = new Float32Array(length);
  const phases = harmonics.map((_, idx) => idx * 0.8);
  let sigEnergy = 0;

  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const env = (1 - Math.exp(-t / 0.004)) * Math.exp(-t * decayRate);
    const f0 = hz * 2 ** ((pluckBendCents * Math.exp(-t / bendDecaySec)) / 1200);
    let sample = 0;
    for (let h = 0; h < harmonics.length; h += 1) {
      phases[h] += (2 * Math.PI * f0 * (h + 1)) / sampleRate;
      sample += harmonics[h] * Math.sin(phases[h]);
    }
    const v = sample * env * 0.15;
    clean[i] = v;
    sigEnergy += v * v;
  }

  const sigRms = Math.sqrt(sigEnergy / Math.max(1, length));
  const noiseAmp =
    options.snrDb !== undefined ? sigRms * 10 ** (-options.snrDb / 20) * Math.sqrt(3) : 0;

  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const pick = pickNoiseAmp > 0 ? pickNoiseAmp * Math.exp(-t / 0.012) * rand() : 0;
    const noise = noiseAmp > 0 ? noiseAmp * rand() : 0;
    const hum = hum50Amp > 0 ? hum50Amp * Math.sin(2 * Math.PI * 50 * t) : 0;
    out[i] = clean[i] + pick + noise + hum;
  }
  return out;
}

interface PipelinePoint {
  tMs: number;
  frame: AnalysisFrame;
  activeStringId: string | null;
  cents: number | null;
  inTune: boolean;
  locked: boolean;
  dotShiftPx: number | null;
}

function runWorkletPipeline(
  signal: Float32Array,
  sampleRate: number,
  preset = STANDARD_E_PRESET,
  processorOptions: Record<string, unknown> = {},
): PipelinePoint[] {
  let ProcessorClass!: new (options: unknown) => {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  };
  const posted: AnalysisFrame[] = [];
  const context = {
    console,
    sampleRate,
    currentTime: 0,
    AudioWorkletProcessor: class {
      port = { postMessage: (msg: AnalysisFrame) => posted.push(msg), onmessage: null };
    },
    registerProcessor: (_name: string, cls: typeof ProcessorClass) => {
      ProcessorClass = cls;
    },
  };
  vm.createContext(context);
  vm.runInContext(readFileSync("public/worklets/tuner-processor.js", "utf8"), context);

  const processor = new ProcessorClass({
    processorOptions: {
      onsetThresholdDb: 6,
      onsetDebounceMs: 100,
      minHz: 55,
      maxHz: 1600,
      ...processorOptions,
    },
  });

  const state = createInitialState(preset);
  const out = new Float32Array(128);
  const trace: PipelinePoint[] = [];
  let cursor = 0;

  for (let offset = 0; offset + 128 <= signal.length; offset += 128) {
    context.currentTime = offset / sampleRate;
    processor.process([[signal.slice(offset, offset + 128)]], [[out]]);
    while (cursor < posted.length) {
      const frame = posted[cursor];
      cursor += 1;
      applyAnalysisFrame(state, frame, preset, frame.timestampMs);
      const renderState = buildRenderState(state, preset, false, frame.timestampMs);
      const active = renderState.strings.find((s) => s.active) ?? null;
      trace.push({
        tMs: frame.timestampMs,
        frame,
        activeStringId: active?.id ?? null,
        cents: active?.cents ?? null,
        inTune: active?.inTune ?? false,
        locked: active?.locked ?? false,
        dotShiftPx: active && active.cents !== null ? centsToGuideShiftPx(active.cents) : null,
      });
    }
  }
  return trace;
}

describe("deterministic DSP accuracy and UI dot tracking", () => {
  it("achieves < 0.5 cent error and 0 octave errors on pure tones (41 Hz to 1568 Hz) and rich 2x-harmonic strings at 44.1 kHz and 48 kHz", () => {
    const pureFreqs = [
      41.2034, 55.0, 73.4162, 82.4069, 110.0, 146.8324, 195.9977, 246.9417,
      329.6276, 440.0, 659.255, 880.0, 1174.66, 1567.98,
    ];
    const harmonicProfiles: Array<[string, readonly number[]]> = [
      ["2x-strong-h2-h3", [0.45, 1.0, 0.95, 0.5, 0.25]],
      ["weak-f0-phone-mic", [0.05, 0.5, 1.0, 0.6, 0.3]],
      ["weak-f0-strong-h2", [0.1, 1.0, 0.15, 0.5, 0.1]],
      ["missing-f0-h2-h3-h4", [0.0, 1.0, 0.85, 0.55, 0.3]],
    ];

    for (const sr of SAMPLE_RATES) {
      let maxPureErr = 0;
      for (const hz of pureFreqs) {
        const buf = synthTone(hz, sr, 4096, [1]);
        const est = findPitchMpm(buf, sr, { minHz: 32, maxHz: 1650 });
        expect(est.hz).toBeGreaterThan(0);
        const err = Math.abs(centsBetween(est.hz, hz));
        maxPureErr = Math.max(maxPureErr, err);
        expect(err, `pure ${hz}Hz @ ${sr}`).toBeLessThan(0.5);
      }
      expect(maxPureErr).toBeLessThan(0.5);

      let maxHarmonicErr = 0;
      let octaveErrors = 0;
      for (const note of GUITAR_AND_BASS_NOTES) {
        for (const [profileName, harms] of harmonicProfiles) {
          const buf = synthTone(note.hz, sr, 4096, harms);
          const est = findPitchMpm(buf, sr, { minHz: 32, maxHz: 1650 });
          expect(est.hz, `${note.id} ${profileName} @ ${sr}`).toBeGreaterThan(0);
          const err = Math.abs(centsBetween(est.hz, note.hz));
          if (err > 100) octaveErrors += 1;
          maxHarmonicErr = Math.max(maxHarmonicErr, err);
          expect(err, `${note.id} ${profileName} @ ${sr}`).toBeLessThan(1.0);
        }
      }
      expect(octaveErrors).toBe(0);
      expect(maxHarmonicErr).toBeLessThan(0.5);
    }
  });

  it("tracks detuned static offsets (-25, -12, -5, -2, 0, +2, +5, +12, +25 cents) with < 1 cent error and zero static offset lock", () => {
    const offsets = [-25, -12, -5, -2, 0, 2, 5, 12, 25];

    for (const sr of SAMPLE_RATES) {
      for (const stringDef of STANDARD_E_PRESET.strings) {
        const measuredDots: number[] = [];
        for (const offset of offsets) {
          const playedHz = stringDef.hz * 2 ** (offset / 1200);
          const signal = synthTone(playedHz, sr, Math.floor(sr * 0.45), [0.35, 1.0, 0.85, 0.5, 0.25]);
          const trace = runWorkletPipeline(signal, sr);
          const settled = trace.filter((p) => p.tMs >= 250 && p.cents !== null);
          expect(settled.length, `${stringDef.id} ${offset}c @ ${sr}`).toBeGreaterThan(0);

          const last = settled.at(-1)!;
          expect(last.activeStringId).toBe(stringDef.id);
          expect(Math.abs((last.cents ?? 999) - offset)).toBeLessThan(1.0);
          measuredDots.push(last.dotShiftPx!);
        }

        // Dot positions must strictly increase from -25c to +25c with no flat static lock.
        for (let i = 1; i < measuredDots.length; i += 1) {
          expect(measuredDots[i]).toBeGreaterThan(measuredDots[i - 1] + 0.5);
        }
      }
    }
  });

  it("tracks a continuous 3-second tuning-peg glide (-40c to +40c) smoothly and monotonically through 0 cents", () => {
    const sr = 48_000;
    const durationSec = 3.0;
    const totalSamples = Math.floor(sr * durationSec);
    const harmonics = [0.3, 1.0, 0.85, 0.5, 0.25];
    const rand = makePrng(4242);

    for (const stringId of ["E2", "G3", "E4"] as const) {
      const target = STANDARD_E_PRESET.strings.find((s) => s.id === stringId)!;
      const signal = new Float32Array(totalSamples);
      const phases = harmonics.map((_, idx) => idx * 0.6);

      for (let i = 0; i < totalSamples; i += 1) {
        const t = i / sr;
        const trueCents = -40 + 80 * (t / durationSec);
        const f0 = target.hz * 2 ** (trueCents / 1200);
        let v = 0;
        for (let h = 0; h < harmonics.length; h += 1) {
          phases[h] += (2 * Math.PI * f0 * (h + 1)) / sr;
          v += harmonics[h] * Math.sin(phases[h]);
        }
        signal[i] = v * 0.16 + rand() * 0.004;
      }

      const trace = runWorkletPipeline(signal, sr);
      const activePoints = trace.filter((p) => p.tMs >= 200 && p.cents !== null);
      expect(activePoints.length).toBeGreaterThan(80);

      // Every single active point must stay on the right string with zero jumps or static sticking.
      let maxStepDrop = 0;
      let maxJump = 0;
      let maxTrackingErr = 0;
      let sawInTune = false;
      let sawUnlockedAfterInTune = false;

      for (let i = 0; i < activePoints.length; i += 1) {
        const p = activePoints[i];
        expect(p.activeStringId).toBe(stringId);
        // Expected lag is half the 4096-sample window (~43 ms) + 1-hop median + EMA (~40 ms) ~ 95 ms.
        const effectiveT = Math.max(0, (p.tMs - 95) / 1000);
        const expectedCents = -40 + 80 * (effectiveT / durationSec);
        maxTrackingErr = Math.max(maxTrackingErr, Math.abs((p.cents ?? 0) - expectedCents));

        if (p.inTune) sawInTune = true;
        if (sawInTune && !p.inTune && (p.cents ?? 0) > 10) {
          sawUnlockedAfterInTune = true;
        }

        if (i > 0) {
          const delta = (p.dotShiftPx ?? 0) - (activePoints[i - 1].dotShiftPx ?? 0);
          maxStepDrop = Math.min(maxStepDrop, delta);
          maxJump = Math.max(maxJump, Math.abs(delta));
        }
      }

      expect(maxTrackingErr).toBeLessThan(3.5);
      expect(maxJump).toBeLessThan(2.5);
      expect(maxStepDrop).toBeGreaterThan(-0.4);
      expect(sawInTune).toBe(true);
      expect(sawUnlockedAfterInTune).toBe(true);
      // Starts clearly flat (negative dot) and finishes clearly sharp (positive dot).
      expect(activePoints[0].dotShiftPx!).toBeLessThan(-18);
      expect(activePoints.at(-1)!.dotShiftPx!).toBeGreaterThan(18);
    }
  });

  it("remains stable through pluck transient, decay, noisy room (SNR 15-20 dB), 50 Hz hum, and clears on silence", () => {
    const sr = 48_000;
    for (const snrDb of [20, 15]) {
      const target = STANDARD_E_PRESET.strings[0]; // E2
      const pluck = synthPluck(target.hz, sr, 0.9, {
        harmonics: [0.15, 0.85, 1.0, 0.6, 0.3],
        pluckBendCents: 12,
        bendDecaySec: 0.05,
        pickNoiseAmp: 0.1,
        snrDb,
        hum50Amp: 0.0025,
        seed: snrDb * 101,
      });
      const silence = new Float32Array(Math.floor(sr * 1.2));
      const combined = new Float32Array(pluck.length + silence.length);
      combined.set(pluck, 0);
      combined.set(silence, pluck.length);

      const trace = runWorkletPipeline(combined, sr);
      const sustain = trace.filter((p) => p.tMs >= 250 && p.tMs <= 700 && p.activeStringId !== null);
      expect(sustain.length).toBeGreaterThan(10);
      for (const p of sustain) {
        expect(p.activeStringId).toBe("E2");
        expect(Math.abs(p.cents ?? 999)).toBeLessThan(4.5);
      }

      // After 1.2s of silence, stale active string must clear cleanly.
      const end = trace.at(-1)!;
      expect(end.activeStringId).toBeNull();
      expect(end.cents).toBeNull();
    }
  });

  it("switches crisply across rapid E2 -> A2 -> D3 -> E4 string plucks without sticking on the old note", () => {
    const sr = 48_000;
    const sequence = ["E2", "A2", "D3", "E4"] as const;
    const segmentSec = 0.65;
    const chunks = sequence.map((id, idx) => {
      const target = STANDARD_E_PRESET.strings.find((s) => s.id === id)!;
      return synthPluck(target.hz, sr, segmentSec, {
        harmonics: id === "E2" ? [0.08, 0.6, 1.0, 0.6, 0.3] : [0.35, 1.0, 0.8, 0.4],
        pickNoiseAmp: 0.08,
        seed: 500 + idx,
      });
    });

    const total = new Float32Array(chunks.reduce((sum, c) => sum + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      total.set(chunk, offset);
      offset += chunk.length;
    }

    const trace = runWorkletPipeline(total, sr);
    sequence.forEach((expectedId, idx) => {
      const segStartMs = idx * segmentSec * 1000;
      const segEndMs = (idx + 1) * segmentSec * 1000;
      const hits = trace.filter(
        (p) => p.tMs >= segStartMs && p.tMs <= segEndMs && p.activeStringId === expectedId,
      );
      expect(hits.length, `expected rapid switch to ${expectedId}`).toBeGreaterThan(10);
      // Re-acquisition within 220 ms of plucking the new string.
      expect(hits[0].tMs - segStartMs, `switch latency to ${expectedId}`).toBeLessThan(220);
      const settled = hits.at(-1)!;
      expect(Math.abs(settled.cents ?? 999)).toBeLessThan(1.5);
    });
  });

  it("maintains < 0.05 cent parity between src/audio/dsp/mpm.ts and public/worklets/tuner-processor.js", () => {
    const sr = 48_000;
    let estimateInWorklet!: (input: Float32Array, sampleRate: number, minHz: number, maxHz: number) => {
      hz: number;
      clarity: number;
    };
    const context: Record<string, unknown> = {
      console,
      sampleRate: sr,
      currentTime: 0,
      AudioWorkletProcessor: class {
        port = { postMessage: () => undefined, onmessage: null };
      },
      registerProcessor: () => undefined,
    };
    vm.createContext(context);
    vm.runInContext(readFileSync("public/worklets/tuner-processor.js", "utf8"), context);
    estimateInWorklet = context.estimatePitchMpm as typeof estimateInWorklet;

    for (const note of GUITAR_AND_BASS_NOTES) {
      const buf = synthTone(note.hz, sr, 4096, [0.2, 1.0, 0.85, 0.5]);
      const tsEst = findPitchMpm(buf, sr, { minHz: 32, maxHz: 1650 });
      const workletEst = estimateInWorklet(buf, sr, 32, 1650);
      expect(Math.abs(centsBetween(tsEst.hz, workletEst.hz))).toBeLessThan(0.05);
    }
  });
});
