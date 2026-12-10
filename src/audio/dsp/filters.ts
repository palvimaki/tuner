export const BUTTERWORTH_HPF_HZ = 27.5;
export const GENTLE_LPF_HZ = 3500;

export class ButterworthHighPass {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(sampleRate: number, cutoffHz = BUTTERWORTH_HPF_HZ) {
    const fc = Math.max(5, Math.min(sampleRate * 0.25, cutoffHz));
    const k = Math.tan((Math.PI * fc) / sampleRate);
    const k2 = k * k;
    const sqrt2k = Math.SQRT2 * k;
    const denom = 1 + sqrt2k + k2;
    this.b0 = 1 / denom;
    this.b1 = -2 / denom;
    this.b2 = 1 / denom;
    this.a1 = (2 * (k2 - 1)) / denom;
    this.a2 = (1 - sqrt2k + k2) / denom;
  }

  processSample(x: number): number {
    const y =
      this.b0 * x +
      this.b1 * this.x1 +
      this.b2 * this.x2 -
      this.a1 * this.y1 -
      this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  reset(): void {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }
}

export class OnePoleLowPass {
  private readonly alpha: number;
  private state = 0;

  constructor(sampleRate: number, cutoffHz = GENTLE_LPF_HZ) {
    const fc = Math.max(100, Math.min(sampleRate * 0.45, cutoffHz));
    this.alpha = 1 - Math.exp((-2 * Math.PI * fc) / sampleRate);
  }

  processSample(x: number): number {
    this.state += this.alpha * (x - this.state);
    return this.state;
  }

  reset(): void {
    this.state = 0;
  }
}
