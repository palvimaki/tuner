import { describe, expect, it } from "vitest";

import { applyAnalysisFrame, createInitialState } from "../../src/app/state";
import { guitarPresets } from "../../src/domain/instruments/guitar/presets";

describe("slack-string latch", () => {
  it("latches a slack low E around 73 Hz to E2 in standard tuning", () => {
    const preset = guitarPresets[0];
    const state = createInitialState(preset);
    for (let i = 0; i < 2; i += 1) {
      applyAnalysisFrame(
        state,
        {
          hz: 73,
          clarity: 0.94,
          rmsDb: -18,
          shortRmsDb: -18,
          slowRmsDb: -36,
          onset: false,
          amplitude: 0.28,
          sampleWindow: 4096,
          timestampMs: i * 25,
        },
        preset,
        i * 25,
      );
    }
    expect(state.activeStringId).toBe("E2");
    expect(state.mode).toBe("latched");
  });
});
