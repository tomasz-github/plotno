import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildNormalizedSvgPath,
  fitAspectBox,
  formatPeopleCount,
  formatStrokeCount,
  isLocalhostOrigin,
} from '../src/lib/formatters.ts';

describe('formatters', () => {
  it('formats Polish people counts grammatically', () => {
    assert.equal(formatPeopleCount(0), '0 osób');
    assert.equal(formatPeopleCount(1), '1 osoba');
    assert.equal(formatPeopleCount(2), '2 osoby');
    assert.equal(formatPeopleCount(4), '4 osoby');
    assert.equal(formatPeopleCount(5), '5 osób');
    assert.equal(formatPeopleCount(12), '12 osób');
    assert.equal(formatPeopleCount(22), '22 osoby');
    assert.equal(formatPeopleCount(25), '25 osób');
  });

  it('formats Polish stroke counts grammatically', () => {
    assert.equal(formatStrokeCount(0), '0 kresek');
    assert.equal(formatStrokeCount(1), '1 kreska');
    assert.equal(formatStrokeCount(3), '3 kreski');
    assert.equal(formatStrokeCount(5), '5 kresek');
    assert.equal(formatStrokeCount(14), '14 kresek');
    assert.equal(formatStrokeCount(23), '23 kreski');
  });

  it('detects localhost origins including IPv4 and IPv6 loopback', () => {
    assert.equal(isLocalhostOrigin('http://localhost:3000'), true);
    assert.equal(isLocalhostOrigin('http://127.0.0.1:3000'), true);
    assert.equal(isLocalhostOrigin('http://[::1]:3000'), true);
    assert.equal(isLocalhostOrigin('http://192.168.1.42:3000'), false);
    assert.equal(isLocalhostOrigin('https://example.run.app'), false);
  });

  it('builds normalized SVG paths safely', () => {
    assert.equal(buildNormalizedSvgPath([]), '');
    assert.equal(buildNormalizedSvgPath([{ x: 0.5, y: 0.5 }]), '');
    assert.equal(
      buildNormalizedSvgPath([
        { x: 0.1, y: 0.2 },
        { x: 0.5, y: 0.75 },
      ]),
      'M 10.00 20.00 L 50.00 75.00',
    );
  });

  it('fitAspectBox preserves exact desktop aspect ratio inside mobile wrapper', () => {
    const desktopRatio = 1050 / 680; // ~1.544 landscape
    const pad = fitAspectBox(358, 340, desktopRatio);
    assert.equal(pad.width, 358);
    assert.ok(Math.abs(pad.width / pad.height - desktopRatio) < 0.02);

    // Wide short wrapper is height-constrained
    const wide = fitAspectBox(600, 200, desktopRatio);
    assert.equal(wide.height, 200);
    assert.ok(Math.abs(wide.width / wide.height - desktopRatio) < 0.02);
  });
});
