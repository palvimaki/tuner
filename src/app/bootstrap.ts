import { AudioEngine } from "../audio/audio-engine";
import type { AnalysisTarget } from "../audio/frame-protocol";
import { instrumentRegistry } from "./registry";
import {
  hasKnownMicGrant,
  hasOpenedInstallHint,
  hasOpenedControls,
  markControlsOpened,
  markInstallHintOpened,
  markMicGranted,
} from "./session";
import {
  applyAnalysisFrame,
  createInitialState,
  expireStaleReadings,
  resetForPreset,
  setManualTarget,
} from "./state";
import { createDebugOverlay, isDebugEnabled, type DebugOverlayHandle } from "./debug";
import { getPresetById } from "../domain/tuning";
import { resolveStringTargetHz, type TuningPreset } from "../domain/instrument";
import { createControls } from "../ui/controls";
import { Renderer } from "../ui/renderer";
import { buildRenderState } from "../ui/scene";
import { requestWakeLock, releaseWakeLock } from "../pwa/wake-lock";
import {
  checkForServiceWorkerUpdate,
  enableServiceWorkerAutoReload,
  loadVersionInfo,
  queryControllerVersion,
  registerServiceWorker,
} from "../pwa/version";
import { APP_VERSION, BUILD_TIME } from "../pwa/release";
import type { RenderState } from "../ui/scene";

function buildGlassVeil(): HTMLDivElement {
  const veil = document.createElement("div");
  veil.className = "glass-veil";
  const panel = document.createElement("div");
  panel.className = "mic-activation";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mic-button";
  button.setAttribute("aria-label", "Enable microphone");
  const capsule = document.createElement("span");
  capsule.className = "mic-capsule";
  const stand = document.createElement("span");
  stand.className = "mic-stand";
  const base = document.createElement("span");
  base.className = "mic-base";
  const label = document.createElement("span");
  label.className = "mic-button-label";
  label.textContent = "Enable microphone";
  button.append(capsule, stand, base);
  const recovery = document.createElement("p");
  recovery.className = "mic-recovery";
  recovery.hidden = true;
  recovery.setAttribute("role", "status");
  recovery.setAttribute("aria-live", "polite");
  recovery.setAttribute("aria-atomic", "true");
  panel.append(button, label, recovery);
  veil.appendChild(panel);
  return veil;
}

function micRecoveryMessage(error: unknown): string {
  const name =
    typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  if (name === "NotAllowedError") {
    return "Allow microphone access in your browser settings. Then tap Try again.";
  }
  if (name === "NotFoundError") {
    return "No microphone is available. Connect one, then tap Try again.";
  }
  if (name === "NotReadableError") {
    return "Your microphone is busy. Close other apps, then tap Try again.";
  }
  if (name === "NotSupportedError") {
    return "This browser does not support microphone access. Use a supported browser, then tap Try again.";
  }
  if (name === "TimeoutError") {
    return "Microphone access did not start. Close this page, open it again, then tap Try again.";
  }
  if (name === "NotRunningError") {
    return "The microphone did not start. Check browser settings, then tap Try again.";
  }
  return "The microphone did not start. Check browser settings, then tap Try again.";
}

function targetsForPreset(preset: TuningPreset): AnalysisTarget[] {
  return preset.strings.map((stringDef) => ({
    id: stringDef.id,
    hz: resolveStringTargetHz(stringDef),
  }));
}

function manualTargetHzFor(preset: TuningPreset, stringId: string | null): number | null {
  if (!stringId || preset.isChromatic) return null;
  const def = preset.strings.find((s) => s.id === stringId);
  return def ? resolveStringTargetHz(def) : null;
}

type StartSource = "auto" | "user";

const USER_MIC_START_TIMEOUT_MS = 20_000;
const STALE_WATCHDOG_INTERVAL_MS = 60;

interface StartInFlight {
  promise: Promise<void>;
  source: StartSource;
}

function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export async function bootstrapApp(root: HTMLElement): Promise<void> {
  // Attach controllerchange listener synchronously BEFORE any async bootstrap work.
  enableServiceWorkerAutoReload();
  const version = await loadVersionInfo().catch(() => ({
    appVersion: APP_VERSION,
    buildTime: BUILD_TIME,
  }));
  void registerServiceWorker();

  const instrument = instrumentRegistry.guitar;
  let preset = getPresetById(instrument.presets, instrument.defaultPresetId);
  let state = createInitialState(preset);

  const ariaLive = document.createElement("div");
  ariaLive.className = "sr-only";
  ariaLive.setAttribute("role", "status");
  ariaLive.setAttribute("aria-live", "polite");
  ariaLive.setAttribute("aria-atomic", "true");
  let lastAnnouncement = "";
  const announce = (renderState: RenderState): void => {
    let text = "";
    if (renderState.mode === "completed") {
      text = "All strings tuned.";
    } else if (renderState.meter?.activeLabel) {
      text = renderState.meter.liveLocked
        ? `${renderState.meter.activeLabel}, in tune`
        : renderState.meter.activeLabel;
    } else {
      const active = renderState.strings.find((stringState) => stringState.active);
      if (active) {
        text = active.inTune ? `${active.label}, in tune` : active.label;
      }
    }
    if (text !== lastAnnouncement) {
      lastAnnouncement = text;
      ariaLive.textContent = text;
    }
  };

  const shell = document.createElement("div");
  shell.className = "app-shell";
  const canvas = document.createElement("canvas");
  canvas.className = "stage";
  const renderer = new Renderer(canvas);

  const engine = new AudioEngine(instrument, version);

  const syncUi = (nowMs = performance.now()): RenderState => {
    const renderState = buildRenderState(state, preset, !hasOpenedControls(), nowMs);
    controls.setStringLabels(renderState.strings, state.manualTargetStringId);
    renderer.setState(renderState);
    announce(renderState);
    return renderState;
  };

  const controls = createControls({
    presets: instrument.presets,
    activePresetId: preset.id,
    installPulse: !hasOpenedInstallHint(),
    pulse: !hasOpenedControls(),
    onInstallOpenOnce() {
      markInstallHintOpened();
      controls.setInstallPulse(false);
    },
    onOpenOnce() {
      markControlsOpened();
      controls.setPulse(false);
    },
    onSelect(presetId) {
      preset = getPresetById(instrument.presets, presetId);
      state = resetForPreset(preset);
      controls.setActivePreset(presetId);
      controls.setPulse(false);
      syncUi(performance.now());
      engine.setTargets(targetsForPreset(preset), {
        manualTargetHz: null,
        chromatic: preset.isChromatic === true,
      });
    },
    onSelectString(stringId) {
      setManualTarget(state, preset, stringId, performance.now());
      syncUi(performance.now());
      engine.setTargets(targetsForPreset(preset), {
        manualTargetHz: manualTargetHzFor(preset, state.manualTargetStringId),
        chromatic: preset.isChromatic === true,
      });
    },
  });

  const debugOverlay: DebugOverlayHandle | null = isDebugEnabled() ? createDebugOverlay() : null;
  if (debugOverlay) {
    if (typeof engine.getDiagnostics === "function") {
      debugOverlay.setCaptureProvider(() => engine.getDiagnostics());
    }
    void queryControllerVersion().then((swVer) => debugOverlay.setSwVersion(swVer));
  }

  const glassVeil = buildGlassVeil();
  if (debugOverlay) {
    shell.append(canvas, controls.root, glassVeil, debugOverlay.root, ariaLive);
  } else {
    shell.append(canvas, controls.root, glassVeil, ariaLive);
  }
  root.replaceChildren(shell);

  const micButton = glassVeil.querySelector<HTMLButtonElement>("button");
  const micButtonLabel = glassVeil.querySelector<HTMLSpanElement>(".mic-button-label");
  const micRecovery = glassVeil.querySelector<HTMLParagraphElement>(".mic-recovery");
  const setMicButtonEnabled = (enabled: boolean): void => {
    micButton!.disabled = !enabled;
    micButton!.setAttribute("aria-disabled", String(!enabled));
  };
  const clearRecovery = (): void => {
    micRecovery!.hidden = true;
    micRecovery!.textContent = "";
    micButton!.setAttribute("aria-label", "Enable microphone");
    micButtonLabel!.textContent = "Enable microphone";
    setMicButtonEnabled(true);
  };
  const showProgress = (): void => {
    micRecovery!.hidden = false;
    micRecovery!.textContent = "Waiting for microphone access.";
    micButton!.setAttribute("aria-label", "Starting microphone");
    micButtonLabel!.textContent = "Starting microphone...";
    setMicButtonEnabled(false);
  };
  const showRecovery = (error: unknown): void => {
    micRecovery!.hidden = false;
    micRecovery!.textContent = micRecoveryMessage(error);
    micButton!.setAttribute("aria-label", "Try again");
    micButtonLabel!.textContent = "Try again";
    setMicButtonEnabled(true);
  };

  let audioWasLive = false;
  let resumeAfterVisibilityRestore = false;
  let lifecycleGeneration = 0;
  let activeStartToken = 0;
  let startInFlight: StartInFlight | null = null;
  let watchdogId: number | null = null;

  const stopWatchdog = (): void => {
    if (watchdogId !== null && typeof window.clearInterval === "function") {
      window.clearInterval(watchdogId);
      watchdogId = null;
    }
  };

  const startWatchdog = (): void => {
    if (watchdogId !== null || typeof window.setInterval !== "function") return;
    watchdogId = window.setInterval(() => {
      const nowMs = performance.now();
      const prevManualId = state.manualTargetStringId;
      if (expireStaleReadings(state, preset, nowMs)) {
        syncUi(nowMs);
        if (state.manualTargetStringId !== prevManualId) {
          engine.setTargets(targetsForPreset(preset), {
            manualTargetHz: manualTargetHzFor(preset, state.manualTargetStringId),
            chromatic: preset.isChromatic === true,
          });
        }
      }
    }, STALE_WATCHDOG_INTERVAL_MS);
  };

  const detachEngine = (): void => {
    stopWatchdog();
    void engine.stop().catch(() => undefined);
  };

  engine.onFrame((frame) => {
    const nowMs = performance.now();
    applyAnalysisFrame(state, frame, preset, nowMs);
    const renderState = syncUi(nowMs);
    if (debugOverlay) {
      const drawn =
        typeof renderer.renderAt === "function"
          ? renderer.renderAt(nowMs)
          : typeof renderer.getLastDrawnTelemetry === "function"
            ? renderer.getLastDrawnTelemetry()
            : null;
      const lockState = renderState.meter?.liveLocked
        ? "locked"
        : (renderState.meter?.lockProgress ?? 0) > 0
          ? "locking"
          : "idle";
      debugOverlay.recordFrame(frame, {
        arrivalMs: nowMs,
        activeString: renderState.meter?.activeLabel ?? null,
        targetHz: renderState.meter?.targetHz ?? null,
        rawCents: renderState.meter?.rawCents ?? null,
        displayCents: renderState.meter?.cents ?? null,
        dotX: drawn?.dotX ?? null,
        meterCenterX: drawn?.meterCenterX ?? null,
        lockState,
      });
    }
  });

  if (typeof engine.onHealth === "function") {
    engine.onHealth((event) => {
      if (event.reason === "track_mute" || event.reason === "track_ended" || event.reason === "processor_error") {
        const nowMs = performance.now();
        if (expireStaleReadings(state, preset, nowMs, true)) {
          syncUi(nowMs);
        }
      }
    });
  }

  const runStartAudio = async (token: number, source: StartSource): Promise<void> => {
    const generation = lifecycleGeneration;
    try {
      if (source === "user") showProgress();
      const startPromise = engine.start(targetsForPreset(preset), {
        manualTargetHz: manualTargetHzFor(preset, state.manualTargetStringId),
        chromatic: preset.isChromatic === true,
      });
      if (source === "user") {
        let timeoutId: number | undefined;
        try {
          await Promise.race([
            startPromise,
            new Promise<never>((_resolve, reject) => {
              timeoutId = window.setTimeout(() => {
                reject(
                  namedError(
                    "TimeoutError",
                    "The microphone request did not finish within 20 seconds.",
                  ),
                );
              }, USER_MIC_START_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        }
      } else {
        await startPromise;
      }
      if (document.hidden || generation !== lifecycleGeneration || token !== activeStartToken) {
        if (token === activeStartToken) {
          detachEngine();
          audioWasLive = false;
          glassVeil.hidden = false;
        }
        return;
      }
      if (!engine.isRunning()) {
        if (token === activeStartToken) {
          audioWasLive = false;
          glassVeil.hidden = false;
          detachEngine();
          if (token !== activeStartToken) return;
          showRecovery(namedError("NotRunningError", "The audio context did not start."));
        }
        return;
      }
      markMicGranted();
      audioWasLive = true;
      clearRecovery();
      glassVeil.hidden = true;
      startWatchdog();
      await requestWakeLock();
    } catch (error) {
      if (token === activeStartToken) {
        audioWasLive = false;
        glassVeil.hidden = false;
        detachEngine();
        if (token === activeStartToken) showRecovery(error);
      }
    }
  };

  const startAudio = async (source: StartSource): Promise<void> => {
    let token: number;
    if (startInFlight) {
      if (source !== "user" || startInFlight.source !== "auto") {
        await startInFlight.promise;
        return;
      }
      lifecycleGeneration += 1;
      token = (activeStartToken += 1);
      audioWasLive = false;
      glassVeil.hidden = false;
      showProgress();
      detachEngine();
    } else {
      token = (activeStartToken += 1);
    }
    const entry: StartInFlight = {
      source,
      promise: Promise.resolve(),
    };
    entry.promise = runStartAudio(token, source).finally(() => {
      if (startInFlight === entry) {
        startInFlight = null;
      }
    });
    startInFlight = entry;
    return entry.promise;
  };

  const cancelPendingUserStart = (): boolean => {
    const entry = startInFlight;
    if (!entry || entry.source !== "user") return false;

    activeStartToken += 1;
    audioWasLive = false;
    glassVeil.hidden = false;
    detachEngine();
    if (startInFlight === entry) startInFlight = null;
    showRecovery(
      namedError(
        "NotRunningError",
        "The microphone request was stopped while the page was inactive.",
      ),
    );
    return true;
  };

  micButton?.addEventListener("click", () => {
    void startAudio("user");
  });

  if (hasKnownMicGrant()) {
    void startAudio("auto");
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      lifecycleGeneration += 1;
      resumeAfterVisibilityRestore = audioWasLive;
      audioWasLive = false;
      glassVeil.hidden = false;
      void releaseWakeLock();
      if (expireStaleReadings(state, preset, performance.now(), true)) {
        syncUi(performance.now());
      }
      if (!cancelPendingUserStart()) detachEngine();
      return;
    }
    void checkForServiceWorkerUpdate();
    if (resumeAfterVisibilityRestore) {
      resumeAfterVisibilityRestore = false;
      void startAudio("auto");
    }
  });

  window.addEventListener("pagehide", () => {
    lifecycleGeneration += 1;
    audioWasLive = false;
    resumeAfterVisibilityRestore = false;
    void releaseWakeLock();
    if (!cancelPendingUserStart()) detachEngine();
  });

  window.addEventListener("beforeunload", () => {
    lifecycleGeneration += 1;
    void releaseWakeLock();
    detachEngine();
  });

  syncUi(performance.now());
}
