/**
 * The empire's frontier through time: one signed-distance texture per
 * snapshot (lib/territoryRaster.ts), sampled by the ground shader. Snapshot
 * changes crossfade between the A and B slots.
 *
 * Every snapshot is rasterized ahead of time in a worker (territoryWorker.ts);
 * one asked for before its turn is rasterized on the spot.
 */
import { DataTexture, LinearFilter, RedFormat, UnsignedByteType } from 'three';
import { territories } from '../../data';
import { TERRITORY_TEX_H, TERRITORY_TEX_W, rasterizeTerritoryData } from '../../lib/territoryRaster';
import type { GroundUniforms } from './earth/ground';
import type { TerritoryWorkerRequest, TerritoryWorkerResult } from './territoryWorker';

export const CROSSFADE_MS = 900;

function redTexture(data: Uint8Array, w: number, h: number): DataTexture {
  const tex = new DataTexture(data as Uint8Array<ArrayBuffer>, w, h, RedFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.flipY = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

/** "No territory": everywhere far outside. */
export function blankTerritoryTexture(): DataTexture {
  return redTexture(new Uint8Array([0]), 1, 1);
}

export interface TerritoryController {
  /** Show a snapshot year; animate=false jumps without a crossfade. */
  setSnapshot(year: number, animate?: boolean): void;
  /** Advance the crossfade; call once per frame with seconds elapsed. */
  update(deltaSeconds: number): void;
  /** Rasterize every snapshot ahead of time, so playing the timeline never waits. */
  prewarm(): void;
  dispose(): void;
}

export function createTerritoryController(uniforms: GroundUniforms): TerritoryController {
  const cache = new Map<number, DataTexture>();
  let fading = false;
  let idleHandle: number | null = null;
  let worker: Worker | null = null;
  let disposed = false;

  const textureFor = (year: number): DataTexture => {
    let tex = cache.get(year);
    if (!tex) {
      const geometry = territories.get(year);
      tex = geometry ? redTexture(rasterizeTerritoryData(geometry), TERRITORY_TEX_W, TERRITORY_TEX_H) : blankTerritoryTexture();
      cache.set(year, tex);
    }
    return tex;
  };

  return {
    setSnapshot(year, animate = true) {
      const tex = textureFor(year);
      if (!animate) {
        uniforms.uTerritoryA.value = tex;
        uniforms.uTerritoryB.value = tex;
        uniforms.uTerritoryMix.value = 0;
        fading = false;
        return;
      }
      // If a fade is in flight, freeze its current blend into slot A first.
      if (fading && uniforms.uTerritoryMix.value > 0.5) uniforms.uTerritoryA.value = uniforms.uTerritoryB.value;
      uniforms.uTerritoryB.value = tex;
      uniforms.uTerritoryMix.value = 0;
      fading = true;
    },
    update(deltaSeconds) {
      if (!fading) return;
      const next = uniforms.uTerritoryMix.value + (deltaSeconds * 1000) / CROSSFADE_MS;
      if (next >= 1) {
        uniforms.uTerritoryA.value = uniforms.uTerritoryB.value;
        uniforms.uTerritoryMix.value = 0;
        fading = false;
      } else {
        uniforms.uTerritoryMix.value = next;
      }
    },
    prewarm() {
      if (worker || idleHandle !== null) return;
      const pending = [...territories.keys()].filter((y) => !cache.has(y)).sort((a, b) => a - b);
      if (!pending.length) return;
      if (typeof Worker !== 'undefined') {
        try {
          worker = new Worker(new URL('./territoryWorker.ts', import.meta.url), { type: 'module' });
        } catch {
          worker = null;
        }
      }
      if (worker) {
        worker.onmessage = (ev: MessageEvent<TerritoryWorkerResult>) => {
          const { year, data } = ev.data;
          // Already rasterized on the spot when it was asked for early.
          if (disposed || cache.has(year)) return;
          cache.set(year, redTexture(data, TERRITORY_TEX_W, TERRITORY_TEX_H));
        };
        worker.onerror = () => {
          worker?.terminate();
          worker = null;
        };
        for (const year of pending) {
          const msg: TerritoryWorkerRequest = { year, geometry: territories.get(year)! };
          worker.postMessage(msg);
        }
        return;
      }
      // No worker: one snapshot per idle slot, in timeline order.
      const idle = (cb: () => void): number =>
        typeof requestIdleCallback === 'function' ? requestIdleCallback(cb, { timeout: 2000 }) : window.setTimeout(cb, 50);
      const next = () => {
        idleHandle = null;
        if (disposed) return;
        const year = pending.find((y) => !cache.has(y));
        if (year === undefined) return;
        textureFor(year);
        idleHandle = idle(next);
      };
      idleHandle = idle(next);
    },
    dispose() {
      disposed = true;
      worker?.terminate();
      worker = null;
      if (idleHandle !== null) {
        if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle);
        else window.clearTimeout(idleHandle);
        idleHandle = null;
      }
      for (const tex of cache.values()) tex.dispose();
      cache.clear();
    },
  };
}
