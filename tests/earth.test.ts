import { describe, expect, it } from 'vitest';
import { cities } from '../src/data';
import { LOD_MIN_SIZE, selectPatches } from '../src/map/three/earth/quadtree';
import { GROUND_H, GROUND_W } from '../src/map/three/geo';
import { layoutTown, townSites } from '../src/map/three/life/towns';

describe('terrain patches', () => {
  type Patch = { x: number; z: number; size: number };
  const select = (x: number, y: number, z: number): Patch[] => {
    const out: Patch[] = [];
    selectPatches({ x, y, z }, 1000, () => true, (px, pz, size) => out.push({ x: px, z: pz, size }));
    return out;
  };

  it('cover the whole map exactly once', () => {
    for (const [x, y, z] of [[160, 1, 80], [10, 40, 120], [144, 0.3, 70]]) {
      const patches = select(x, y, z);
      for (let k = 0; k < 400; k++) {
        const px = ((k * 73.13) % GROUND_W) + 0.0137;
        const pz = ((k * 31.77) % GROUND_H) + 0.0093;
        const hits = patches.filter((p) => px >= p.x && px < p.x + p.size && pz >= p.z && pz < p.z + p.size);
        expect(hits.length, `${px}, ${pz}`).toBe(1);
      }
    }
  });

  it('are smallest under a low camera and few from high up', () => {
    const low = select(160, 0.3, 80);
    const under = low.find((p) => 160 >= p.x && 160 < p.x + p.size && 80 >= p.z && 80 < p.z + p.size)!;
    expect(under.size).toBeLessThanOrEqual(LOD_MIN_SIZE * 2);
    expect(select(144, 60, 70).length).toBeLessThan(low.length);
  });
});

describe('town layouts', () => {
  const sites = townSites(cities);
  // Everything west of the town's middle is sea.
  const layout = (id: string) => {
    const i = cities.findIndex((c) => c.id === id);
    const site = sites[i];
    const dry = (x: number) => x > site.x - 0.02;
    return { site, dry, items: layoutTown(cities[i], site, dry, () => 0.05) };
  };

  it('gives every city a site inside the map', () => {
    expect(sites).toHaveLength(cities.length);
    for (const s of sites) {
      expect(s.x > 0 && s.x < GROUND_W && s.z > 0 && s.z < GROUND_H, s.id).toBe(true);
    }
  });

  it('builds houses, walls and a church on dry land only', () => {
    const { site, dry, items } = layout('thessalonica');
    expect(items.get('house')!.length).toBeGreaterThan(60);
    expect(items.get('church')!.length).toBeGreaterThan(0);
    expect(items.get('curtain')!.length).toBeGreaterThan(8);
    for (const [kind, list] of items) {
      for (const it of list) {
        expect(dry(it.x), kind).toBe(true);
        expect(Math.hypot(it.x - site.x, it.z - site.z), kind).toBeLessThan(site.radius * 1.4);
      }
    }
  });

  it('raises the monument named in the data, once', () => {
    expect(layout('alexandria').items.get('pharos')).toHaveLength(1);
    expect(layout('rome').items.get('colosseum')).toHaveLength(1);
    expect(layout('thessalonica').items.has('pharos')).toBe(false);
  });

  it('is the same every time', () => {
    expect([...layout('antioch').items]).toEqual([...layout('antioch').items]);
  });
});
