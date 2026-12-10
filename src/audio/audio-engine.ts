import type { Instrument } from "../domain/instrument";
import type { AnalysisFrame, AnalysisTarget } from "./frame-protocol";
import type { VersionInfo } from "../pwa/version";
import { APP_VERSION, BUILD_TIME } from "../pwa/release";
import tunerProcessorUrl from "./worklets/tuner-processor.ts?worker&url";

const DEFAULT_MIN_HZ = 55;
const DEFAULT_MAX_HZ = 1600;

// Convert the instrument's configured frequency range into pitch search bounds.
// Lower the floor only when the instrument needs it (e.g. bass E1 ~ 41 Hz);
// guitar keeps the 55 Hz floor cleanly above 50 Hz mains hum.
function rangeToBounds(rangeHz?: [number, number]): { minHz: number; maxHz: number } {
  if (!rangeHz) return { minHz: DEFAULT_MIN_HZ, maxHz: DEFAULT_MAX_HZ };
  const minHz = rangeHz[0] < DEFAULT_MIN_HZ ? Math.max(25, rangeHz[0] * 0.8) : DEFAULT_MIN_HZ;
  return { minHz, maxHz: DEFAULT_MAX_HZ };
}

export interface TargetConfigOptions {
  manualTargetHz?: number | null;
  chromatic?: boolean;
}

export interface AudioHealthEvent {
  reason: "track_mute" | "track_unmute" | "track_ended" | "processor_error";
  detail?: string;
}

export interface CaptureDiagnostics {
  sampleRate: number | null;
  contextState: AudioContextState | "closed" | "none";
  trackReadyState: string | null;
  trackMuted: boolean | null;
  trackSettings: MediaTrackSettings | null;
  processorUrl: string;
  generation: number;
}

type FrameListener = (frame: AnalysisFrame) => void;
type HealthListener = (event: AudioHealthEvent) => void;

function unsupportedAudioError(): DOMException {
  return new DOMException("This browser cannot start the tuner microphone.", "NotSupportedError");
}

function assertAudioSupport(): void {
  if (
    typeof navigator === "undefined"
    || !navigator.mediaDevices
    || typeof navigator.mediaDevices.getUserMedia !== "function"
    || typeof AudioContext === "undefined"
    || typeof AudioWorkletNode === "undefined"
  ) {
    throw unsupportedAudioError();
  }
}

export class AudioEngine {
  private context: AudioContext | null = null;
  private processor: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private silentGain: GainNode | null = null;
  private stream: MediaStream | null = null;
  private generation = 0;
  private currentTargets: AnalysisTarget[] = [];
  private currentOptions: TargetConfigOptions = {};
  private targetConfigVersion = 0;
  private readonly listeners = new Set<FrameListener>();
  private readonly healthListeners = new Set<HealthListener>();
  private readonly version: VersionInfo;

  constructor(
    private readonly instrument: Instrument,
    version?: VersionInfo,
  ) {
    this.version = version ?? { appVersion: APP_VERSION, buildTime: BUILD_TIME };
  }

  onFrame(listener: FrameListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onHealth(listener: HealthListener): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  private emit(frame: AnalysisFrame): void {
    for (const listener of this.listeners) {
      listener(frame);
    }
  }

  private emitHealth(event: AudioHealthEvent): void {
    for (const listener of this.healthListeners) {
      listener(event);
    }
  }

  getGeneration(): number {
    return this.generation;
  }

  getVersion(): VersionInfo {
    return this.version;
  }

  getDiagnostics(): CaptureDiagnostics {
    const track = this.stream?.getTracks?.()[0] ?? null;
    const settings =
      track && typeof track.getSettings === "function" ? track.getSettings() : null;
    return {
      sampleRate: this.context?.sampleRate ?? null,
      contextState: this.context?.state ?? "none",
      trackReadyState: track && "readyState" in track ? String(track.readyState) : null,
      trackMuted: track && "muted" in track ? Boolean(track.muted) : null,
      trackSettings: settings,
      processorUrl: tunerProcessorUrl,
      generation: this.generation,
    };
  }

  async start(targets: AnalysisTarget[], options: TargetConfigOptions = {}): Promise<void> {
    assertAudioSupport();
    const startConfigVersion = this.targetConfigVersion;
    this.currentTargets = targets;
    this.currentOptions = { ...options };
    let context = this.context;
    if (!context) {
      try {
        context = new AudioContext({ latencyHint: "interactive" });
      } catch (error) {
        if (error instanceof TypeError) throw unsupportedAudioError();
        throw error;
      }
      this.context = context;
    }
    if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
      throw unsupportedAudioError();
    }
    if (context.state === "suspended") {
      await context.resume();
      const stateAfterResume = (context as { readonly state: AudioContextState }).state;
      if (this.context !== context || stateAfterResume === "closed") return;
      if (stateAfterResume !== "running") return;
    }
    if (!this.processor) {
      await context.audioWorklet.addModule(tunerProcessorUrl);
      if (this.context !== context) return;
      this.generation += 1;
      const processor = new AudioWorkletNode(context, "tuner-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          onsetThresholdDb: 6,
          onsetDebounceMs: 100,
          targets: this.currentTargets,
          manualTargetHz: this.currentOptions.manualTargetHz ?? null,
          chromatic: this.currentOptions.chromatic ?? false,
          generation: this.generation,
          ...rangeToBounds(this.instrument.analysis?.rangeHz),
        },
      });
      processor.port.onmessage = (event: MessageEvent<AnalysisFrame>) => this.emit(event.data);
      if ("onprocessorerror" in processor) {
        processor.onprocessorerror = () => {
          this.emitHealth({ reason: "processor_error" });
        };
      }
      this.silentGain = context.createGain();
      this.silentGain.gain.value = 0;
      processor.connect(this.silentGain).connect(context.destination);
      this.processor = processor;
    }
    if (!this.stream) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      if (this.context !== context || !this.processor) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      for (const track of stream.getTracks()) {
        if (typeof track.addEventListener === "function") {
          track.addEventListener("mute", () => this.emitHealth({ reason: "track_mute" }));
          track.addEventListener("unmute", () => this.emitHealth({ reason: "track_unmute" }));
          track.addEventListener("ended", () => this.emitHealth({ reason: "track_ended" }));
        }
      }
      this.sourceNode = context.createMediaStreamSource(stream);
      this.sourceNode.connect(this.processor);
    }
    if (this.targetConfigVersion === startConfigVersion) {
      this.setTargets(targets, options);
    } else {
      this.setTargets(this.currentTargets, this.currentOptions);
    }
  }

  setTargets(targets: AnalysisTarget[], options: TargetConfigOptions = {}): void {
    this.targetConfigVersion += 1;
    this.currentTargets = targets;
    this.currentOptions = { ...options };
    this.generation += 1;
    this.processor?.port.postMessage({
      type: "config",
      targets,
      manualTargetHz: options.manualTargetHz ?? null,
      chromatic: options.chromatic ?? false,
      generation: this.generation,
      onsetThresholdDb: 6,
      onsetDebounceMs: 100,
      ...rangeToBounds(this.instrument.analysis?.rangeHz),
    });
  }

  isRunning(): boolean {
    return this.context?.state === "running";
  }

  async suspend(): Promise<void> {
    await this.context?.suspend();
  }

  async stop(): Promise<void> {
    this.sourceNode?.disconnect();
    this.sourceNode = null;

    for (const track of this.stream?.getTracks() ?? []) {
      track.stop();
    }
    this.stream = null;

    this.processor?.disconnect();
    this.processor = null;
    this.silentGain?.disconnect();
    this.silentGain = null;

    const context = this.context;
    this.context = null;
    await context?.close();
  }

  async resume(): Promise<void> {
    await this.context?.resume();
  }
}
