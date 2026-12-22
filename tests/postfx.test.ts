import { describe, expect, it } from 'vitest';
import { QUALITY_PRESETS, createFrameProbe, isStrongGpu, nextLowerTier } from '../src/map/three/postfx/quality';

describe('quality tiers', () => {
  it('gives the top tier to desktop cards only', () => {
    expect(isStrongGpu('ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 Direct3D11)')).toBe(true);
    expect(isStrongGpu('ANGLE Metal Renderer: Apple M3 Max')).toBe(true);
    expect(isStrongGpu('ANGLE Metal Renderer: Apple M1')).toBe(false);
    expect(isStrongGpu('')).toBe(false);
  });

  it('steps down ultra → high → medium → low → stop', () => {
    expect(nextLowerTier('ultra')).toBe('high');
    expect(nextLowerTier('high')).toBe('medium');
    expect(nextLowerTier('medium')).toBe('low');
    expect(nextLowerTier('low')).toBeNull();
  });

  it('lower tiers never cost more than higher ones', () => {
    expect(QUALITY_PRESETS.low.maxPixelRatio).toBeLessThanOrEqual(QUALITY_PRESETS.medium.maxPixelRatio);
    expect(QUALITY_PRESETS.medium.maxPixelRatio).toBeLessThanOrEqual(QUALITY_PRESETS.high.maxPixelRatio);
    expect(QUALITY_PRESETS.low.bloomLevels).toBeLessThanOrEqual(QUALITY_PRESETS.high.bloomLevels);
    expect(QUALITY_PRESETS.low.dof).toBe(false);
    const order = [QUALITY_PRESETS.ultra, QUALITY_PRESETS.high, QUALITY_PRESETS.medium, QUALITY_PRESETS.low];
    for (let i = 1; i < order.length; i++) {
      for (const k of ['maxPixelRatio', 'msaa', 'shadowMapSize', 'macroScale', 'tileSize', 'life'] as const) {
        expect(order[i][k], `${order[i].tier} ${k}`).toBeLessThanOrEqual(order[i - 1][k]);
      }
    }
  });

  it('frame probe recommends a drop only for a slow median after warm-up', () => {
    const fast = createFrameProbe(30, 5, 10);
    const results = Array.from({ length: 40 }, () => fast.push(16));
    expect(results.some(Boolean)).toBe(false);
    const slow = createFrameProbe(30, 5, 10);
    const slowResults = Array.from({ length: 15 }, () => slow.push(50));
    expect(slowResults.slice(0, 5).some(Boolean)).toBe(false);
    expect(slowResults[14]).toBe(true);
  });
});
