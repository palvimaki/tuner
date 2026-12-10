import { describe, expect, it } from "vitest";

import { applyAnalysisFrame, createInitialState } from "../../src/app/state";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";

function voicedFrame(hz: number, timestampMs: number) {
  return {
    hz,
    clarity: 0.95,
    voiced: true,
    status: "voiced" as const,
    rmsDb: -18,
    shortRmsDb: -18,
    slowRmsDb: -34,
    onset: false,
    amplitude: 0.25,
    sampleWindow: 4096,
    timestampMs,
  };
}

describe("same-note octave safeguards", () => {
  it("acquires D2 cleanly in DADGAD after confirmation frames", () => {
    const preset = guitarPresets.find((entry) => entry.id === "dadgad")!;
    const state = createInitialState(preset);
    applyAnalysisFrame(state, voicedFrame(73.416, 0), preset, 0);
    applyAnalysisFrame(state, voicedFrame(73.416, 20), preset, 20);
    expect(state.activeStringId).toBe("D2");
  });

  it("switches from D2 to D3 after consecutive frames in Open G", () => {
    const preset = guitarPresets.find((entry) => entry.id === "open-g")!;
    const state = createInitialState(preset);
    state.activeStringId = "D2";
    state.mode = "latched";

    for (let i = 0; i < 2; i += 1) {
      applyAnalysisFrame(state, voicedFrame(146.832, 200 + i * 20), preset, 200 + i * 20);
      expect(state.activeStringId).toBe("D2");
      // Pending switch must clear old string's live cents immediately.
      expect(state.strings.D2.cents).toBeNull();
    }

    applyAnalysisFrame(state, voicedFrame(146.832, 240), preset, 240);
    expect(state.activeStringId).toBe("D3");
  });

  it("switches from D3 to D4 after consecutive frames in Open D", () => {
    const preset = guitarPresets.find((entry) => entry.id === "open-d")!;
    const state = createInitialState(preset);
    state.activeStringId = "D3";
    state.mode = "latched";

    for (let i = 0; i < 2; i += 1) {
      applyAnalysisFrame(state, voicedFrame(293.665, 200 + i * 20), preset, 200 + i * 20);
      expect(state.activeStringId).toBe("D3");
      expect(state.strings.D3.cents).toBeNull();
    }

    applyAnalysisFrame(state, voicedFrame(293.665, 240), preset, 240);
    expect(state.activeStringId).toBe("D4");
  });
});
