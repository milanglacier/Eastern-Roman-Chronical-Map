import { describe, expect, it } from 'vitest';
import { reliefMeters, reliefY } from '../src/lib/relief';

describe('relief', () => {
  it('is flat at and below the sea, and rises from it without a step', () => {
    expect(reliefY(-2000)).toBe(0);
    expect(reliefY(0)).toBe(0);
    expect(reliefY(1)).toBeGreaterThan(0);
    expect(reliefY(1)).toBeLessThan(0.001);
  });

  it('is monotone on land, and exaggerates high ground more than plains', () => {
    let prev = 0;
    for (let m = 10; m <= 5600; m += 10) {
      const y = reliefY(m);
      expect(y).toBeGreaterThan(prev);
      prev = y;
    }
    expect(reliefY(4000) / 4000).toBeGreaterThan(reliefY(100) / 100);
  });

  it('inverts exactly', () => {
    for (const m of [1, 40, 350, 1200, 3000, 5600]) expect(reliefMeters(reliefY(m))).toBeCloseTo(m, 6);
  });
});
