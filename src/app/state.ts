import type { AnalysisFrame } from "../audio/frame-protocol";
import { absoluteLogDistance, centsFromHz } from "../audio/note-math";
import { resolveStringTargetHz, type InstrumentString, type TuningPreset } from "../domain/instrument";

export type TunerMode = "idle" | "probing" | "latched" | "locked" | "completed";

export const TUNE_LOCK_MS = 500;
export const LOCK_STABLE_FRAMES = 2;
export const BASE_LOCK_TOLERANCE_CENTS = 4;
export const LOW_STRING_LOCK_TOLERANCE_CENTS = 6;
export const B_STRING_LOCK_TOLERANCE_CENTS = 4.5;
export const NEAR_TUNED_JITTER_TOLERANCE_CENTS = 2.5;
export const UNLOCK_HYSTERESIS_CENTS = 3;
export const LOW_STRING_LOCK_HZ = 90;

const MIN_VOICED_CLARITY = 0.78;
const MIN_VOICED_RMS_DB = -54;
const INSTANT_ACQUIRE_CLARITY = 0.9;
const INSTANT_ACQUIRE_MAX_CENTS = 150;
const MAX_STRING_PITCH_DISTANCE_CENTS = 250;
const SWITCH_HYSTERESIS_CENTS = 25;
const SWITCH_FRAMES_AFTER_ONSET = 2;
const SWITCH_FRAMES_STEADY = 3;
const ONSET_FAST_SWITCH_WINDOW_MS = 250;
const STALE_ACTIVE_TIMEOUT_MS = 900;
const SESSION_RESET_IDLE_MS = 90_000;
const CENTS_SMOOTH_ALPHA = 0.4;
const CENTS_SNAP_JUMP_THRESHOLD = 100;

export interface StringVisualState {
  cents: number | null;
  instantCents: number | null;
  rawCents: number | null;
  amplitude: number;
  lockedInThisSession: boolean;
  lockStartedMs: number | null;
  lockedAtMs: number | null;
  inToleranceFrames: number;
}

export interface AppState {
  mode: TunerMode;
  presetId: string;
  activeStringId: string | null;
  manualTargetStringId: string | null;
  probeStringId: string | null;
  probeLeadFrames: number;
  switchCandidateId: string | null;
  switchLeadFrames: number;
  lastOnsetAtMs: number;
  lastGoodFrameAtMs: number;
  lastActivityAtMs: number;
  completedAtMs: number | null;
  strings: Record<string, StringVisualState>;
}

export interface FrameEffects {
  lockedStringId: string | null;
  completed: boolean;
}

export function createInitialState(preset: TuningPreset): AppState {
  return {
    mode: "idle",
    presetId: preset.id,
    activeStringId: null,
    manualTargetStringId: null,
    probeStringId: null,
    probeLeadFrames: 0,
    switchCandidateId: null,
    switchLeadFrames: 0,
    lastOnsetAtMs: -Infinity,
    lastGoodFrameAtMs: 0,
    lastActivityAtMs: 0,
    completedAtMs: null,
    strings: Object.fromEntries(
      preset.strings.map((stringDef) => [
        stringDef.id,
        {
          cents: null,
          instantCents: null,
          rawCents: null,
          amplitude: 0,
          lockedInThisSession: false,
          lockStartedMs: null,
          lockedAtMs: null,
          inToleranceFrames: 0,
        },
      ]),
    ),
  };
}

export function resetForPreset(preset: TuningPreset): AppState {
  return createInitialState(preset);
}

export function nearestPresetStringByLogDistance(
  hz: number,
  preset: TuningPreset,
): InstrumentString {
  return preset.strings.reduce((best, candidate) =>
    absoluteLogDistance(hz, resolveStringTargetHz(candidate)) <
    absoluteLogDistance(hz, resolveStringTargetHz(best))
      ? candidate
      : best,
  );
}

function lockToleranceCents(stringDef: InstrumentString): number {
  const targetHz = resolveStringTargetHz(stringDef);
  if (targetHz < LOW_STRING_LOCK_HZ) return LOW_STRING_LOCK_TOLERANCE_CENTS;
  if (stringDef.id.startsWith("B")) return B_STRING_LOCK_TOLERANCE_CENTS;
  return BASE_LOCK_TOLERANCE_CENTS;
}

function frameClarity(frame: AnalysisFrame): number {
  return typeof frame.confidence === "number" ? frame.confidence : frame.clarity;
}

function frameTransient(frame: AnalysisFrame): boolean {
  return frame.onset === true || frame.transientSuppressed === true;
}

function isVoicedFrame(frame: AnalysisFrame): boolean {
  if (frame.hz <= 0 || !Number.isFinite(frame.hz)) return false;
  if (frameTransient(frame)) return false;
  if (frame.lowConfidence === true) return false;
  if (frame.rmsDb < MIN_VOICED_RMS_DB) return false;
  return frameClarity(frame) >= MIN_VOICED_CLARITY;
}

function frameStableTail(frame: AnalysisFrame): boolean {
  return typeof frame.stableTail === "boolean" ? frame.stableTail : true;
}

function smoothCents(previous: number | null, next: number): number {
  if (previous === null || Math.abs(next - previous) > CENTS_SNAP_JUMP_THRESHOLD) {
    return next;
  }
  return previous + (next - previous) * CENTS_SMOOTH_ALPHA;
}

function resetProbe(state: AppState): void {
  state.probeStringId = null;
  state.probeLeadFrames = 0;
}

function resetSwitch(state: AppState): void {
  state.switchCandidateId = null;
  state.switchLeadFrames = 0;
}

function clearPitchReadouts(state: AppState): void {
  for (const stringState of Object.values(state.strings)) {
    stringState.rawCents = null;
    stringState.instantCents = null;
    stringState.cents = null;
  }
}

function everyStringLocked(state: AppState, preset: TuningPreset): boolean {
  return preset.strings.every((stringDef) => state.strings[stringDef.id].lockedInThisSession);
}

function activateString(state: AppState, stringId: string): void {
  const previous = state.activeStringId;
  state.activeStringId = stringId;
  resetProbe(state);
  resetSwitch(state);
  if (state.completedAtMs === null) {
    state.mode = "latched";
  }

  if (previous && previous !== stringId) {
    const prevState = state.strings[previous];
    if (prevState) {
      prevState.rawCents = null;
      prevState.instantCents = null;
      prevState.cents = null;
      prevState.lockStartedMs = null;
      prevState.inToleranceFrames = 0;
    }
  }

  // Start the newly active string fresh with no stale smoothed cents.
  const nextState = state.strings[stringId];
  if (nextState && previous !== stringId) {
    nextState.cents = null;
    nextState.rawCents = null;
    nextState.instantCents = null;
    nextState.lockStartedMs = null;
    nextState.inToleranceFrames = 0;
  }
}

export function setManualTarget(
  state: AppState,
  preset: TuningPreset,
  stringId: string | null,
  _nowMs: number,
): void {
  if (stringId === null) {
    state.manualTargetStringId = null;
    return;
  }
  const stringDef = preset.strings.find((s) => s.id === stringId);
  if (!stringDef) return;
  state.manualTargetStringId = stringId;
  activateString(state, stringId);
}

export function applyAnalysisFrame(
  state: AppState,
  frame: AnalysisFrame,
  preset: TuningPreset,
  nowMs: number,
): FrameEffects {
  if (state.lastActivityAtMs > 0 && nowMs - state.lastActivityAtMs >= SESSION_RESET_IDLE_MS) {
    Object.assign(state, createInitialState(preset));
  }

  if (frame.onset) {
    state.lastOnsetAtMs = nowMs;
    resetSwitch(state);
    if (state.activeStringId) {
      const activeState = state.strings[state.activeStringId];
      if (activeState) {
        activeState.lockStartedMs = null;
        activeState.inToleranceFrames = 0;
      }
    }
  }

  if (!isVoicedFrame(frame)) {
    for (const stringState of Object.values(state.strings)) {
      stringState.amplitude = Math.max(frame.amplitude, stringState.amplitude * 0.8);
    }
    resetProbe(state);
    resetSwitch(state);

    if (
      state.activeStringId &&
      !state.manualTargetStringId &&
      nowMs - state.lastGoodFrameAtMs >= STALE_ACTIVE_TIMEOUT_MS
    ) {
      const prev = state.strings[state.activeStringId];
      if (prev) {
        prev.lockStartedMs = null;
        prev.inToleranceFrames = 0;
      }
      state.activeStringId = null;
      if (state.completedAtMs === null) {
        state.mode = "probing";
      }
      clearPitchReadouts(state);
    }
    return { lockedStringId: null, completed: false };
  }

  state.lastGoodFrameAtMs = nowMs;
  state.lastActivityAtMs = nowMs;
  if (state.mode === "idle") {
    state.mode = "probing";
  }

  for (const stringState of Object.values(state.strings)) {
    stringState.amplitude = frame.amplitude;
  }

  // One-way string selection from instantaneous frame.hz ONLY (never from smoothed dot cents).
  const clarity = frameClarity(frame);
  if (state.manualTargetStringId) {
    if (state.activeStringId !== state.manualTargetStringId) {
      activateString(state, state.manualTargetStringId);
    }
  } else {
    const nearest = nearestPresetStringByLogDistance(frame.hz, preset);
    const nearestDist = Math.abs(centsFromHz(frame.hz, resolveStringTargetHz(nearest)));

    // Ignore out-of-range frequencies (e.g. hum or distant harmonics) in auto mode
    // so they never hijack the active string's dot.
    if (nearestDist > MAX_STRING_PITCH_DISTANCE_CENTS) {
      resetProbe(state);
      resetSwitch(state);
      return { lockedStringId: null, completed: false };
    }

    if (!state.activeStringId) {
      if (state.probeStringId === nearest.id) {
        state.probeLeadFrames += 1;
      } else {
        state.probeStringId = nearest.id;
        state.probeLeadFrames = 1;
      }
      const instantAcquire =
        clarity >= INSTANT_ACQUIRE_CLARITY && nearestDist <= INSTANT_ACQUIRE_MAX_CENTS;
      if (state.probeLeadFrames >= 2 || instantAcquire) {
        activateString(state, nearest.id);
      }
    } else if (nearest.id !== state.activeStringId) {
      const activeDef = preset.strings.find((s) => s.id === state.activeStringId);
      const activeDist = activeDef
        ? Math.abs(centsFromHz(frame.hz, resolveStringTargetHz(activeDef)))
        : Infinity;

      if (nearestDist + SWITCH_HYSTERESIS_CENTS <= activeDist) {
        if (state.switchCandidateId === nearest.id) {
          state.switchLeadFrames += 1;
        } else {
          state.switchCandidateId = nearest.id;
          state.switchLeadFrames = 1;
        }
        const requiredFrames =
          nowMs - state.lastOnsetAtMs <= ONSET_FAST_SWITCH_WINDOW_MS
            ? SWITCH_FRAMES_AFTER_ONSET
            : SWITCH_FRAMES_STEADY;
        if (state.switchLeadFrames >= requiredFrames) {
          activateString(state, nearest.id);
        }
      } else {
        resetSwitch(state);
      }
    } else {
      resetSwitch(state);
    }
  }

  if (!state.activeStringId) {
    return { lockedStringId: null, completed: false };
  }

  const currentId = state.activeStringId;
  const currentDef = preset.strings.find((s) => s.id === currentId);
  const current = state.strings[currentId];
  if (!currentDef || !current) {
    return { lockedStringId: null, completed: false };
  }

  // Continuous live pitch offset for the active string ONLY.
  const rawCents = centsFromHz(frame.hz, resolveStringTargetHz(currentDef));
  current.rawCents = rawCents;
  current.instantCents = rawCents;
  current.cents = smoothCents(current.cents, rawCents);

  const tolerance = lockToleranceCents(currentDef);
  const displayAbs = Math.abs(current.cents);
  const rawAbs = Math.abs(rawCents);
  const inTune =
    displayAbs <= tolerance && rawAbs <= tolerance + NEAR_TUNED_JITTER_TOLERANCE_CENTS;

  if (inTune && frameStableTail(frame)) {
    current.lockStartedMs ??= nowMs;
    current.inToleranceFrames += 1;

    if (
      !current.lockedInThisSession &&
      current.inToleranceFrames >= LOCK_STABLE_FRAMES &&
      nowMs - current.lockStartedMs >= TUNE_LOCK_MS
    ) {
      current.lockedInThisSession = true;
      current.lockedAtMs = nowMs;
      state.mode = "locked";
      const completed = everyStringLocked(state, preset);
      if (completed && state.completedAtMs === null) {
        state.completedAtMs = nowMs;
        state.mode = "completed";
      }
      return { lockedStringId: currentId, completed };
    }
  } else if (!inTune) {
    current.lockStartedMs = null;
    current.inToleranceFrames = 0;
    // If the user actively detunes a previously locked string, release its lock
    // so the dot and color honestly track the live pitch again.
    if (current.lockedInThisSession && displayAbs > tolerance + UNLOCK_HYSTERESIS_CENTS) {
      current.lockedInThisSession = false;
      current.lockedAtMs = null;
      state.completedAtMs = null;
    }
    if (state.completedAtMs === null) {
      state.mode = "latched";
    }
  }

  return { lockedStringId: null, completed: false };
}
