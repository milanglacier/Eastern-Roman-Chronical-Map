/**
 * Regression tests for the baked world assets in public/terrain/. Runs in
 * Node (sharp devDep) against the committed files — successor to the old
 * tile-grid strait tests: the six straits must stay open water and known
 * inland anchors must stay land, at heightmap resolution.
 */
import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import sharp from 'sharp';
import { decodeResiduals, expandMeters } from '../src/lib/heightCodec';
import { WorldMetaSchema } from '../src/map/three/earth/fields';
import { LON_MIN, LON_MAX, LAT_MIN, LAT_MAX } from '../src/lib/hex';
import { seaLanes } from '../src/data';

const terrainDir = join(__dirname, '..', 'public', 'terrain');

interface Heightmap {
  width: number;
  height: number;
  /** Companded heights. */
  q: Int16Array;
  meta: ReturnType<typeof WorldMetaSchema.parse>;
}

let cached: Promise<Heightmap> | null = null;
function loadHeightmap(): Promise<Heightmap> {
  cached ??= (async () => {
    const meta = WorldMetaSchema.parse(JSON.parse(await readFile(join(terrainDir, 'world.json'), 'utf8')));
    const residuals = inflateSync(await readFile(join(terrainDir, 'height.bin')));
    expect(residuals.length).toBe(meta.width * meta.height);
    return { width: meta.width, height: meta.height, q: decodeResiduals(residuals, meta.width, meta.height), meta };
  })();
  return cached;
}

function metersAtLonLat(hm: Heightmap, lon: number, lat: number): number {
  const x = Math.round(((lon - LON_MIN) / (LON_MAX - LON_MIN)) * hm.width - 0.5);
  const y = Math.round(((LAT_MAX - lat) / (LAT_MAX - LAT_MIN)) * hm.height - 0.5);
  return expandMeters(hm.q[y * hm.width + x]);
}

describe('world.json', () => {
  it('covers the map\'s own extent', async () => {
    const hm = await loadHeightmap();
    // Square pixels over the whole bbox.
    expect(hm.width / hm.height).toBeCloseTo((LON_MAX - LON_MIN) / (LAT_MAX - LAT_MIN), 3);
  });
});

describe('straits stay open water', () => {
  // Same six channels the tile pipeline had to force open; sampled at their
  // configured coordinates (scripts/assets/terrain-config.json).
  const straitPoints: Array<[string, number, number]> = [
    ['Gibraltar', -5.91, 36.28],
    ['Gibraltar south', -5.59, 35.83],
    ['Bonifacio', 9.2, 41.33],
    ['Messina', 15.6, 38.12],
    ['Dardanelles (Kilitbahir narrows)', 26.4, 40.16],
    ['Dardanelles (Gelibolu)', 26.6, 40.34],
    ['Bosporus (Rumeli Hisari)', 29.056, 41.095],
    ['Bosporus (Black Sea mouth)', 29.1, 41.185],
    ['Kerch', 36.55, 45.2],
    ['Oresund', 12.68, 55.8],
    // Wide enough to survive DEM sampling without a config entry; pinned so
    // a future resolution change can't silently close them.
    ['Dover', 1.4, 51.0],
    ['Hormuz', 56.5, 26.6],
  ];

  it.each(straitPoints)('%s is below sea level', async (_name, lon, lat) => {
    const hm = await loadHeightmap();
    expect(metersAtLonLat(hm, lon, lat)).toBeLessThan(0);
  });

  it('one can sail from the Atlantic to the Sea of Azov and the Baltic', async () => {
    const hm = await loadHeightmap();
    const cell = (lon: number, lat: number) =>
      Math.floor(((LAT_MAX - lat) / (LAT_MAX - LAT_MIN)) * hm.height) * hm.width + Math.floor(((lon - LON_MIN) / (LON_MAX - LON_MIN)) * hm.width);
    const seen = new Uint8Array(hm.q.length);
    const queue = new Int32Array(hm.q.length);
    let end = 0;
    const visit = (i: number) => {
      if (seen[i] || hm.q[i] >= 0) return;
      seen[i] = 1;
      queue[end++] = i;
    };
    visit(cell(-11, 40));
    for (let k = 0; k < end; k++) {
      const i = queue[k];
      const x = i % hm.width;
      if (x > 0) visit(i - 1);
      if (x < hm.width - 1) visit(i + 1);
      if (i >= hm.width) visit(i - hm.width);
      if (i + hm.width < hm.q.length) visit(i + hm.width);
    }
    const seas: Array<[string, number, number]> = [
      ['Mediterranean', 18, 35],
      ['Aegean', 25, 38.7],
      ['Marmara', 28.2, 40.75],
      ['Black Sea', 34, 43],
      ['Azov', 36.8, 46],
      ['Baltic', 18, 56],
    ];
    for (const [name, lon, lat] of seas) expect(seen[cell(lon, lat)], name).toBe(1);
  });
});

describe('land anchors stay land', () => {
  const landPoints: Array<[string, number, number]> = [
    ['Rome', 12.5, 41.9],
    ['Ankara', 32.85, 39.93],
    ['Antioch', 36.16, 36.2],
    ['Alexandria hinterland', 30.0, 30.8],
    ['Constantinople (European side)', 28.9, 41.1],
    ['Londinium', -0.1, 51.5],
    ['Lutetia', 2.35, 48.85],
    ['Persepolis', 52.9, 29.9],
  ];

  it.each(landPoints)('%s is above sea level', async (_name, lon, lat) => {
    const hm = await loadHeightmap();
    expect(metersAtLonLat(hm, lon, lat)).toBeGreaterThan(0);
  });

  it('open Mediterranean is deep', async () => {
    const hm = await loadHeightmap();
    expect(metersAtLonLat(hm, 18, 35)).toBeLessThan(-1000);
  });

  it('the Anatolian plateau reads as highland', async () => {
    const hm = await loadHeightmap();
    expect(metersAtLonLat(hm, 33, 38.8)).toBeGreaterThan(700);
  });
});

describe('companion maps', () => {
  it('surface shares the height map\'s grid; climate its aspect', async () => {
    const hm = await loadHeightmap();
    const surface = await sharp(join(terrainDir, 'surface.webp')).metadata();
    const climate = await sharp(join(terrainDir, 'climate.png')).metadata();
    expect([surface.width, surface.height]).toEqual([hm.width, hm.height]);
    expect((climate.width ?? 0) / (climate.height ?? 1)).toBeCloseTo(hm.width / hm.height, 2);
  });

  it('the shoreline field agrees with the heights: + on land, − at sea', async () => {
    const hm = await loadHeightmap();
    const { data, info } = await sharp(join(terrainDir, 'surface.webp')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let wrong = 0;
    let n = 0;
    for (let i = 0; i < hm.q.length; i += 997) {
      const shore = data[i * info.channels] - 128;
      if (Math.abs(shore) < 12) continue; // within a pixel and a half of the shore
      n++;
      if (shore > 0 !== hm.q[i] > 0) wrong++;
    }
    expect(n).toBeGreaterThan(5000);
    expect(wrong / n).toBeLessThan(0.002);
  });
});

describe('sea lanes', () => {
  it('stay on open water all the way', async () => {
    const hm = await loadHeightmap();
    for (const lane of seaLanes) {
      expect(lane.to, lane.id).toBeGreaterThan(lane.from);
      for (let i = 0; i + 1 < lane.path.length; i++) {
        const [a, b] = [lane.path[i], lane.path[i + 1]];
        for (let t = 0; t <= 1; t += 0.05) {
          const lon = a[0] + (b[0] - a[0]) * t;
          const lat = a[1] + (b[1] - a[1]) * t;
          expect(metersAtLonLat(hm, lon, lat), `${lane.id} at ${lon.toFixed(2)}, ${lat.toFixed(2)}`).toBeLessThan(0);
        }
      }
    }
  });
});
