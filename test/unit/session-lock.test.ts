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
    voiced: hz > 0,
    status: hz > 0 ? "voiced" : "unvoiced",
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

function feedSteadyFrames(
  state: ReturnType<typeof createInitialState>,
  preset: (typeof guitarPresets)[number],
  hzFn: (step: number) => number,
  startMs: number,
  durationMs: number,
  stepMs = 20,
) {
  let lockedStringId: string | null = null;
  let completed = false;
  let step = 0;
  for (let t = startMs; t <= startMs + durationMs; t += stepMs) {
    const effect = applyAnalysisFrame(state, makeFrame(hzFn(step)), preset, t);
    if (effect.lockedStringId) lockedStringId = effect.lockedStringId;
    if (effect.completed) completed = true;
    step += 1;
  }
  return { lockedStringId, completed };
}

describe("session lock and completion", () => {
  it("locks a string after 500 ms of continuous in-tune frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    const before500 = feedSteadyFrames(state, preset, () => 82.4069, 0, 480);
    expect(before500.lockedStringId).toBeNull();
    expect(state.strings.E2.liveLocked).toBe(false);

    const after500 = applyAnalysisFrame(state, makeFrame(82.4069), preset, 500);
    expect(after500.lockedStringId).toBe("E2");
    expect(state.strings.E2.liveLocked).toBe(true);
    expect(state.strings.E2.lockedInThisSession).toBe(true);
  });

  it("keeps the lock timer through small realistic pitch jitter within +/-3 cents", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const targetHz = 329.6276;

    const result = feedSteadyFrames(
      state,
      preset,
      (step) => hzAtCents(targetHz, step % 2 === 0 ? -1.5 : 2.2),
      0,
      540,
    );

    expect(result.lockedStringId).toBe("E4");
    expect(state.strings.E4.lockedInThisSession).toBe(true);
  });

  it("uses +/-4 cents lock tolerance for low E2/A2 and rejects 5 cents off", () => {
    const preset = guitarPresets[0];
    const targetHz = 82.4069;

    const okState = createInitialState(preset);
    okState.activeStringId = "E2";
    okState.mode = "latched";
    const locked = feedSteadyFrames(okState, preset, () => hzAtCents(targetHz, 3.6), 0, 540);
    expect(locked.lockedStringId).toBe("E2");

    const farState = createInitialState(preset);
    farState.activeStringId = "E2";
    farState.mode = "latched";
    const rejected = feedSteadyFrames(farState, preset, () => hzAtCents(targetHz, 5.2), 0, 560);
    expect(rejected.lockedStringId).toBeNull();
    expect(farState.strings.E2.lockedInThisSession).toBe(false);
  });

  it("unlocks a previously locked string if the user turns the peg out of tune", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";
    const targetHz = 82.4069;

    feedSteadyFrames(state, preset, () => targetHz, 0, 540);
    expect(state.strings.E2.lockedInThisSession).toBe(true);
    expect(state.strings.E2.liveLocked).toBe(true);

    for (let i = 0; i < 6; i += 1) {
      applyAnalysisFrame(state, makeFrame(hzAtCents(targetHz, 20)), preset, 560 + i * 20);
    }

    expect(state.strings.E2.liveLocked).toBe(false);
    expect(state.strings.E2.lockedInThisSession).toBe(false);
    expect(state.strings.E2.lockStartedMs).toBeNull();
    expect(state.strings.E2.cents ?? 0).toBeGreaterThan(15);
  });

  it("never carries lock dwell across an unvoiced silence gap", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E2";
    state.mode = "latched";

    feedSteadyFrames(state, preset, () => 82.4069, 100, 260);
    expect(state.strings.E2.lockStartedMs).toBe(100);

    // Unvoiced gap at 400 ms must reset lockStartedMs immediately.
    applyAnalysisFrame(
      state,
      makeFrame(0, { voiced: false, status: "unvoiced", clarity: 0, rmsDb: -75 }),
      preset,
      400,
    );
    expect(state.strings.E2.lockStartedMs).toBeNull();
    expect(state.strings.E2.cents).toBeNull();

    // Resuming at 650 ms must start a brand-new 500 ms dwell (NOT lock immediately!).
    const effect = applyAnalysisFrame(state, makeFrame(82.4069), preset, 650);
    expect(effect.lockedStringId).toBeNull();
    expect(state.strings.E2.liveLocked).toBe(false);
    expect(state.strings.E2.lockStartedMs).toBe(650);
  });

  it("requires consecutive stable in-tolerance frames and rejects transient or unstable frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    const targetHz = 329.6276;

    applyAnalysisFrame(
      state,
      makeFrame(targetHz, { onset: true, transientSuppressed: true, voiced: false, status: "transient" }),
      preset,
      0,
    );
    expect(state.strings.E4.lockStartedMs).toBeNull();

    for (let t = 20; t <= 600; t += 20) {
      applyAnalysisFrame(state, makeFrame(targetHz, { stableTail: false }), preset, t);
    }
    expect(state.strings.E4.lockedInThisSession).toBe(false);

    const locked = feedSteadyFrames(state, preset, () => targetHz, 620, 520);
    expect(locked.lockedStringId).toBe("E4");
  });

  it("keeps manual target fixed and does not lock an uncorrected octave harmonic", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    setManualTarget(state, preset, "E4", 0);

    const result = feedSteadyFrames(state, preset, () => 659.255, 100, 600);

    expect(state.activeStringId).toBe("E4");
    expect(result.lockedStringId).toBeNull();
    expect(state.strings.E4.lockedInThisSession).toBe(false);
    expect(Math.abs(state.strings.E4.cents ?? 0)).toBeGreaterThan(1_100);
  });

  it("clears stale active strings after 900 ms of low-confidence or silent frames", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    state.activeStringId = "E4";
    state.mode = "latched";
    state.lastGoodFrameAtMs = 0;

    applyAnalysisFrame(
      state,
      makeFrame(0, { clarity: 0.2, rmsDb: -75, voiced: false, status: "unvoiced" }),
      preset,
      1_000,
    );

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

    const result = feedSteadyFrames(state, preset, () => 329.6276, 0, 540);

    expect(result.completed).toBe(true);
    expect(state.mode).toBe("completed");
  });
});
