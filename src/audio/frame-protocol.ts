export interface AnalysisTarget {
  id: string;
  hz: number;
}

export interface AnalysisFrame {
  hz: number;
  rawHz?: number;
  clarity: number;
  confidence?: number;
  rmsDb: number;
  shortRmsDb: number;
  slowRmsDb: number;
  onset: boolean;
  amplitude: number;
  sampleWindow: number;
  timestampMs: number;
  lowConfidence?: boolean;
  stableTail?: boolean;
  transientSuppressed?: boolean;
}

export interface WorkletConfig {
  targets?: AnalysisTarget[];
  onsetThresholdDb: number;
  onsetDebounceMs: number;
  minHz?: number;
  maxHz?: number;
}
