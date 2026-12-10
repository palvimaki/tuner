import { computeStringXs, type RenderState } from "./scene";

export const ASYMPTOTIC_HALF_SCALE_CENTS = 50;
// Critically damped spring: 95% step settling in 100 ms (4.744 / 0.100 s).
export const SPRING_OMEGA = 4.744 / 0.1;

const METER_TICKS_CENTS = [-50, -25, -10, 0, 10, 25, 50] as const;

export function centsToNormalizedOffset(cents: number): number {
  return cents / (ASYMPTOTIC_HALF_SCALE_CENTS + Math.abs(cents));
}

export function centsToMeterOffsetPx(cents: number, radiusPx: number): number {
  return radiusPx * centsToNormalizedOffset(cents);
}

/**
 * Legacy helper retained for compatibility: maps cents to asymptotic shift in pixels
 * using the canonical 120 px default meter half-span.
 */
export function centsToGuideShiftPx(cents: number, radiusPx = 120): number {
  return centsToMeterOffsetPx(cents, radiusPx);
}

export function stepCriticallyDampedSpring(
  x: number,
  v: number,
  xGoal: number,
  dtSec: number,
  omega = SPRING_OMEGA,
): { x: number; v: number } {
  const clampedDt = Math.max(0, Math.min(0.1, dtSec));
  const e = x - xGoal;
  const b = v + omega * e;
  const q = Math.exp(-omega * clampedDt);
  return {
    x: xGoal + (e + b * clampedDt) * q,
    v: (v - omega * b * clampedDt) * q,
  };
}

export interface DrawnMeterTelemetry {
  dotX: number | null;
  meterCenterX: number;
  meterRadiusPx: number;
  activeLabel: string | null;
  cents: number | null;
  liveLocked: boolean;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function formatSignedCents(cents: number): string {
  const rounded = Math.round(cents);
  if (rounded === 0) return "0 c";
  return `${rounded > 0 ? "+" : ""}${rounded} c`;
}

export class Renderer {
  private readonly context: CanvasRenderingContext2D;
  private dotOffsetPx = 0;
  private dotVelocity = 0;
  private dotInitialized = false;
  private lastTargetKey: string | null = null;
  private lastRenderMs = 0;
  private width = 390;
  private height = 844;
  private rafId: number | null = null;
  private lastTelemetry: DrawnMeterTelemetry = {
    dotX: null,
    meterCenterX: 195,
    meterRadiusPx: 120,
    activeLabel: null,
    cents: null,
    liveLocked: false,
  };

  private state: RenderState = {
    mode: "idle",
    isChromatic: false,
    manualTargetStringId: null,
    strings: [],
    meter: {
      activeLabel: null,
      targetHz: null,
      cents: null,
      rawCents: null,
      liveLocked: false,
      lockProgress: 0,
      manualTarget: false,
      isChromatic: false,
      status: "unvoiced",
      statusHint: null,
    },
    pulsePicker: false,
    celebrationProgress: 0,
  };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    options: { autoStart?: boolean; width?: number; height?: number; dpr?: number } = {},
  ) {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas2D unavailable");
    this.context = context;
    if (options.width !== undefined && options.height !== undefined) {
      this.setViewport(options.width, options.height, options.dpr ?? 1);
    } else {
      this.resize();
      if (typeof window !== "undefined") {
        window.addEventListener("resize", this.resize);
      }
    }
    if (options.autoStart !== false && typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(this.renderLoop);
    }
  }

  setState(state: RenderState): void {
    this.state = state;
  }

  getLastDrawnTelemetry(): DrawnMeterTelemetry {
    return { ...this.lastTelemetry };
  }

  setViewport(width: number, height: number, dpr = 1): void {
    this.width = width;
    this.height = height;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    if (this.canvas.style) {
      this.canvas.style.width = `${width}px`;
      this.canvas.style.height = `${height}px`;
    }
    this.context.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  destroy(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", this.resize);
    }
  }

  private resize = (): void => {
    if (typeof window === "undefined") return;
    const ratio = window.devicePixelRatio || 1;
    this.setViewport(window.innerWidth, window.innerHeight, ratio);
  };

  private renderLoop = (timestamp: number): void => {
    this.renderAt(timestamp);
    this.rafId = requestAnimationFrame(this.renderLoop);
  };

  renderAt(timestamp: number): DrawnMeterTelemetry {
    const { context, width, height } = this;
    const dtMs =
      this.lastRenderMs > 0 ? Math.max(0, Math.min(100, timestamp - this.lastRenderMs)) : 16.67;
    this.lastRenderMs = timestamp;
    const dtSec = dtMs / 1000;

    // 1. Warm dark wood stage gradient
    const gradient = context.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, "#120b08");
    gradient.addColorStop(0.5, "#1c130f");
    gradient.addColorStop(1, "#090606");
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);

    // 2. Six stationary vertical strings (ZERO horizontal rail wobble!)
    const stringCount = this.state.strings.length;
    const xs = computeStringXs(width, stringCount);

    if (stringCount > 1) {
      const railWidth = Math.min(28, Math.max(14, width * 0.04));
      context.fillStyle = "rgba(171, 118, 72, 0.14)";
      context.fillRect(xs[0] - railWidth - 8, 36, railWidth, height - 72);
      context.fillRect(xs[xs.length - 1] + 8, 36, railWidth, height - 72);
    }

    const stringTop = Math.max(116, height * 0.16);
    const stringBottom = height - 48;
    const settledBadgeY = Math.min(stringBottom - 26, height * 0.78);

    this.state.strings.forEach((stringState, index) => {
      const x = xs[index];
      const active = stringState.active;
      const liveLocked = stringState.liveLocked;
      const sessionLocked = stringState.locked;
      const ampGlow = active ? Math.min(1, stringState.amplitude * 2.2) : 0;

      const strokeColor = liveLocked
        ? "rgba(88, 226, 122, 0.98)"
        : active
          ? "rgba(249, 233, 179, 0.94)"
          : sessionLocked
            ? "rgba(88, 226, 122, 0.56)"
            : "rgba(198, 189, 170, 0.44)";

      context.save();
      context.strokeStyle = strokeColor;
      context.lineWidth = active ? 2.6 + ampGlow * 1.1 : sessionLocked ? 2.1 : 1.5;
      context.shadowBlur = liveLocked ? 18 : active ? 14 + ampGlow * 8 : sessionLocked ? 8 : 0;
      context.shadowColor =
        liveLocked || sessionLocked
          ? "rgba(74, 222, 128, 0.65)"
          : "rgba(255, 234, 180, 0.55)";

      context.beginPath();
      context.moveTo(x, stringTop);
      context.lineTo(x, stringBottom);
      context.stroke();
      context.restore();

      // Calm past-session completion marker on each vertical rail (clearly separate from live meter)
      if (sessionLocked) {
        context.save();
        context.fillStyle = liveLocked
          ? "rgba(88, 226, 122, 0.98)"
          : "rgba(88, 226, 122, 0.78)";
        context.beginPath();
        context.arc(x, settledBadgeY, 5.5, 0, Math.PI * 2);
        context.fill();
        if (stringState.donePulse > 0) {
          context.strokeStyle = `rgba(187, 247, 208, ${0.72 * stringState.donePulse})`;
          context.lineWidth = 2.5;
          context.beginPath();
          context.arc(x, settledBadgeY, 10 + (1 - stringState.donePulse) * 24, 0, Math.PI * 2);
          context.stroke();
        }
        context.restore();
      }
    });

    // 3. Dedicated stationary centered horizontal precision tuning meter
    const { meter } = this.state;
    const centerX = width / 2;
    const meterY = height * 0.5;
    const cardWidth = Math.min(368, Math.max(276, width - 28));
    const cardHeight = 152;
    const cardX = centerX - cardWidth / 2;
    const cardY = meterY - cardHeight / 2;
    const trackWidth = Math.min(320, Math.max(224, Math.min(width * 0.78, cardWidth - 36)));
    const dotRadius = meter.liveLocked ? 9.5 : 8;
    const radiusPx = Math.max(60, trackWidth / 2 - dotRadius - 4);
    const trackY = cardY + 98;

    // Floating dark-wood glass surface behind precision meter
    context.save();
    drawRoundedRect(context, cardX, cardY, cardWidth, cardHeight, 22);
    context.fillStyle = "rgba(15, 10, 8, 0.86)";
    context.fill();
    context.lineWidth = 1;
    context.strokeStyle = meter.liveLocked
      ? "rgba(88, 226, 122, 0.42)"
      : "rgba(238, 217, 170, 0.18)";
    context.stroke();
    context.restore();

    // Header inside meter card: Note name + signed cents readout
    context.save();
    context.textBaseline = "middle";
    const noteText = meter.activeLabel ?? (meter.isChromatic ? "CHROMATIC" : "PLAY A STRING");
    const hasActiveNote = meter.activeLabel !== null;

    context.font = hasActiveNote
      ? '400 30px ui-serif, Georgia, "Times New Roman", serif'
      : '500 13px "Avenir Next", "Helvetica Neue", system-ui, sans-serif';
    context.textAlign = "center";
    context.fillStyle = meter.liveLocked
      ? "rgba(187, 247, 208, 0.98)"
      : hasActiveNote
        ? "rgba(252, 240, 209, 0.96)"
        : "rgba(245, 229, 191, 0.52)";
    context.fillText(noteText, centerX, cardY + 36);

    const readoutText =
      meter.liveLocked
        ? "IN TUNE"
        : meter.cents !== null
          ? formatSignedCents(meter.cents)
          : meter.statusHint ?? "";

    if (readoutText) {
      context.font = '600 13px ui-monospace, "SF Mono", Menlo, monospace';
      context.fillStyle = meter.liveLocked
        ? "rgba(88, 226, 122, 0.98)"
        : meter.lockProgress > 0
          ? "rgba(187, 247, 208, 0.9)"
          : meter.cents === null
            ? "rgba(245, 229, 191, 0.58)"
            : "rgba(245, 229, 191, 0.82)";
      context.fillText(readoutText, centerX, cardY + 66);
    }
    context.restore();

    // Horizontal meter rail
    context.save();
    context.strokeStyle = "rgba(245, 229, 191, 0.22)";
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(centerX - radiusPx, trackY);
    context.lineTo(centerX + radiusPx, trackY);
    context.stroke();

    // Ticks at +/-10, +/-25, +/-50 and stationary center zero-tick
    for (const tickCents of METER_TICKS_CENTS) {
      const tx = centerX + centsToMeterOffsetPx(tickCents, radiusPx);
      const isCenter = tickCents === 0;
      const isMajor = Math.abs(tickCents) === 50;
      const halfTick = isCenter ? 14 : isMajor ? 8 : 5;
      context.strokeStyle = isCenter
        ? meter.liveLocked
          ? "rgba(88, 226, 122, 0.98)"
          : "rgba(249, 233, 179, 0.78)"
        : isMajor
          ? "rgba(245, 229, 191, 0.36)"
          : "rgba(245, 229, 191, 0.2)";
      context.lineWidth = isCenter ? 2.2 : 1.2;
      context.beginPath();
      context.moveTo(tx, trackY - halfTick);
      context.lineTo(tx, trackY + halfTick);
      context.stroke();
    }

    // Subtle scale labels (-50, 0, +50)
    context.font = '500 10px ui-monospace, "SF Mono", Menlo, monospace';
    context.textAlign = "center";
    context.textBaseline = "top";
    context.fillStyle = "rgba(245, 229, 191, 0.42)";
    context.fillText("-50", centerX - centsToMeterOffsetPx(50, radiusPx), trackY + 14);
    context.fillText("0", centerX, trackY + 16);
    context.fillText("+50", centerX + centsToMeterOffsetPx(50, radiusPx), trackY + 14);
    context.restore();

    // Distinct locking progress ring around center zero-tick (before full live lock)
    if (meter.cents !== null && meter.lockProgress > 0 && !meter.liveLocked) {
      context.save();
      context.strokeStyle = "rgba(167, 243, 208, 0.82)";
      context.lineWidth = 2.5;
      context.beginPath();
      context.arc(
        centerX,
        trackY,
        17,
        -Math.PI / 2,
        -Math.PI / 2 + Math.PI * 2 * meter.lockProgress,
      );
      context.stroke();
      context.restore();
    }

    // Critically damped 100 ms spring dot (hidden immediately on invalid/stale/pending-switch,
    // reset immediately on target switch so it NEVER animates across strings)
    const targetKey = meter.activeLabel;
    if (targetKey !== this.lastTargetKey) {
      this.dotInitialized = false;
      this.dotVelocity = 0;
      this.lastTargetKey = targetKey;
    }

    let drawnDotX: number | null = null;
    if (meter.cents !== null) {
      const goalOffset = centsToMeterOffsetPx(meter.cents, radiusPx);
      if (!this.dotInitialized) {
        this.dotOffsetPx = goalOffset;
        this.dotVelocity = 0;
        this.dotInitialized = true;
      } else {
        const next = stepCriticallyDampedSpring(
          this.dotOffsetPx,
          this.dotVelocity,
          goalOffset,
          dtSec,
        );
        this.dotOffsetPx = next.x;
        this.dotVelocity = next.v;
      }

      drawnDotX = centerX + this.dotOffsetPx;
      context.save();
      context.fillStyle = meter.liveLocked
        ? "rgba(88, 226, 122, 0.98)"
        : "rgba(255, 228, 171, 0.95)";
      context.shadowBlur = meter.liveLocked ? 18 : 12;
      context.shadowColor = meter.liveLocked
        ? "rgba(34, 197, 94, 0.72)"
        : "rgba(255, 228, 171, 0.55)";
      context.beginPath();
      context.arc(drawnDotX, trackY, dotRadius, 0, Math.PI * 2);
      context.fill();

      if (meter.liveLocked) {
        context.strokeStyle = "rgba(187, 247, 208, 0.75)";
        context.lineWidth = 2;
        context.beginPath();
        context.arc(centerX, trackY, 17, 0, Math.PI * 2);
        context.stroke();
      }
      context.restore();
    } else {
      this.dotInitialized = false;
      this.dotVelocity = 0;
    }

    // 4. Completion status outside live meter
    if (this.state.mode === "completed") {
      context.save();
      context.font = '600 13px "Avenir Next", "Helvetica Neue", sans-serif';
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "rgba(187, 247, 208, 0.96)";
      context.shadowBlur = 16;
      context.shadowColor = "rgba(34, 197, 94, 0.56)";
      context.fillText("ALL STRINGS TUNED", centerX, height - 34);
      context.restore();
    }

    if (this.state.celebrationProgress > 0) {
      const shimmerY = (1 - this.state.celebrationProgress) * height;
      context.save();
      context.strokeStyle = `rgba(88, 226, 122, ${this.state.celebrationProgress * 0.75})`;
      context.lineWidth = 2.5;
      context.beginPath();
      context.moveTo(24, shimmerY);
      context.lineTo(width - 24, shimmerY);
      context.stroke();
      context.restore();
    }

    this.lastTelemetry = {
      dotX: drawnDotX,
      meterCenterX: centerX,
      meterRadiusPx: radiusPx,
      activeLabel: meter.activeLabel,
      cents: meter.cents,
      liveLocked: meter.liveLocked,
    };

    return this.lastTelemetry;
  }
}
