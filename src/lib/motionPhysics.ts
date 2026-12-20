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
  biasSeeded: boolean;
  bx: number;
  by: number;
}

export function createMotionState(): MotionState {
  return {
    vx: 0,
    vy: 0,
    gravitySeeded: false,
    gx: 0,
    gy: 0,
    biasSeeded: false,
    bx: 0,
    by: 0,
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
 * Integrates accelerometer motion with:
 * - gravity/bias seeding (prevents initial jump & resting DC drift to corner 0,0)
 * - dead-zone noise suppression
 * - braking guard (stopping your hand does NOT pull the cursor back toward start/0,0)
 * - crisp stop-in-place damping with velocity snap-to-zero when idle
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
    const k = Math.pow(0.88, dt / (1 / 60));
    state.gx = k * state.gx + (1 - k) * ax;
    state.gy = k * state.gy + (1 - k) * ay;
    ax -= state.gx;
    ay -= state.gy;
  } else {
    // Slowly track tiny resting DC sensor bias (common on Android/Samsung accelerometers)
    if (!state.biasSeeded) {
      state.bx = Math.abs(ax) < 1.2 ? ax : 0;
      state.by = Math.abs(ay) < 1.2 ? ay : 0;
      state.biasSeeded = true;
    } else if (Math.abs(ax - state.bx) < 0.9 && Math.abs(ay - state.by) < 0.9) {
      const bRate = Math.pow(0.92, dt / (1 / 60));
      state.bx = bRate * state.bx + (1 - bRate) * ax;
      state.by = bRate * state.by + (1 - bRate) * ay;
    }
    ax -= state.bx;
    ay -= state.by;
  }

  // Higher dead-zone suppresses resting hand tremor so the cursor stays frozen where motion ended
  const deadZone = includesGravity ? 0.8 : 0.65;
  if (Math.abs(ax) < deadZone) ax = 0;
  if (Math.abs(ay) < deadZone) ay = 0;

  // Map right wave (-ax) -> +vx, upward wave (+ay) -> +vy (screen down inverted nicely for air gestures)
  const fx = -ax;
  const fy = ay;

  const frames = dt / (1 / 60);
  const idleDamping = Math.pow(0.55, frames);
  const moveDamping = Math.pow(0.82, frames);

  // Axis X update with braking guard so stopping a flick doesn't pull the cursor backward
  if (fx === 0) {
    state.vx *= idleDamping;
  } else if (state.vx !== 0 && Math.sign(fx) !== Math.sign(state.vx) && Math.abs(state.vx) > 0.002) {
    // Opposite acceleration while moving is natural hand braking: decay to zero instead of reversing
    state.vx *= Math.pow(0.5, frames);
  } else {
    state.vx = state.vx * moveDamping + fx * 0.16 * safeSens * dt;
  }

  // Axis Y update with braking guard
  if (fy === 0) {
    state.vy *= idleDamping;
  } else if (state.vy !== 0 && Math.sign(fy) !== Math.sign(state.vy) && Math.abs(state.vy) > 0.002) {
    state.vy *= Math.pow(0.5, frames);
  } else {
    state.vy = state.vy * moveDamping + fy * 0.16 * safeSens * dt;
  }

  // Clamp peak velocity to keep strokes smooth during vigorous shakes
  const maxSpeed = 0.055;
  state.vx = Math.max(-maxSpeed, Math.min(maxSpeed, state.vx));
  state.vy = Math.max(-maxSpeed, Math.min(maxSpeed, state.vy));

  // Snap tiny residual velocity to exact zero so the cursor never creeps when still
  const stopEpsilon = 0.0012;
  if (Math.abs(state.vx) < stopEpsilon && fx === 0) state.vx = 0;
  if (Math.abs(state.vy) < stopEpsilon && fy === 0) state.vy = 0;

  if (state.vx === 0 && state.vy === 0) {
    return { ...prevCursor };
  }

  const next: NormalizedPoint = {
    x: clamp01(prevCursor.x + state.vx),
    y: clamp01(prevCursor.y + state.vy),
  };

  // Stop cleanly on canvas border without bouncing backward
  if (next.x === 0 || next.x === 1) state.vx = 0;
  if (next.y === 0 || next.y === 1) state.vy = 0;

  return next;
}
