import type { AnalysisFrame, AnalysisStatus } from "../audio/frame-protocol";
import {
  absoluteLogDistance,
  centsFromHz,
  hzFromMidi,
  midiToNoteName,
} from "../audio/note-math";
import { resolveStringTargetHz, type InstrumentString, type TuningPreset } from "../domain/instrument";

export type TunerMode = "idle" | "probing" | "latched" | "locked" | "completed";

export const TUNE_LOCK_MS = 500;
export const LOCK_STABLE_FRAMES = 3;
export const BASE_LOCK_TOLERANCE_CENTS = 3.0;
export const LOW_STRING_LOCK_TOLERANCE_CENTS = 4.0;
export const BASE_UNLOCK_TOLERANCE_CENTS = 4.5;
export const LOW_STRING_UNLOCK_TOLERANCE_CENTS = 6.0;
export const LOW_STRING_LOCK_HZ = 115;

export const STALE_LIVE_TIMEOUT_MS = 120;
export const STALE_LABEL_TIMEOUT_MS = 900;

const MIN_VOICED_CLARITY = 0.78;
const MIN_VOICED_RMS_DB = -58;
const MAX_STRING_PITCH_DISTANCE_CENTS = 250;
// 3 cents past the logarithmic midpoint => challenger must be 6 cents closer than active.
const SWITCH_MIDPOINT_MARGIN_CENTS = 6;
const CHROMATIC_SWITCH_HYSTERESIS_CENTS = 5;
const ACQUIRE_CONFIRM_FRAMES = 2;
const SWITCH_FRAMES_AFTER_ONSET = 2;
const SWITCH_FRAMES_STEADY = 3;
const ONSET_FAST_SWITCH_WINDOW_MS = 250;
const SESSION_RESET_IDLE_MS = 90_000;
const CENTS_SMOOTH_MIN_ALPHA_LOW = 0.14;
const CENTS_SMOOTH_MIN_ALPHA_HIGH = 0.20;
const CENTS_SMOOTH_MAX_ALPHA = 0.45;
const CENTS_SMOOTH_BLEND_CENTS = 6.0;
const CENTS_SNAP_JUMP_THRESHOLD = 40;

export interface StringVisualState {
  cents: number | null;
  instantCents: number | null;
  rawCents: number | null;
  amplitude: number;
  lockedInThisSession: boolean;
  liveLocked: boolean;
  lockStartedMs: number | null;
  lockedAtMs: number | null;
  inToleranceFrames: number;
}

export interface ChromaticNoteState {
  midi: number;
  label: string;
  targetHz: number;
  cents: number | null;
  rawCents: number | null;
  amplitude: number;
  liveLocked: boolean;
  lockStartedMs: number | null;
  lockedAtMs: number | null;
  inToleranceFrames: number;
}

export interface AppState {
  mode: TunerMode;
  presetId: string;
  isChromatic: boolean;
  activeStringId: string | null;
  manualTargetStringId: string | null;
  chromaticNote: ChromaticNoteState | null;
  probeStringId: string | null;
  probeLeadFrames: number;
  switchCandidateId: string | null;
  switchLeadFrames: number;
  lastOnsetAtMs: number;
  lastGoodFrameAtMs: number;
  hasGoodFrame: boolean;
  lastActivityAtMs: number;
  lastStatus: AnalysisStatus | "stale";
  lastRejectionReason: string | null;
  lastFrameGeneration: number;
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
    isChromatic: preset.isChromatic === true,
    activeStringId: null,
    manualTargetStringId: null,
    chromaticNote: null,
    probeStringId: null,
    probeLeadFrames: 0,
    switchCandidateId: null,
    switchLeadFrames: 0,
    lastOnsetAtMs: -Infinity,
    lastGoodFrameAtMs: 0,
    hasGoodFrame: false,
    lastActivityAtMs: 0,
    lastStatus: "unvoiced",
    lastRejectionReason: null,
    lastFrameGeneration: 0,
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
          liveLocked: false,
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

export function lockToleranceForHz(targetHz: number): number {
  return targetHz < LOW_STRING_LOCK_HZ
    ? LOW_STRING_LOCK_TOLERANCE_CENTS
    : BASE_LOCK_TOLERANCE_CENTS;
}

export function unlockToleranceForHz(targetHz: number): number {
  return targetHz < LOW_STRING_LOCK_HZ
    ? LOW_STRING_UNLOCK_TOLERANCE_CENTS
    : BASE_UNLOCK_TOLERANCE_CENTS;
}

function frameClarity(frame: AnalysisFrame): number {
  return typeof frame.confidence === "number" ? frame.confidence : frame.clarity;
}

function frameTransient(frame: AnalysisFrame): boolean {
  return frame.onset === true || frame.transientSuppressed === true;
}

function isVoicedFrame(frame: AnalysisFrame): boolean {
  if (frame.voiced === false) return false;
  if (frame.status !== undefined && frame.status !== "voiced") return false;
  if (frame.hz <= 0 || !Number.isFinite(frame.hz)) return false;
  if (frameTransient(frame)) return false;
  if (frame.lowConfidence === true) return false;
  if (frame.rmsDb < MIN_VOICED_RMS_DB) return false;
  return frameClarity(frame) >= MIN_VOICED_CLARITY;
}

function frameStableTail(frame: AnalysisFrame): boolean {
  return typeof frame.stableTail === "boolean" ? frame.stableTail : true;
}

function smoothCents(previous: number | null, next: number, targetHz: number): number {
  const diff = previous === null ? Infinity : Math.abs(next - previous);
  if (previous === null || diff > CENTS_SNAP_JUMP_THRESHOLD) {
    return next;
  }
  const minAlpha =
    targetHz < LOW_STRING_LOCK_HZ ? CENTS_SMOOTH_MIN_ALPHA_LOW : CENTS_SMOOTH_MIN_ALPHA_HIGH;
  // Smoothly blend alpha (no dead zone): calm in steady sustain, crisp 0.45 when turning peg.
  const t = Math.min(1, diff / CENTS_SMOOTH_BLEND_CENTS);
  const alpha = minAlpha + (CENTS_SMOOTH_MAX_ALPHA - minAlpha) * t * t;
  return previous + (next - previous) * alpha;
}

function resetProbe(state: AppState): void {
  state.probeStringId = null;
  state.probeLeadFrames = 0;
}

function resetSwitch(state: AppState): void {
  state.switchCandidateId = null;
  state.switchLeadFrames = 0;
}

function clearLiveMetrics(state: AppState): void {
  for (const stringState of Object.values(state.strings)) {
    stringState.rawCents = null;
    stringState.instantCents = null;
    stringState.cents = null;
    stringState.lockStartedMs = null;
    stringState.inToleranceFrames = 0;
    stringState.liveLocked = false;
  }
  if (state.chromaticNote) {
    state.chromaticNote.rawCents = null;
    state.chromaticNote.cents = null;
    state.chromaticNote.lockStartedMs = null;
    state.chromaticNote.inToleranceFrames = 0;
    state.chromaticNote.liveLocked = false;
  }
}

function everyStringLocked(state: AppState, preset: TuningPreset): boolean {
  if (preset.strings.length === 0) return false;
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
      prevState.liveLocked = false;
    }
  }

  const nextState = state.strings[stringId];
  if (nextState && previous !== stringId) {
    nextState.cents = null;
    nextState.rawCents = null;
    nextState.instantCents = null;
    nextState.lockStartedMs = null;
    nextState.inToleranceFrames = 0;
    nextState.liveLocked = false;
  }
}

export function setManualTarget(
  state: AppState,
  preset: TuningPreset,
  stringId: string | null,
  _nowMs: number,
): void {
  if (preset.isChromatic || stringId === null) {
    state.manualTargetStringId = null;
    clearLiveMetrics(state);
    resetProbe(state);
    resetSwitch(state);
    return;
  }
  const stringDef = preset.strings.find((s) => s.id === stringId);
  if (!stringDef) return;
  state.manualTargetStringId = stringId;
  activateString(state, stringId);
}

/**
 * Independent freshness watchdog called on a foreground timer and on track mute/end.
 * Expires live pitch dot immediately after STALE_LIVE_TIMEOUT_MS in BOTH auto and manual modes,
 * and clears auto active string label after STALE_LABEL_TIMEOUT_MS.
 */
export function expireStaleReadings(
  state: AppState,
  _preset: TuningPreset,
  nowMs: number,
  forceImmediate = false,
): boolean {
  let changed = false;
  const elapsed = state.hasGoodFrame ? nowMs - state.lastGoodFrameAtMs : Infinity;

  if (forceImmediate || elapsed >= STALE_LIVE_TIMEOUT_MS) {
    const hadLiveCents =
      Object.values(state.strings).some(
        (s) => s.cents !== null || s.lockStartedMs !== null || s.liveLocked,
      ) ||
      (state.chromaticNote !== null &&
        (state.chromaticNote.cents !== null ||
          state.chromaticNote.lockStartedMs !== null ||
          state.chromaticNote.liveLocked));

    if (hadLiveCents) {
      clearLiveMetrics(state);
      resetProbe(state);
      resetSwitch(state);
      state.lastStatus = "stale";
      state.lastRejectionReason = forceImmediate ? "audio_interrupted" : "stale_timeout";
      changed = true;
    }
  }

  if (
    !state.manualTargetStringId &&
    (forceImmediate || elapsed >= STALE_LABEL_TIMEOUT_MS)
  ) {
    if (state.activeStringId !== null) {
      state.activeStringId = null;
      if (state.completedAtMs === null) {
        state.mode = "probing";
      }
      changed = true;
    }
    if (state.chromaticNote !== null) {
      state.chromaticNote = null;
      if (state.completedAtMs === null) {
        state.mode = "probing";
      }
      changed = true;
    }
  }

  return changed;
}

function applyChromaticFrame(
  state: AppState,
  frame: AnalysisFrame,
  nowMs: number,
): FrameEffects {
  const prevGapMs = state.hasGoodFrame ? nowMs - state.lastGoodFrameAtMs : 0;
  const hadGap = state.hasGoodFrame && prevGapMs > STALE_LIVE_TIMEOUT_MS;

  state.lastGoodFrameAtMs = nowMs;
  state.hasGoodFrame = true;
  state.lastActivityAtMs = nowMs;
  state.lastStatus = "voiced";
  state.lastRejectionReason = null;
  if (state.mode === "idle") state.mode = "probing";

  const exactMidi = 69 + 12 * Math.log2(frame.hz / 440);
  let targetMidi = Math.round(exactMidi);

  // Midpoint hysteresis so notes near +/-50 cents do not chatter between semitones.
  if (state.chromaticNote !== null) {
    const prevMidi = state.chromaticNote.midi;
    const distFromPrevCents = Math.abs((exactMidi - prevMidi) * 100);
    if (distFromPrevCents < 50 + CHROMATIC_SWITCH_HYSTERESIS_CENTS) {
      targetMidi = prevMidi;
    }
  }

  const targetHz = hzFromMidi(targetMidi);
  const label = midiToNoteName(targetMidi);
  const rawCents = centsFromHz(frame.hz, targetHz);

  if (!state.chromaticNote || state.chromaticNote.midi !== targetMidi) {
    state.chromaticNote = {
      midi: targetMidi,
      label,
      targetHz,
      cents: rawCents,
      rawCents,
      amplitude: frame.amplitude,
      liveLocked: false,
      lockStartedMs: null,
      lockedAtMs: null,
      inToleranceFrames: 0,
    };
    state.mode = "latched";
  } else {
    const note = state.chromaticNote;
    note.amplitude = frame.amplitude;
    note.rawCents = rawCents;
    note.cents = hadGap ? rawCents : smoothCents(note.cents, rawCents, targetHz);
    if (hadGap) {
      note.lockStartedMs = null;
      note.inToleranceFrames = 0;
      note.liveLocked = false;
    }
  }

  const note = state.chromaticNote;
  const tol = lockToleranceForHz(targetHz);
  const unlockTol = unlockToleranceForHz(targetHz);
  const rawAbs = Math.abs(rawCents);
  const displayAbs = Math.abs(note.cents ?? rawCents);
  const inTune = rawAbs <= tol && displayAbs <= tol;
  const stable = frameStableTail(frame);

  if (inTune && stable) {
    note.lockStartedMs ??= nowMs;
    note.inToleranceFrames += 1;
    if (
      note.inToleranceFrames >= LOCK_STABLE_FRAMES &&
      nowMs - note.lockStartedMs >= TUNE_LOCK_MS
    ) {
      if (!note.liveLocked) {
        note.liveLocked = true;
        note.lockedAtMs = nowMs;
        state.mode = "locked";
        return { lockedStringId: label, completed: false };
      }
      state.mode = "locked";
    }
  } else if (note.liveLocked && rawAbs <= unlockTol && displayAbs <= unlockTol && stable) {
    state.mode = "locked";
  } else {
    note.lockStartedMs = null;
    note.inToleranceFrames = 0;
    note.liveLocked = false;
    state.mode = "latched";
  }

  return { lockedStringId: null, completed: false };
}

export function applyAnalysisFrame(
  state: AppState,
  frame: AnalysisFrame,
  preset: TuningPreset,
  nowMs: number,
): FrameEffects {
  if (
    typeof frame.generation === "number" &&
    frame.generation < state.lastFrameGeneration
  ) {
    return { lockedStringId: null, completed: false };
  }
  if (typeof frame.generation === "number") {
    state.lastFrameGeneration = frame.generation;
  }

  if (state.lastActivityAtMs > 0 && nowMs - state.lastActivityAtMs >= SESSION_RESET_IDLE_MS) {
    Object.assign(state, createInitialState(preset));
  }

  if (frame.onset) {
    state.lastOnsetAtMs = nowMs;
    resetSwitch(state);
    clearLiveMetrics(state);
  }

  if (!isVoicedFrame(frame)) {
    for (const stringState of Object.values(state.strings)) {
      stringState.amplitude = Math.max(frame.amplitude, stringState.amplitude * 0.75);
    }
    if (state.chromaticNote) {
      state.chromaticNote.amplitude = Math.max(
        frame.amplitude,
        state.chromaticNote.amplitude * 0.75,
      );
    }

    // Immediately clear live cents and lock dwell on ANY invalid/unvoiced/ambiguous/mixed frame.
    // Never update lastGoodFrameAtMs on rejected frames.
    clearLiveMetrics(state);
    resetProbe(state);
    resetSwitch(state);
    state.lastStatus = frame.status ?? (frameTransient(frame) ? "transient" : "unvoiced");
    state.lastRejectionReason = frame.rejectionReason ?? null;

    if (
      !state.manualTargetStringId &&
      nowMs - state.lastGoodFrameAtMs >= STALE_LABEL_TIMEOUT_MS
    ) {
      if (state.activeStringId !== null) {
        state.activeStringId = null;
        if (state.completedAtMs === null) {
          state.mode = "probing";
        }
      }
      if (state.chromaticNote !== null) {
        state.chromaticNote = null;
        if (state.completedAtMs === null) {
          state.mode = "probing";
        }
      }
    }
    return { lockedStringId: null, completed: false };
  }

  if (preset.isChromatic || preset.strings.length === 0) {
    return applyChromaticFrame(state, frame, nowMs);
  }

  // Validate range BEFORE updating lastGoodFrameAtMs in auto mode.
  if (!state.manualTargetStringId) {
    const nearest = nearestPresetStringByLogDistance(frame.hz, preset);
    const nearestDist = Math.abs(centsFromHz(frame.hz, resolveStringTargetHz(nearest)));

    if (nearestDist > MAX_STRING_PITCH_DISTANCE_CENTS) {
      // Out-of-range frequency: DO NOT refresh lastGoodFrameAtMs, clear live cents immediately!
      clearLiveMetrics(state);
      resetProbe(state);
      resetSwitch(state);
      state.lastStatus = "unvoiced";
      state.lastRejectionReason = "out_of_preset_range";
      if (
        state.activeStringId &&
        nowMs - state.lastGoodFrameAtMs >= STALE_LABEL_TIMEOUT_MS
      ) {
        state.activeStringId = null;
        if (state.completedAtMs === null) {
          state.mode = "probing";
        }
      }
      return { lockedStringId: null, completed: false };
    }

    const prevGapMs = state.hasGoodFrame ? nowMs - state.lastGoodFrameAtMs : 0;
    const hadGap = state.hasGoodFrame && prevGapMs > STALE_LIVE_TIMEOUT_MS;

    state.lastGoodFrameAtMs = nowMs;
    state.hasGoodFrame = true;
    state.lastActivityAtMs = nowMs;
    state.lastStatus = "voiced";
    state.lastRejectionReason = null;
    if (state.mode === "idle") {
      state.mode = "probing";
    }
    for (const stringState of Object.values(state.strings)) {
      stringState.amplitude = frame.amplitude;
    }

    if (!state.activeStringId) {
      if (state.probeStringId === nearest.id) {
        state.probeLeadFrames += 1;
      } else {
        state.probeStringId = nearest.id;
        state.probeLeadFrames = 1;
      }
      if (state.probeLeadFrames >= ACQUIRE_CONFIRM_FRAMES) {
        activateString(state, nearest.id);
      } else {
        return { lockedStringId: null, completed: false };
      }
    } else if (nearest.id !== state.activeStringId) {
      const activeDef = preset.strings.find((s) => s.id === state.activeStringId);
      const activeDist = activeDef
        ? Math.abs(centsFromHz(frame.hz, resolveStringTargetHz(activeDef)))
        : Infinity;

      if (nearestDist + SWITCH_MIDPOINT_MARGIN_CENTS <= activeDist) {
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
        } else {
          // Pending switch: clear old string live cents immediately!
          // Never display old-string cents computed from the new string's pitch.
          clearLiveMetrics(state);
          return { lockedStringId: null, completed: false };
        }
      } else {
        resetSwitch(state);
      }
    } else {
      resetSwitch(state);
      if (hadGap) {
        const activeState = state.strings[state.activeStringId];
        if (activeState) {
          activeState.lockStartedMs = null;
          activeState.inToleranceFrames = 0;
          activeState.liveLocked = false;
          activeState.cents = null;
        }
      }
    }
  } else {
    // Manual target mode
    const prevGapMs = state.hasGoodFrame ? nowMs - state.lastGoodFrameAtMs : 0;
    const hadGap = state.hasGoodFrame && prevGapMs > STALE_LIVE_TIMEOUT_MS;

    state.lastGoodFrameAtMs = nowMs;
    state.hasGoodFrame = true;
    state.lastActivityAtMs = nowMs;
    state.lastStatus = "voiced";
    state.lastRejectionReason = null;
    if (state.mode === "idle") {
      state.mode = "probing";
    }
    for (const stringState of Object.values(state.strings)) {
      stringState.amplitude = frame.amplitude;
    }
    if (state.activeStringId !== state.manualTargetStringId) {
      activateString(state, state.manualTargetStringId);
    } else if (hadGap) {
      const activeState = state.strings[state.activeStringId];
      if (activeState) {
        activeState.lockStartedMs = null;
        activeState.inToleranceFrames = 0;
        activeState.liveLocked = false;
        activeState.cents = null;
      }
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

  const targetHz = resolveStringTargetHz(currentDef);
  const rawCents = centsFromHz(frame.hz, targetHz);
  const prevRaw = current.rawCents;
  current.rawCents = rawCents;
  current.instantCents = rawCents;
  const filteredRaw =
    prevRaw !== null && Math.abs(rawCents - prevRaw) <= 10
      ? 0.5 * (prevRaw + rawCents)
      : rawCents;
  current.cents = smoothCents(current.cents, filteredRaw, targetHz);

  const tolerance = lockToleranceForHz(targetHz);
  const unlockTolerance = unlockToleranceForHz(targetHz);
  const displayAbs = Math.abs(current.cents);
  const rawAbs = Math.abs(rawCents);
  const inTune = displayAbs <= tolerance && rawAbs <= tolerance;
  const stable = frameStableTail(frame);

  if (inTune && stable) {
    current.lockStartedMs ??= nowMs;
    current.inToleranceFrames += 1;

    if (
      current.inToleranceFrames >= LOCK_STABLE_FRAMES &&
      nowMs - current.lockStartedMs >= TUNE_LOCK_MS
    ) {
      const newlyLockedLive = !current.liveLocked;
      current.liveLocked = true;
      const newlyLockedSession = !current.lockedInThisSession;
      if (newlyLockedSession) {
        current.lockedInThisSession = true;
        current.lockedAtMs = nowMs;
      }
      if (state.completedAtMs === null) {
        state.mode = "locked";
      }
      const completed = everyStringLocked(state, preset);
      if (completed && state.completedAtMs === null) {
        state.completedAtMs = nowMs;
        state.mode = "completed";
      }
      if (newlyLockedSession || newlyLockedLive) {
        return { lockedStringId: currentId, completed };
      }
    }
  } else if (
    current.liveLocked &&
    stable &&
    displayAbs <= unlockTolerance &&
    rawAbs <= unlockTolerance
  ) {
    // Hold live lock within unlock hysteresis band while stable.
    if (state.completedAtMs === null) {
      state.mode = "locked";
    }
  } else {
    current.lockStartedMs = null;
    current.inToleranceFrames = 0;
    current.liveLocked = false;
    // If the user actively detunes a previously locked string beyond unlock tolerance,
    // release its session lock too so the UI reflects reality.
    if (current.lockedInThisSession && (rawAbs > unlockTolerance || displayAbs > unlockTolerance)) {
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
