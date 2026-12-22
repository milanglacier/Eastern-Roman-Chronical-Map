import { describe, expect, it } from 'vitest';
import { STALL_MS, createRollingWindow, isSoftwareRenderer, percentile, summarize } from '../src/lib/perfStats';

describe('frame statistics', () => {
  it('takes nearest-rank percentiles', () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 0.5)).toBe(5);
    expect(percentile(sorted, 0.95)).toBe(10);
    expect(percentile(sorted, 0)).toBe(1);
    expect(percentile([], 0.5)).toBeNaN();
  });

  it('summarizes frames and counts stalls', () => {
    const s = summarize([16, 17, 16, 400, 18, STALL_MS, STALL_MS + 1]);
    expect(s.count).toBe(7);
    expect(s.p50).toBe(18); // 16 16 17 [18] 50 51 400
    expect(s.max).toBe(400);
    expect(s.stalls).toBe(2);
  });

  it('keeps only the last N samples', () => {
    const w = createRollingWindow(3);
    for (const v of [1, 2, 3, 4, 5]) w.push(v);
    expect([...w.values()].sort()).toEqual([3, 4, 5]);
    w.clear();
    expect(w.values().length).toBe(0);
  });

  it('recognises software rasterizers', () => {
    expect(isSoftwareRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')).toBe(true);
    expect(isSoftwareRenderer('llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
    expect(isSoftwareRenderer('ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0)')).toBe(true);
    expect(isSoftwareRenderer('ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe(false);
    expect(isSoftwareRenderer('ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)')).toBe(false);
  });
});
