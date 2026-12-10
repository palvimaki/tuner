import { describe, expect, it } from "vitest";

import { applyAnalysisFrame, createInitialState, setManualTarget } from "../../src/app/state";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";
import type { AnalysisFrame } from "../../src/audio/frame-protocol";

function makeFrame(hz: number, overrides: Partial<AnalysisFrame> = {}): AnalysisFrame {
  return {
    hz,
    clarity: 0.96,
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
  it("requires three steady frames before switching strings without onset", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    for (let i = 0; i < 2; i += 1) {
      applyAnalysisFrame(state, makeFrame(110), preset, 200 + i * 25);
      expect(state.activeStringId).toBe("E2");
    }

    applyAnalysisFrame(state, makeFrame(110), preset, 250);
    expect(state.activeStringId).toBe("A2");
    expect(Math.abs(state.strings.A2.cents ?? Infinity)).toBeLessThan(0.5);
  });

  it("switches faster (2 frames) right after a fresh pluck onset", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    // Onset transient suppresses pitch update, records onset time.
    applyAnalysisFrame(state, makeFrame(0, { onset: true, transientSuppressed: true }), preset, 200);
    expect(state.activeStringId).toBe("E2");

    // Two post-transient voiced frames on E4 switch cleanly.
    applyAnalysisFrame(state, makeFrame(329.6276), preset, 260);
    expect(state.activeStringId).toBe("E2");
    applyAnalysisFrame(state, makeFrame(329.6276), preset, 285);
    expect(state.activeStringId).toBe("E4");
  });

  it("acquires a deeply detuned string (-140 cents) cleanly without profile bias", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const detunedA2Hz = 110 * 2 ** (-140 / 1200);

    for (let i = 0; i < 3; i += 1) {
      applyAnalysisFrame(state, makeFrame(detunedA2Hz), preset, 200 + i * 25);
    }

    expect(state.activeStringId).toBe("A2");
    expect(Math.abs((state.strings.A2.cents ?? 0) - -140)).toBeLessThan(1);
  });

  it("ignores out-of-range frequencies in auto mode instead of hijacking the active string dot", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    const g3Hz = 195.9977;

    applyAnalysisFrame(state, makeFrame(g3Hz), preset, 100);
    expect(state.activeStringId).toBe("G3");
    const centsBefore = state.strings.G3.cents;

    // 59 Hz subharmonic or 600 Hz stray tone is > 250 cents from every string.
    applyAnalysisFrame(state, makeFrame(59), preset, 125);
    applyAnalysisFrame(state, makeFrame(600), preset, 150);

    expect(state.activeStringId).toBe("G3");
    expect(state.strings.G3.cents).toBe(centsBefore);
  });

  it("respects manual target lock without switching to other strings", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    setManualTarget(state, preset, "D3", 0);

    for (let i = 0; i < 5; i += 1) {
      applyAnalysisFrame(state, makeFrame(195.9977), preset, 100 + i * 25);
    }

    expect(state.activeStringId).toBe("D3");
    expect(state.manualTargetStringId).toBe("D3");
  });

  it("clears stale active string after 900 ms of silence", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);

    applyAnalysisFrame(state, makeFrame(329.6276), preset, 100);
    expect(state.activeStringId).toBe("E4");

    applyAnalysisFrame(state, makeFrame(0, { clarity: 0, rmsDb: -80 }), preset, 1_050);
    expect(state.activeStringId).toBeNull();
    expect(state.mode).toBe("probing");
  });
});
