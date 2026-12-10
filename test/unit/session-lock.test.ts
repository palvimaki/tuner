import { describe, expect, it } from "vitest";

import { applyAnalysisFrame, createInitialState, setManualTarget } from "../../src/app/state";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";
import type { AnalysisFrame } from "../../src/audio/frame-protocol";

function hzAtCents(targetHz: number, cents: number): number {
  return targetHz * 2 ** (cents / 1200);
}

function makeFrame(hz: number, overrides: Partial<AnalysisFrame> = {}): AnalysisFrame {
  return {
    hz,
    clarity: 0.96,
    rmsDb: -18,
    shortRmsDb: -18,
    slowRmsDb: -32,
    onset: false,
    amplitude: 0.2,
    sampleWindow: 4096,
    stableTail: true,
    timestampMs: 0,
    ...overrides,
  };
}

describe("session lock and completion", () => {
  it("locks a string after sustained in-tune frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    let effect = applyAnalysisFrame(state, makeFrame(82.4069), preset, 0);
    expect(effect.lockedStringId).toBeNull();

    effect = applyAnalysisFrame(state, makeFrame(82.4069), preset, 600);
    expect(effect.lockedStringId).toBe("E2");
    expect(state.strings.E2.lockedInThisSession).toBe(true);
  });

  it("keeps the lock timer through small realistic pitch jitter", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const targetHz = 329.6276;

    applyAnalysisFrame(state, makeFrame(hzAtCents(targetHz, 0)), preset, 0);
    const effect = applyAnalysisFrame(state, makeFrame(hzAtCents(targetHz, 3.0)), preset, 600);

    expect(effect.lockedStringId).toBe("E4");
    expect(state.strings.E4.lockedInThisSession).toBe(true);
  });

  it("lets low E settle within its 6-cent tolerance and rejects 8 cents off", () => {
    const preset = guitarPresets[0];
    const targetHz = 82.4069;

    const okState = createInitialState(preset);
    okState.activeStringId = "E2";
    okState.mode = "latched";
    applyAnalysisFrame(okState, makeFrame(hzAtCents(targetHz, 5.0)), preset, 0);
    const locked = applyAnalysisFrame(okState, makeFrame(hzAtCents(targetHz, 4.8)), preset, 550);
    expect(locked.lockedStringId).toBe("E2");

    const farState = createInitialState(preset);
    farState.activeStringId = "E2";
    farState.mode = "latched";
    applyAnalysisFrame(farState, makeFrame(hzAtCents(targetHz, 8.2)), preset, 0);
    const rejected = applyAnalysisFrame(farState, makeFrame(hzAtCents(targetHz, 8.0)), preset, 560);
    expect(rejected.lockedStringId).toBeNull();
    expect(farState.strings.E2.lockedInThisSession).toBe(false);
  });

  it("unlocks a previously locked string if the user turns the peg out of tune", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";
    const targetHz = 82.4069;

    applyAnalysisFrame(state, makeFrame(targetHz), preset, 0);
    applyAnalysisFrame(state, makeFrame(targetHz), preset, 600);
    expect(state.strings.E2.lockedInThisSession).toBe(true);

    // Detune E2 to +20 cents across a few frames so smoothed cents clearly leaves tolerance.
    for (let i = 0; i < 6; i += 1) {
      applyAnalysisFrame(state, makeFrame(hzAtCents(targetHz, 20)), preset, 650 + i * 25);
    }

    expect(state.strings.E2.lockedInThisSession).toBe(false);
    expect(state.strings.E2.lockStartedMs).toBeNull();
    expect(state.strings.E2.cents ?? 0).toBeGreaterThan(15);
  });

  it("uses a slightly wider in-tune window for the B string and tighter for high E", () => {
    const preset = guitarPresets[0];
    const bState = createInitialState(preset);
    bState.activeStringId = "B3";
    bState.mode = "latched";
    const bHz = 246.9417;
    applyAnalysisFrame(bState, makeFrame(hzAtCents(bHz, 4.3)), preset, 0);
    const bEffect = applyAnalysisFrame(bState, makeFrame(hzAtCents(bHz, 4.2)), preset, 560);
    expect(bEffect.lockedStringId).toBe("B3");

    const eState = createInitialState(preset);
    eState.activeStringId = "E4";
    eState.mode = "latched";
    const eHz = 329.6276;
    applyAnalysisFrame(eState, makeFrame(hzAtCents(eHz, 4.8)), preset, 0);
    const eEffect = applyAnalysisFrame(eState, makeFrame(hzAtCents(eHz, 4.6)), preset, 560);
    expect(eEffect.lockedStringId).toBeNull();
  });

  it("requires consecutive stable in-tolerance frames and rejects transient or unstable frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const targetHz = 329.6276;

    // Transient frame never starts lock timer.
    applyAnalysisFrame(state, makeFrame(targetHz, { onset: true, transientSuppressed: true }), preset, 0);
    expect(state.strings.E4.lockStartedMs).toBeNull();

    // Unstable tail never starts lock timer.
    applyAnalysisFrame(state, makeFrame(targetHz, { stableTail: false }), preset, 100);
    applyAnalysisFrame(state, makeFrame(targetHz, { stableTail: false }), preset, 800);
    expect(state.strings.E4.lockedInThisSession).toBe(false);

    // Single stable frame is not enough; second frame past TUNE_LOCK_MS locks.
    expect(applyAnalysisFrame(state, makeFrame(targetHz), preset, 1_000).lockedStringId).toBeNull();
    expect(applyAnalysisFrame(state, makeFrame(targetHz), preset, 1_200).lockedStringId).toBeNull();
    expect(applyAnalysisFrame(state, makeFrame(targetHz), preset, 1_600).lockedStringId).toBe("E4");
  });

  it("keeps manual target fixed and does not lock an uncorrected octave harmonic", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    setManualTarget(state, preset, "E4", 0);

    applyAnalysisFrame(state, makeFrame(659.255), preset, 100);
    const effect = applyAnalysisFrame(state, makeFrame(659.255), preset, 900);

    expect(state.activeStringId).toBe("E4");
    expect(effect.lockedStringId).toBeNull();
    expect(state.strings.E4.lockedInThisSession).toBe(false);
    expect(Math.abs(state.strings.E4.cents ?? 0)).toBeGreaterThan(1_100);
  });

  it("clears stale active strings after 900 ms of low-confidence or silent frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    state.lastGoodFrameAtMs = 0;

    applyAnalysisFrame(state, makeFrame(0, { clarity: 0.2, rmsDb: -75 }), preset, 1_000);

    expect(state.activeStringId).toBeNull();
    expect(state.mode).toBe("probing");
    expect(state.strings.E4.cents).toBeNull();
  });

  it("fires completion once the last string locks", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    for (const stringDef of preset.strings.slice(0, -1)) {
      state.strings[stringDef.id].lockedInThisSession = true;
    }
    state.activeStringId = "E4";
    state.mode = "latched";

    applyAnalysisFrame(state, makeFrame(329.6276), preset, 0);
    const effect = applyAnalysisFrame(state, makeFrame(329.6276), preset, 600);

    expect(effect.completed).toBe(true);
    expect(state.mode).toBe("completed");
  });
});
