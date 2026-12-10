import type { AppState } from "../app/state";
import { TUNE_LOCK_MS } from "../app/state";
import { resolveStringTargetHz, type TuningPreset } from "../domain/instrument";

export interface RenderString {
  id: string;
  label: string;
  active: boolean;
  manual: boolean;
  locked: boolean;
  liveLocked: boolean;
  inTune: boolean;
  lockProgress: number;
  donePulse: number;
  amplitude: number;
  cents: number | null;
}

export interface RenderMeter {
  activeLabel: string | null;
  targetHz: number | null;
  cents: number | null;
  rawCents: number | null;
  liveLocked: boolean;
  lockProgress: number;
  manualTarget: boolean;
  isChromatic: boolean;
  status: AppState["lastStatus"];
  statusHint: string | null;
}

export interface RenderState {
  mode: AppState["mode"];
  isChromatic: boolean;
  manualTargetStringId: string | null;
  strings: RenderString[];
  meter: RenderMeter;
  pulsePicker: boolean;
  celebrationProgress: number;
}

export function computeStringXs(width: number, count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [width * 0.5];
  const padding = width * 0.16;
  const usable = width - padding * 2;
  return Array.from({ length: count }, (_, index) => padding + (usable * index) / (count - 1));
}

export function computeStringPercentPositions(count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [50];
  const paddingPct = 16;
  const usablePct = 100 - paddingPct * 2;
  return Array.from({ length: count }, (_, index) => paddingPct + (usablePct * index) / (count - 1));
}

export function nearestStringIndexFromX(width: number, count: number, x: number): number {
  if (count <= 1) return 0;
  const xs = computeStringXs(width, count);
  const clampedX = Math.max(0, Math.min(width, x));
  return xs.reduce(
    (bestIndex, stringX, index) =>
      Math.abs(stringX - clampedX) < Math.abs(xs[bestIndex] - clampedX) ? index : bestIndex,
    0,
  );
}

function statusHintFor(
  liveLocked: boolean,
  lockProgress: number,
  cents: number | null,
  status: AppState["lastStatus"],
): string | null {
  if (liveLocked) return "IN TUNE";
  if (cents !== null && lockProgress > 0) return "HOLD";
  if (cents === null) {
    if (status === "mixed") return "ONE STRING";
    if (status === "ambiguous") return "PLAY CLEARLY";
  }
  return null;
}

export function buildRenderState(
  state: AppState,
  preset: TuningPreset,
  pulsePicker: boolean,
  nowMs: number,
): RenderState {
  const celebrationProgress =
    state.completedAtMs === null
      ? 0
      : Math.max(0, Math.min(1, 1 - (nowMs - state.completedAtMs) / 1800));

  const isChromatic = preset.isChromatic === true || state.isChromatic;

  const strings: RenderString[] = preset.strings.map((stringDef) => {
    const stringState = state.strings[stringDef.id];
    const active = state.activeStringId === stringDef.id;
    const manual = state.manualTargetStringId === stringDef.id;
    const liveLocked = active && stringState.liveLocked;
    // Live green ONLY when genuinely locked right now; past session locks stay calm on their rail.
    const inTune = active ? liveLocked : stringState.lockedInThisSession;
    const lockProgress =
      active && stringState.lockStartedMs !== null && !liveLocked
        ? Math.max(0, Math.min(1, (nowMs - stringState.lockStartedMs) / TUNE_LOCK_MS))
        : liveLocked
          ? 1
          : 0;
    const donePulse =
      stringState.lockedAtMs === null
        ? 0
        : Math.max(0, Math.min(1, 1 - (nowMs - stringState.lockedAtMs) / 900));
    return {
      id: stringDef.id,
      label: stringDef.displayLabel ?? stringDef.id,
      active,
      manual,
      locked: stringState.lockedInThisSession,
      liveLocked,
      inTune,
      lockProgress,
      donePulse,
      amplitude: stringState.amplitude,
      cents: active ? stringState.cents : null,
    };
  });

  let meter: RenderMeter;
  if (isChromatic) {
    const note = state.chromaticNote;
    const liveLocked = note?.liveLocked === true;
    const lockProgress =
      note && note.lockStartedMs !== null && !liveLocked
        ? Math.max(0, Math.min(1, (nowMs - note.lockStartedMs) / TUNE_LOCK_MS))
        : liveLocked
          ? 1
          : 0;
    meter = {
      activeLabel: note?.label ?? null,
      targetHz: note?.targetHz ?? null,
      cents: note?.cents ?? null,
      rawCents: note?.rawCents ?? null,
      liveLocked,
      lockProgress,
      manualTarget: false,
      isChromatic: true,
      status: state.lastStatus,
      statusHint: statusHintFor(liveLocked, lockProgress, note?.cents ?? null, state.lastStatus),
    };
  } else {
    const activeDef = state.activeStringId
      ? preset.strings.find((s) => s.id === state.activeStringId) ?? null
      : null;
    const activeRender = state.activeStringId
      ? strings.find((s) => s.id === state.activeStringId) ?? null
      : null;
    const activeRaw = state.activeStringId ? state.strings[state.activeStringId]?.rawCents ?? null : null;
    meter = {
      activeLabel: activeRender?.label ?? null,
      targetHz: activeDef ? resolveStringTargetHz(activeDef) : null,
      cents: activeRender?.cents ?? null,
      rawCents: activeRender?.cents !== null ? activeRaw : null,
      liveLocked: activeRender?.liveLocked === true,
      lockProgress: activeRender?.lockProgress ?? 0,
      manualTarget: state.manualTargetStringId !== null,
      isChromatic: false,
      status: state.lastStatus,
      statusHint: statusHintFor(
        activeRender?.liveLocked === true,
        activeRender?.lockProgress ?? 0,
        activeRender?.cents ?? null,
        state.lastStatus,
      ),
    };
  }

  return {
    mode: state.mode,
    isChromatic,
    manualTargetStringId: state.manualTargetStringId,
    strings,
    meter,
    pulsePicker,
    celebrationProgress,
  };
}
