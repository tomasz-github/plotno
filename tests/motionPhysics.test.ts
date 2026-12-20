import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeTiltTarget,
  createMotionState,
  shortestAngleDelta,
  smoothAlpha,
  smoothStepCursor,
  stepAccelerometerMotion,
} from '../src/lib/motionPhysics.ts';

describe('motionPhysics', () => {
  it('shortestAngleDelta avoids jumps across ±180° wrap-around', () => {
    assert.equal(shortestAngleDelta(10, 0), 10);
    assert.equal(shortestAngleDelta(-175, 175), 10);
    assert.equal(shortestAngleDelta(175, -175), -10);
    assert.equal(shortestAngleDelta(0, 0), 0);
  });

  it('computeTiltTarget centers on neutral angle and scales with sensitivity', () => {
    const neutral = { beta: 45, gamma: 0 };
    const atNeutral = computeTiltTarget({ beta: 45, gamma: 0 }, neutral, 1);
    assert.equal(atNeutral.x, 0.5);
    assert.equal(atNeutral.y, 0.5);

    const tiltedRight = computeTiltTarget({ beta: 45, gamma: 14 }, neutral, 1);
    assert.equal(tiltedRight.x, 1);
    assert.equal(tiltedRight.y, 0.5);

    const extreme = computeTiltTarget({ beta: 140, gamma: -80 }, neutral, 2);
    assert.equal(extreme.x, 0);
    assert.equal(extreme.y, 1);
  });

  it('smoothAlpha stays consistent across 60Hz and 120Hz frame rates', () => {
    const one60Hz = 1 - smoothAlpha(0.28, 1 / 60);
    const two120Hz = Math.pow(1 - smoothAlpha(0.28, 1 / 120), 2);
    assert.ok(
      Math.abs(one60Hz - two120Hz) < 1e-6,
      `Expected FPS-independent attenuation: ${one60Hz} vs ${two120Hz}`,
    );

    const moved = smoothStepCursor({ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, 0.5, 1 / 60);
    assert.ok(moved.x > 0.49 && moved.x < 0.51);
    assert.equal(moved.y, 0.2);
  });

  it('seeds gravity on first accelerometer sample without causing a spike', () => {
    const state = createMotionState();
    const afterFirst = stepAccelerometerMotion(
      { x: 0.5, y: 0.5 },
      state,
      0,
      9.81,
      true,
      1.3,
      1 / 60,
    );
    assert.equal(state.gravitySeeded, true);
    assert.deepEqual(afterFirst, { x: 0.5, y: 0.5 });
    assert.equal(state.vx, 0);
    assert.equal(state.vy, 0);
  });

  it('suppresses small accelerometer noise inside dead-zone', () => {
    const state = createMotionState();
    const next = stepAccelerometerMotion(
      { x: 0.5, y: 0.5 },
      state,
      0.2,
      -0.3,
      false,
      1.5,
      1 / 60,
    );
    assert.deepEqual(next, { x: 0.5, y: 0.5 });
  });

  it('moves smoothly on real wave acceleration and clamps inside [0, 1]', () => {
    const state = createMotionState();
    let cursor = { x: 0.5, y: 0.5 };
    for (let i = 0; i < 8; i++) {
      cursor = stepAccelerometerMotion(cursor, state, -6, 3, false, 1.35, 1 / 60);
    }
    assert.ok(cursor.x > 0.5, 'Negative X accel should glide cursor right');
    assert.ok(cursor.y > 0.5, 'Positive Y accel should glide cursor down');

    // Strong sustained flick must stay clamped cleanly within canvas bounds
    for (let i = 0; i < 100; i++) {
      cursor = stepAccelerometerMotion(cursor, state, -30, -30, false, 2.4, 1 / 60);
    }
    assert.equal(cursor.x, 1);
    assert.equal(cursor.y, 0);
  });

  it('keeps accelerometer damping equivalent between 60Hz and 120Hz', () => {
    const s60 = createMotionState();
    s60.vx = 0.04;
    stepAccelerometerMotion({ x: 0.5, y: 0.5 }, s60, 0, 0, false, 1, 1 / 60);

    const s120 = createMotionState();
    s120.vx = 0.04;
    stepAccelerometerMotion({ x: 0.5, y: 0.5 }, s120, 0, 0, false, 1, 1 / 120);
    stepAccelerometerMotion({ x: 0.5, y: 0.5 }, s120, 0, 0, false, 1, 1 / 120);

    assert.ok(Math.abs(s60.vx - s120.vx) < 1e-6);
  });

  it('freezes cursor in place when motion stops and resists braking rebound toward (0,0)', () => {
    const state = createMotionState();
    let cursor = { x: 0.5, y: 0.5 };

    // Wave right
    for (let i = 0; i < 8; i++) {
      cursor = stepAccelerometerMotion(cursor, state, -6, 0, false, 1.35, 1 / 60);
    }
    const rightX = cursor.x;
    assert.ok(rightX > 0.55);

    // Braking pulse (opposite acceleration as hand comes to rest) must NOT drag cursor back past start
    for (let i = 0; i < 6; i++) {
      cursor = stepAccelerometerMotion(cursor, state, 6, 0, false, 1.35, 1 / 60);
    }
    assert.ok(cursor.x >= rightX - 0.01, `Cursor should hold near ${rightX}, got ${cursor.x}`);

    // Idle samples: velocity snaps to 0 and cursor stays completely frozen
    for (let i = 0; i < 30; i++) {
      cursor = stepAccelerometerMotion(cursor, state, 0, 0, false, 1.35, 1 / 60);
    }
    const settled = { ...cursor };
    for (let i = 0; i < 30; i++) {
      cursor = stepAccelerometerMotion(cursor, state, 0, 0, false, 1.35, 1 / 60);
    }
    assert.deepEqual(cursor, settled);
    assert.equal(state.vx, 0);
    assert.equal(state.vy, 0);
  });

  it('cancels small constant resting DC bias so cursor never creeps to (0,0)', () => {
    const state = createMotionState();
    let cursor = { x: 0.65, y: 0.45 };
    for (let i = 0; i < 120; i++) {
      cursor = stepAccelerometerMotion(cursor, state, 0.55, -0.5, false, 1.5, 1 / 60);
    }
    assert.deepEqual(cursor, { x: 0.65, y: 0.45 });
  });
});
