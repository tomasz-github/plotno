import type { NormalizedPoint } from '../../shared/types.ts';
import { clamp01 } from '../../shared/types.ts';

export interface TiltReading {
  beta: number;
  gamma: number;
}

export interface MotionState {
  vx: number;
  vy: number;
  gravitySeeded: boolean;
  gx: number;
  gy: number;
}

export function createMotionState(): MotionState {
  return {
    vx: 0,
    vy: 0,
    gravitySeeded: false,
    gx: 0,
    gy: 0,
  };
}

/**
 * Shortest signed angular difference in degrees within [-180, 180],
 * preventing cursor jumps when orientation angles wrap around ±180°.
 */
export function shortestAngleDelta(current: number, neutral: number): number {
  let delta = current - neutral;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  return delta;
}

/**
 * Maps a comfortable wrist tilt relative to calibrated neutral angles
 * onto normalized [0..1, 0..1] canvas coordinates.
 */
export function computeTiltTarget(
  current: TiltReading,
  neutral: TiltReading,
  sensitivity: number,
): NormalizedPoint {
  const safeSens = Number.isFinite(sensitivity) ? Math.max(0.2, Math.min(4, sensitivity)) : 1;
  const dGamma = shortestAngleDelta(current.gamma, neutral.gamma);
  const dBeta = shortestAngleDelta(current.beta, neutral.beta);
  return {
    x: clamp01(0.5 + (dGamma / 28) * safeSens),
    y: clamp01(0.5 + (dBeta / 22) * safeSens),
  };
}

/**
 * Frame-rate-independent exponential smoothing factor.
 * At 60Hz (dt ≈ 0.01667s) returns baseAlpha; adapts smoothly on 90Hz/120Hz/30Hz displays.
 */
export function smoothAlpha(baseAlpha: number, dtSeconds: number): number {
  const safeDt = Math.max(0.001, Math.min(0.1, dtSeconds));
  return 1 - Math.pow(1 - baseAlpha, safeDt / (1 / 60));
}

export function smoothStepCursor(
  prev: NormalizedPoint,
  target: NormalizedPoint,
  baseAlpha: number,
  dtSeconds = 1 / 60,
): NormalizedPoint {
  const alpha = smoothAlpha(baseAlpha, dtSeconds);
  return {
    x: clamp01(prev.x + (target.x - prev.x) * alpha),
    y: clamp01(prev.y + (target.y - prev.y) * alpha),
  };
}

/**
 * Integrates accelerometer motion with gravity seeding (prevents frame-1 spike),
 * dead-zone noise suppression, and frame-rate-independent velocity damping.
 */
export function stepAccelerometerMotion(
  prevCursor: NormalizedPoint,
  state: MotionState,
  rawAx: number,
  rawAy: number,
  includesGravity: boolean,
  sensitivity: number,
  dtSeconds: number,
): NormalizedPoint {
  const dt = Math.max(0.004, Math.min(0.06, dtSeconds));
  const safeSens = Number.isFinite(sensitivity) ? Math.max(0.2, Math.min(4, sensitivity)) : 1;

  let ax = Number.isFinite(rawAx) ? rawAx : 0;
  let ay = Number.isFinite(rawAy) ? rawAy : 0;

  if (includesGravity) {
    if (!state.gravitySeeded) {
      // Seed gravity estimate with first sample so initial orientation does not cause a spike
      state.gx = ax;
      state.gy = ay;
      state.gravitySeeded = true;
      return { ...prevCursor };
    }
    const k = Math.pow(0.85, dt / (1 / 60));
    state.gx = k * state.gx + (1 - k) * ax;
    state.gy = k * state.gy + (1 - k) * ay;
    ax -= state.gx;
    ay -= state.gy;
  }

  const deadZone = 0.35;
  if (Math.abs(ax) < deadZone) ax = 0;
  if (Math.abs(ay) < deadZone) ay = 0;

  const damping = Math.pow(0.86, dt / (1 / 60));
  state.vx = state.vx * damping + -ax * 0.16 * safeSens * dt;
  state.vy = state.vy * damping + ay * 0.16 * safeSens * dt;

  // Clamp peak velocity to keep strokes controllable during vigorous shakes
  const maxSpeed = 0.06;
  state.vx = Math.max(-maxSpeed, Math.min(maxSpeed, state.vx));
  state.vy = Math.max(-maxSpeed, Math.min(maxSpeed, state.vy));

  const next: NormalizedPoint = {
    x: clamp01(prevCursor.x + state.vx),
    y: clamp01(prevCursor.y + state.vy),
  };

  if (next.x === 0 || next.x === 1) state.vx *= 0.2;
  if (next.y === 0 || next.y === 1) state.vy *= 0.2;

  return next;
}
