import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RoomStore, sanitizeColor, sanitizeId, sanitizeName, sanitizePoint, sanitizeSize } from '../server/roomStore.ts';

describe('server/roomStore sanitizers', () => {
  it('sanitizes names, colors, sizes, ids, and points', () => {
    assert.equal(sanitizeName('   Kasia   Nowak  '), 'Kasia Nowak');
    assert.equal(sanitizeName('   '), 'Gość');
    assert.equal(sanitizeName('A'.repeat(40)).length, 24);

    assert.equal(sanitizeColor('#DC2626'), '#DC2626');
    assert.equal(sanitizeColor('javascript:alert(1)'), '#1D4ED8');

    assert.equal(sanitizeSize(100), 32);
    assert.equal(sanitizeSize(0), 2);
    assert.equal(sanitizeSize(Number.NaN), 8);

    assert.equal(sanitizeId('s_123-abc!'), 's_123-abc');
    assert.equal(sanitizeId('***'), null);

    assert.deepEqual(sanitizePoint({ x: -2, y: 1.5 }), { x: 0, y: 1 });
    assert.equal(sanitizePoint({ x: Number.NaN, y: 0.5 }), null);
    assert.equal(sanitizePoint({ x: null, y: 0.5 }), null);
  });
});

describe('RoomStore authoritative state', () => {
  it('handles join, update, leave, and cursor clamping', () => {
    const store = new RoomStore();
    const p = store.joinParticipant('R1', 'm1', 'mobile', {
      name: 'Tomek',
      color: '#059669',
      size: 8,
      sensorMode: 'tilt',
    });
    assert.equal(p.name, 'Tomek');
    assert.equal(store.getParticipants('R1').length, 1);

    const updated = store.updateParticipant('R1', 'm1', { color: '#7C3AED', sensorMode: 'touch' });
    assert.equal(updated?.color, '#7C3AED');
    assert.equal(updated?.sensorMode, 'touch');

    const moved = store.moveCursor('R1', 'm1', 1.4, -0.3, true);
    assert.deepEqual(moved, { x: 1, y: 0, drawing: true });
    assert.equal(store.getParticipants('R1')[0].drawing, true);

    assert.equal(store.removeParticipant('R1', 'm1'), true);
    assert.equal(store.removeParticipant('R1', 'm1'), false);
    assert.equal(store.getParticipants('R1').length, 0);
  });

  it('enforces idempotency on stroke:start and ownership on stroke:point', () => {
    const store = new RoomStore();
    store.joinParticipant('R1', 'u1', 'mobile', {
      name: 'Ania',
      color: '#DC2626',
      size: 8,
      sensorMode: 'tilt',
    });
    store.joinParticipant('R1', 'u2', 'mobile', {
      name: 'Marek',
      color: '#1D4ED8',
      size: 8,
      sensorMode: 'tilt',
    });

    const first = store.startStroke('R1', 'u1', 'mobile', {
      strokeId: 'st1',
      x: 0.2,
      y: 0.3,
      color: '#DC2626',
      size: 8,
    });
    assert.ok(first);

    // Duplicate start must be ignored (idempotency)
    const duplicate = store.startStroke('R1', 'u1', 'mobile', {
      strokeId: 'st1',
      x: 0.9,
      y: 0.9,
      color: '#000000',
      size: 20,
    });
    assert.equal(duplicate, null);
    assert.equal(store.getStrokes('R1').length, 1);

    // Another user cannot append points to u1's stroke
    const hijacked = store.appendStrokePoints('R1', 'u2', 'st1', [{ x: 0.5, y: 0.5 }]);
    assert.equal(hijacked, null);

    // Owner can append valid points while malformed points are skipped
    const appended = store.appendStrokePoints('R1', 'u1', 'st1', [
      { x: 0.4, y: 0.5 },
      { x: Number.NaN, y: 0.5 },
      { x: 0.6, y: 0.7 },
    ]);
    assert.ok(appended);
    assert.equal(appended.points.length, 2);
    assert.equal(store.getStrokes('R1')[0].points.length, 3);
  });

  it('enforces undo permissions: mobile undoes only own strokes, host undoes any', () => {
    const store = new RoomStore();
    store.joinParticipant('R1', 'u1', 'mobile', { name: 'A', color: '#DC2626', size: 8, sensorMode: 'tilt' });
    store.joinParticipant('R1', 'u2', 'mobile', { name: 'B', color: '#1D4ED8', size: 8, sensorMode: 'tilt' });

    store.startStroke('R1', 'u1', 'mobile', { strokeId: 's1', x: 0.1, y: 0.1, color: '#DC2626', size: 8 });
    store.startStroke('R1', 'u2', 'mobile', { strokeId: 's2', x: 0.2, y: 0.2, color: '#1D4ED8', size: 8 });

    // Mobile u1 trying to undo u2's stroke by ID fails
    assert.equal(store.undoStroke('R1', 'u1', 'mobile', 's2'), null);

    // Mobile u1 generic undo removes u1's own stroke s1
    const u1Removed = store.undoStroke('R1', 'u1', 'mobile');
    assert.equal(u1Removed?.id, 's1');
    assert.equal(store.getStrokes('R1').length, 1);

    // Host generic undo removes u2's stroke s2
    const hostRemoved = store.undoStroke('R1', 'host1', 'host');
    assert.equal(hostRemoved?.id, 's2');
    assert.equal(store.getStrokes('R1').length, 0);
  });

  it('caps max strokes, max points per stroke/batch, clears, and prunes stale empty rooms', () => {
    const store = new RoomStore({
      maxStrokesPerRoom: 3,
      maxPointsPerStroke: 5,
      maxPointsPerBatch: 3,
    });

    for (let i = 1; i <= 5; i++) {
      store.startStroke('R1', 'u1', 'mobile', {
        strokeId: `s${i}`,
        x: 0.1,
        y: 0.1,
        color: '#18181B',
        size: 8,
      }, 1000);
    }
    assert.deepEqual(
      store.getStrokes('R1').map((s) => s.id),
      ['s3', 's4', 's5'],
    );

    const pts = Array.from({ length: 10 }, (_, idx) => ({ x: idx / 10, y: 0.5 }));
    const batch1 = store.appendStrokePoints('R1', 'u1', 's5', pts, 1000);
    assert.equal(batch1?.points.length, 3); // batch cap
    const batch2 = store.appendStrokePoints('R1', 'u1', 's5', pts, 1000);
    assert.equal(batch2?.points.length, 1); // 1 start + 3 + 1 = max 5 points per stroke
    assert.equal(store.appendStrokePoints('R1', 'u1', 's5', pts, 1000), null);

    assert.equal(store.clearRoom('R1', 1000), true);
    assert.equal(store.getStrokes('R1').length, 0);

    store.getOrCreateRoom('ACTIVE', 1000);
    const deleted = store.pruneEmptyRooms(500, new Set(['ACTIVE']), 2000);
    assert.equal(deleted, 1);
    assert.equal(store.getRoom('R1'), undefined);
    assert.ok(store.getRoom('ACTIVE'));
  });

  it('sanitizes and stores host canvas aspectRatio', () => {
    const store = new RoomStore();
    assert.equal(store.getAspectRatio('AR1'), 1.5);
    assert.equal(store.setAspectRatio('AR1', 16 / 9), 1.778);
    assert.equal(store.getAspectRatio('AR1'), 1.778);
    assert.equal(store.setAspectRatio('AR1', 99), 3.5);
    assert.equal(store.setAspectRatio('AR1', 0.05), 0.4);
    assert.equal(store.setAspectRatio('AR1', Number.NaN), 1.5);
  });
});
