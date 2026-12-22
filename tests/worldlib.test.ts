import { describe, expect, it } from 'vitest';
import { compandMeters, decodeResiduals, encodeResiduals, expandMeters } from '../src/lib/heightCodec';
import { distanceTransform, signedDistanceField } from '../src/lib/distanceField';
import { hashStringSeed, mulberry32 } from '../src/lib/prng';

describe('height codec', () => {
  it('keeps sea level exact and the sign of every height (straits stay under water)', () => {
    expect(compandMeters(0)).toBe(0);
    for (const m of [1, 4, 30, 900]) {
      expect(expandMeters(compandMeters(m))).toBeGreaterThan(0);
      expect(expandMeters(compandMeters(-m))).toBeLessThan(0);
    }
  });

  it('is within a metre in the lowlands and within 0.2% on the peaks', () => {
    for (const m of [2, 17, 117.3, 480]) expect(Math.abs(expandMeters(compandMeters(m)) - m)).toBeLessThan(1);
    for (const m of [1998.75, 3400, 5642]) expect(Math.abs(expandMeters(compandMeters(m)) / m - 1)).toBeLessThan(0.002);
  });

  it('round-trips rolling ground exactly through one byte per pixel', () => {
    const w = 64;
    const h = 40;
    const q = Int16Array.from({ length: w * h }, (_, i) => Math.round(220 * Math.sin((i % w) / 9) * Math.cos(Math.floor(i / w) / 7)));
    expect(Array.from(decodeResiduals(encodeResiduals(q, w, h), w, h))).toEqual(Array.from(q));
  });

  it('is exact from the first pixel when told where to start', () => {
    const q = new Int16Array(24).fill(740);
    expect(Array.from(decodeResiduals(encodeResiduals(q, 6, 4, 740), 6, 4, 740))).toEqual(Array.from(q));
  });

  it('recovers within a few pixels of a cliff too steep for a byte', () => {
    const w = 32;
    const h = 8;
    const q = Int16Array.from({ length: w * h }, (_, i) => (i % w < 16 ? 0 : 900));
    const back = decodeResiduals(encodeResiduals(q, w, h), w, h);
    expect(back[(h - 1) * w + 8]).toBe(0);
    expect(back[(h - 1) * w + w - 1]).toBe(900);
  });
});

describe('distanceField', () => {
  it('computes exact distances on a single seed point', () => {
    // 5x5 grid, seed at center (2,2).
    const d = distanceTransform(5, 5, (i) => i === 2 + 2 * 5);
    expect(d[2 + 2 * 5]).toBe(0);
    expect(d[3 + 2 * 5]).toBe(1);
    expect(d[4 + 4 * 5]).toBeCloseTo(Math.hypot(2, 2), 6);
    expect(d[0]).toBeCloseTo(Math.hypot(2, 2), 6);
  });

  it('is exact (not chamfer-approximate) for knight moves', () => {
    const d = distanceTransform(8, 8, (i) => i === 0);
    expect(d[2 + 1 * 8]).toBeCloseTo(Math.hypot(2, 1), 6);
    expect(d[7 + 3 * 8]).toBeCloseTo(Math.hypot(7, 3), 6);
  });

  it('signedDistanceField is positive inside, negative outside, ~0 at the boundary', () => {
    // 9-wide strip: mask on for x in [3, 5].
    const w = 9;
    const mask = new Uint8Array(w);
    for (let x = 3; x <= 5; x++) mask[x] = 1;
    const sdf = signedDistanceField(w, 1, mask);
    expect(sdf[4]).toBeGreaterThan(0.9); // center of the strip
    expect(sdf[0]).toBeLessThan(-2); // far outside
    // Boundary straddles cells 2|3: both should be within half a pixel of zero.
    expect(Math.abs(sdf[3])).toBeLessThanOrEqual(0.5);
    expect(Math.abs(sdf[2])).toBeLessThanOrEqual(0.5);
  });
});

describe('prng', () => {
  it('is deterministic for the same seed', () => {
    const a = mulberry32(hashStringSeed('east-roman'));
    const b = mulberry32(hashStringSeed('east-roman'));
    for (let i = 0; i < 100; i++) expect(a()).toBe(b());
  });

  it('stays in [0, 1)', () => {
    const r = mulberry32(12345);
    for (let i = 0; i < 1000; i++) {
      const x = r();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});
