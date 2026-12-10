export interface AnalysisTarget {
  id: string;
  hz: number;
}

export type AnalysisStatus =
  | "voiced"
  | "unvoiced"
  | "ambiguous"
  | "mixed"
  | "transient"
  | "low_snr";

export interface PitchCandidate {
  hz: number;
  clarity: number;
  harmonicScore: number;
  residualRatio: number;
  distinguishingSnrDb: number;
}

export interface AnalysisFrame {
  version?: string;
  sequence?: number;
  generation?: number;
  sampleRate?: number;
  windowStartSample?: number;
  windowEndSample?: number;
  hz: number;
  rawHz?: number;
  candidateHz?: number | null;
  status?: AnalysisStatus;
  rejectionReason?: string | null;
  voiced?: boolean;
  clarity: number;
  confidence?: number;
  rmsDb: number;
  shortRmsDb: number;
  slowRmsDb: number;
  noiseFloorDb?: number;
  snrDb?: number;
  onset: boolean;
  amplitude: number;
  sampleWindow: number;
  timestampMs: number;
  lowConfidence?: boolean;
  stableTail?: boolean;
  transientSuppressed?: boolean;
  candidates?: PitchCandidate[];
}

export interface WorkletConfig {
  targets?: AnalysisTarget[];
  manualTargetHz?: number | null;
  chromatic?: boolean;
  generation?: number;
  onsetThresholdDb: number;
  onsetDebounceMs: number;
  minHz?: number;
  maxHz?: number;
}
