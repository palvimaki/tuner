import type { AnalysisFrame, PitchCandidate } from "../audio/frame-protocol";
import type { CaptureDiagnostics } from "../audio/audio-engine";
import { APP_VERSION } from "../pwa/release";

export interface DebugFrameRecord {
  timestamp: number;
  arrivalMs: number;
  sequence: number | null;
  generation: number | null;
  sampleRate: number | null;
  windowStartSample: number | null;
  windowEndSample: number | null;
  rmsDb: number;
  noiseFloorDb: number | null;
  snrDb: number | null;
  rawF0: number | null;
  trackedF0: number | null;
  candidateHz: number | null;
  clarity: number;
  voiced: boolean;
  onset: boolean;
  status: string;
  rejectionReason: string | null;
  activeString: string | null;
  targetHz: number | null;
  rawCents: number | null;
  displayCents: number | null;
  dotX: number | null;
  meterCenterX: number | null;
  lockState: "idle" | "locking" | "locked";
  candidates: PitchCandidate[] | null;
  swVersion: string | null;
  appVersion: string;
  processorVersion: string | null;
}

export interface DebugDivergenceSummary {
  classification:
    | "none"
    | "build_mismatch"
    | "missing_samples"
    | "harmonic_selection"
    | "stale_reading"
    | "display_mismatch";
  firstSequence: number | null;
  detail: string;
}

export interface DebugSnapshot {
  schemaVersion: 1;
  exportedAt: string;
  appVersion: string;
  swVersion: string | null;
  capture: CaptureDiagnostics | null;
  visibility: string;
  divergence: DebugDivergenceSummary;
  frames: DebugFrameRecord[];
}

const RING_CAPACITY = 260; // ~5.2 seconds at 20 ms hops

export function isDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("debug") === "1";
  } catch {
    return false;
  }
}

export function diagnoseFrames(
  frames: readonly DebugFrameRecord[],
  appVersion: string,
  swVersion: string | null,
): DebugDivergenceSummary {
  if (swVersion && swVersion !== appVersion) {
    return {
      classification: "build_mismatch",
      firstSequence: frames[0]?.sequence ?? null,
      detail: `SW ${swVersion} differs from app ${appVersion}`,
    };
  }
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    if (f.processorVersion && f.processorVersion !== appVersion) {
      return {
        classification: "build_mismatch",
        firstSequence: f.sequence,
        detail: `Processor ${f.processorVersion} differs from app ${appVersion}`,
      };
    }
    if (i > 0) {
      const prev = frames[i - 1];
      if (
        prev.sequence !== null &&
        f.sequence !== null &&
        f.generation === prev.generation &&
        f.sequence > prev.sequence + 1
      ) {
        return {
          classification: "missing_samples",
          firstSequence: f.sequence,
          detail: `Sequence gap ${prev.sequence} -> ${f.sequence}`,
        };
      }
    }
    if (f.status === "ambiguous" || f.status === "mixed") {
      return {
        classification: "harmonic_selection",
        firstSequence: f.sequence,
        detail: `${f.status}: ${f.rejectionReason ?? "unresolved"}`,
      };
    }
    if (!f.voiced && f.dotX !== null) {
      return {
        classification: "display_mismatch",
        firstSequence: f.sequence,
        detail: "Dot drawn on unvoiced frame",
      };
    }
  }
  return {
    classification: "none",
    firstSequence: null,
    detail: "No divergence detected in buffer",
  };
}

export interface DebugOverlayHandle {
  root: HTMLDivElement;
  recordFrame(
    frame: AnalysisFrame,
    meta: {
      arrivalMs: number;
      activeString: string | null;
      targetHz: number | null;
      rawCents: number | null;
      displayCents: number | null;
      dotX: number | null;
      meterCenterX: number | null;
      lockState: "idle" | "locking" | "locked";
    },
  ): void;
  setSwVersion(version: string | null): void;
  setCaptureProvider(provider: () => CaptureDiagnostics): void;
  exportSnapshot(): DebugSnapshot;
}

export function createDebugOverlay(): DebugOverlayHandle {
  const ring: DebugFrameRecord[] = [];
  let swVersion: string | null = null;
  let captureProvider: (() => CaptureDiagnostics) | null = null;

  const root = document.createElement("div");
  root.className = "debug-hud";
  root.setAttribute("aria-label", "Diagnostics overlay");

  const readout = document.createElement("pre");
  readout.className = "debug-readout";
  readout.textContent = `v${APP_VERSION} waiting...`;

  const actions = document.createElement("div");
  actions.className = "debug-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "debug-btn";
  copyBtn.textContent = "Copy JSON";

  const downloadBtn = document.createElement("button");
  downloadBtn.type = "button";
  downloadBtn.className = "debug-btn";
  downloadBtn.textContent = "Download JSON";

  actions.append(copyBtn, downloadBtn);
  root.append(readout, actions);

  const exportSnapshot = (): DebugSnapshot => {
    const frames = ring.slice();
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      appVersion: APP_VERSION,
      swVersion,
      capture: captureProvider ? captureProvider() : null,
      visibility: typeof document !== "undefined" ? document.visibilityState : "unknown",
      divergence: diagnoseFrames(frames, APP_VERSION, swVersion),
      frames,
    };
  };

  copyBtn.addEventListener("click", async () => {
    const payload = JSON.stringify(exportSnapshot(), null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      copyBtn.textContent = "Copied";
      window.setTimeout(() => {
        copyBtn.textContent = "Copy JSON";
      }, 1200);
    } catch {
      copyBtn.textContent = "Copy failed";
    }
  });

  downloadBtn.addEventListener("click", () => {
    const payload = JSON.stringify(exportSnapshot(), null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `tuner-debug-${APP_VERSION}-${Date.now()}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  return {
    root,
    setSwVersion(version) {
      swVersion = version;
    },
    setCaptureProvider(provider) {
      captureProvider = provider;
    },
    exportSnapshot,
    recordFrame(frame, meta) {
      const record: DebugFrameRecord = {
        timestamp: frame.timestampMs,
        arrivalMs: meta.arrivalMs,
        sequence: frame.sequence ?? null,
        generation: frame.generation ?? null,
        sampleRate: frame.sampleRate ?? null,
        windowStartSample: frame.windowStartSample ?? null,
        windowEndSample: frame.windowEndSample ?? null,
        rmsDb: Number(frame.rmsDb.toFixed(1)),
        noiseFloorDb:
          typeof frame.noiseFloorDb === "number" ? Number(frame.noiseFloorDb.toFixed(1)) : null,
        snrDb: typeof frame.snrDb === "number" ? Number(frame.snrDb.toFixed(1)) : null,
        rawF0: frame.rawHz && frame.rawHz > 0 ? Number(frame.rawHz.toFixed(3)) : null,
        trackedF0: frame.hz > 0 ? Number(frame.hz.toFixed(3)) : null,
        candidateHz:
          typeof frame.candidateHz === "number" ? Number(frame.candidateHz.toFixed(3)) : null,
        clarity: Number(frame.clarity.toFixed(3)),
        voiced: frame.voiced === true,
        onset: frame.onset,
        status: frame.status ?? "unvoiced",
        rejectionReason: frame.rejectionReason ?? null,
        activeString: meta.activeString,
        targetHz: meta.targetHz !== null ? Number(meta.targetHz.toFixed(3)) : null,
        rawCents: meta.rawCents !== null ? Number(meta.rawCents.toFixed(2)) : null,
        displayCents: meta.displayCents !== null ? Number(meta.displayCents.toFixed(2)) : null,
        dotX: meta.dotX !== null ? Number(meta.dotX.toFixed(2)) : null,
        meterCenterX:
          meta.meterCenterX !== null ? Number(meta.meterCenterX.toFixed(2)) : null,
        lockState: meta.lockState,
        candidates: frame.candidates ?? null,
        swVersion,
        appVersion: APP_VERSION,
        processorVersion: frame.version ?? null,
      };

      ring.push(record);
      if (ring.length > RING_CAPACITY) {
        ring.shift();
      }

      const hzStr = record.trackedF0 !== null ? `${record.trackedF0.toFixed(2)} Hz` : "---";
      const centsStr =
        record.displayCents !== null
          ? `${record.displayCents >= 0 ? "+" : ""}${record.displayCents.toFixed(1)} c`
          : "---";
      const snrStr = record.snrDb !== null ? `${record.snrDb.toFixed(1)} dB` : "---";
      readout.textContent =
        `v${APP_VERSION} sw:${swVersion ?? "none"} sr:${record.sampleRate ?? "?"}\n` +
        `${record.activeString ?? "-"} ${hzStr} (${centsStr}) [${record.status}]\n` +
        `rms:${record.rmsDb}dB snr:${snrStr} cl:${record.clarity} ${record.lockState}`;
    },
  };
}
