import { describe, expect, it } from "vitest";

import {
  applyAnalysisFrame,
  createInitialState,
  expireStaleReadings,
  setManualTarget,
} from "../../src/app/state";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";
import type { AnalysisFrame } from "../../src/audio/frame-protocol";

function makeFrame(hz: number, overrides: Partial<AnalysisFrame> = {}): AnalysisFrame {
  return {
    hz,
    clarity: 0.96,
    voiced: hz > 0,
    status: hz > 0 ? "voiced" : "unvoiced",
    rmsDb: -18,
    shortRmsDb: -18,
    slowRmsDb: -32,
    onset: false,
    amplitude: 0.25,
    sampleWindow: 4096,
    stableTail: true,
    timestampMs: 0,
    ...overrides,
  };
}

describe("string selection and switching", () => {
  it("requires three steady frames before switching strings without onset and clears old cents while pending", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    for (let i = 0; i < 2; i += 1) {
      applyAnalysisFrame(state, makeFrame(110), preset, 200 + i * 20);
      expect(state.activeStringId).toBe("E2");
      expect(state.strings.E2.cents).toBeNull();
    }

    applyAnalysisFrame(state, makeFrame(110), preset, 240);
    expect(state.activeStringId).toBe("A2");
    expect(Math.abs(state.strings.A2.cents ?? Infinity)).toBeLessThan(0.5);
  });

  it("switches faster (2 frames) right after a fresh pluck onset", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";
    state.lastGoodFrameAtMs = 180;
    state.hasGoodFrame = true;

    applyAnalysisFrame(
      state,
      makeFrame(0, { onset: true, transientSuppressed: true, voiced: false, status: "transient" }),
      preset,
      200,
    );
    expect(state.activeStringId).toBe("E2");
    expect(state.strings.E2.cents).toBeNull();

    applyAnalysisFrame(state, makeFrame(329.6276), preset, 260);
    expect(state.activeStringId).toBe("E2");
    expect(state.strings.E2.cents).toBeNull();

    applyAnalysisFrame(state, makeFrame(329.6276), preset, 280);
    expect(state.activeStringId).toBe("E4");
  });

  it("acquires a deeply detuned string (-140 cents) cleanly without profile bias", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const detunedA2Hz = 110 * 2 ** (-140 / 1200);

    for (let i = 0; i < 3; i += 1) {
      applyAnalysisFrame(state, makeFrame(detunedA2Hz), preset, 200 + i * 20);
    }

    expect(state.activeStringId).toBe("A2");
    expect(Math.abs((state.strings.A2.cents ?? 0) - -140)).toBeLessThan(1);
  });

  it("clears live cents and does not refresh lastGoodFrameAtMs on out-of-range frequencies", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    const g3Hz = 195.9977;

    applyAnalysisFrame(state, makeFrame(g3Hz), preset, 100);
    applyAnalysisFrame(state, makeFrame(g3Hz), preset, 120);
    expect(state.activeStringId).toBe("G3");
    expect(state.lastGoodFrameAtMs).toBe(120);
    expect(state.strings.G3.cents).not.toBeNull();

    // Out-of-range frequencies (> 250 cents) must clear live cents and never refresh freshness timer.
    applyAnalysisFrame(state, makeFrame(59), preset, 140);
    applyAnalysisFrame(state, makeFrame(1000), preset, 160);
    expect(state.activeStringId).toBe("G3");
    expect(state.strings.G3.cents).toBeNull();
    expect(state.lastGoodFrameAtMs).toBe(120);

    // Continued out-of-range frames past 900 ms expire the stale active string too.
    applyAnalysisFrame(state, makeFrame(1000), preset, 1_100);
    expect(state.activeStringId).toBeNull();
  });

  it("respects manual target lock and expires its live reading cleanly on timeout", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    setManualTarget(state, preset, "D3", 0);

    for (let i = 0; i < 5; i += 1) {
      applyAnalysisFrame(state, makeFrame(195.9977), preset, 100 + i * 20);
    }

    expect(state.activeStringId).toBe("D3");
    expect(state.manualTargetStringId).toBe("D3");
    expect(state.strings.D3.cents).not.toBeNull();

    // Independent 120 ms watchdog expires live dot even in manual mode while keeping manual label.
    expireStaleReadings(state, preset, 350);
    expect(state.activeStringId).toBe("D3");
    expect(state.manualTargetStringId).toBe("D3");
    expect(state.strings.D3.cents).toBeNull();
  });

  it("clears stale active string after 900 ms of silence", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);

    applyAnalysisFrame(state, makeFrame(329.6276), preset, 100);
    applyAnalysisFrame(state, makeFrame(329.6276), preset, 120);
    expect(state.activeStringId).toBe("E4");

    applyAnalysisFrame(
      state,
      makeFrame(0, { clarity: 0, rmsDb: -80, voiced: false, status: "unvoiced" }),
      preset,
      1_050,
    );
    expect(state.activeStringId).toBeNull();
    expect(state.mode).toBe("probing");
  });
});
