import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clamp01,
  generateRoomCode,
  isValidHexColor,
  ROOM_CODE_ALPHABET,
  sanitizeRoomCode,
} from '../shared/types.ts';

describe('shared/types helpers', () => {
  it('generateRoomCode uses unambiguous alphabet and requested length', () => {
    const code4 = generateRoomCode(4);
    assert.equal(code4.length, 4);
    for (const ch of code4) {
      assert.ok(ROOM_CODE_ALPHABET.includes(ch), `Unexpected char: ${ch}`);
    }

    const code6 = generateRoomCode(6);
    assert.equal(code6.length, 6);
  });

  it('sanitizeRoomCode uppercases, strips unsafe chars, truncates to 8, and falls back', () => {
    assert.equal(sanitizeRoomCode('ab12'), 'AB12');
    assert.equal(sanitizeRoomCode('a-b!@#c123456'), 'ABC12345');
    assert.equal(sanitizeRoomCode('x'), 'RYS1');
    assert.equal(sanitizeRoomCode(''), 'RYS1');
    assert.equal(sanitizeRoomCode(null), 'RYS1');
    assert.equal(sanitizeRoomCode(undefined), 'RYS1');
  });

  it('clamp01 handles bounds, NaN, and infinities safely', () => {
    assert.equal(clamp01(-0.5), 0);
    assert.equal(clamp01(0), 0);
    assert.equal(clamp01(0.42), 0.42);
    assert.equal(clamp01(1), 1);
    assert.equal(clamp01(9.9), 1);
    assert.equal(clamp01(Number.NaN), 0.5);
    assert.equal(clamp01(Number.POSITIVE_INFINITY), 0.5);
    assert.equal(clamp01(Number.NEGATIVE_INFINITY), 0.5);
  });

  it('isValidHexColor strictly validates 6-digit hex colors', () => {
    assert.equal(isValidHexColor('#1D4ED8'), true);
    assert.equal(isValidHexColor('#ffffff'), true);
    assert.equal(isValidHexColor('#000000'), true);
    assert.equal(isValidHexColor('#fff'), false);
    assert.equal(isValidHexColor('1D4ED8'), false);
    assert.equal(isValidHexColor('red'), false);
    assert.equal(isValidHexColor('#GGGGGG'), false);
    assert.equal(isValidHexColor('#1234567'), false);
  });
});
