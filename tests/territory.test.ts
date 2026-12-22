import { describe, expect, it } from 'vitest';
import { TERRITORY_REACH, TERRITORY_TEX_H, TERRITORY_TEX_W, multiPolygonToPixelRings, rasterizeTerritoryData } from '../src/lib/territoryRaster';
import { territories } from '../src/data';
import { LON_MIN, LON_MAX, LAT_MIN, LAT_MAX } from '../src/lib/hex';

describe('territory rasterization (pure part)', () => {
  it('maps the bbox corners to texture corners', () => {
    const rings = multiPolygonToPixelRings({
      type: 'MultiPolygon',
      coordinates: [
        [
          [
            [LON_MIN, LAT_MAX],
            [LON_MAX, LAT_MAX],
            [LON_MAX, LAT_MIN],
            [LON_MIN, LAT_MIN],
          ],
        ],
      ],
    });
    expect(rings).toEqual([
      [
        [0, 0],
        [TERRITORY_TEX_W, 0],
        [TERRITORY_TEX_W, TERRITORY_TEX_H],
        [0, TERRITORY_TEX_H],
      ],
    ]);
  });

  it('keeps holes as separate rings (even-odd fill semantics)', () => {
    const rings = multiPolygonToPixelRings({
      type: 'MultiPolygon',
      coordinates: [
        [
          [
            [0, 40],
            [10, 40],
            [10, 30],
            [0, 30],
          ],
          [
            [2, 38],
            [8, 38],
            [8, 32],
            [2, 32],
          ],
        ],
      ],
    });
    expect(rings).toHaveLength(2);
  });

  it('every committed snapshot territory stays inside the texture rect', () => {
    expect(territories.size).toBeGreaterThan(0);
    for (const [year, geometry] of territories) {
      for (const ring of multiPolygonToPixelRings(geometry)) {
        for (const [x, y] of ring) {
          expect(x, `year ${year}`).toBeGreaterThanOrEqual(0);
          expect(x, `year ${year}`).toBeLessThanOrEqual(TERRITORY_TEX_W);
          expect(y, `year ${year}`).toBeGreaterThanOrEqual(0);
          expect(y, `year ${year}`).toBeLessThanOrEqual(TERRITORY_TEX_H);
        }
      }
    }
  });
});

describe('territory distance field', () => {
  // A square of 20° × 10° in the middle of the map.
  const square = (hole = false) => ({
    type: 'MultiPolygon' as const,
    coordinates: [
      [
        [[10, 45], [30, 45], [30, 35], [10, 35], [10, 45]],
        ...(hole ? [[[16, 42], [24, 42], [24, 38], [16, 38], [16, 42]]] : []),
      ],
    ] as Array<Array<Array<[number, number]>>>,
  });
  const at = (field: Uint8Array, lon: number, lat: number, w = TERRITORY_TEX_W, h = TERRITORY_TEX_H) => {
    const x = Math.floor(((lon - LON_MIN) / (LON_MAX - LON_MIN)) * w);
    const y = Math.floor(((LAT_MAX - lat) / (LAT_MAX - LAT_MIN)) * h);
    return ((field[y * w + x] - 128) / 127) * TERRITORY_REACH; // world units, 4 per degree
  };

  it('measures the distance to the frontier: + inside, − outside, 0 on it', () => {
    const f = rasterizeTerritoryData(square());
    expect(at(f, 20, 40)).toBeCloseTo(TERRITORY_REACH, 1);
    expect(at(f, 0, 40)).toBeLessThan(-TERRITORY_REACH + 0.1);
    expect(Math.abs(at(f, 10, 40))).toBeLessThan(0.2);
    expect(at(f, 10.5, 40)).toBeCloseTo(2, 0);
    expect(at(f, 9.5, 40)).toBeCloseTo(-2, 0);
  });

  it('joins overlapping polygons instead of cancelling them out', () => {
    const two = square();
    two.coordinates.push([[[25, 45], [40, 45], [40, 35], [25, 35], [25, 45]]]);
    const f = rasterizeTerritoryData(two);
    expect(at(f, 27.5, 40)).toBeGreaterThan(0);
    expect(at(f, 35, 40)).toBeGreaterThan(0);
  });

  it('keeps Constantinople inside the Empire in every age but the Latin one', () => {
    // A quarter of the size: 5 pixels a degree still tells the city's side of a frontier.
    const [w, h] = [TERRITORY_TEX_W / 4, TERRITORY_TEX_H / 4];
    for (const [year, geometry] of territories) {
      const d = at(rasterizeTerritoryData(geometry, w, h), 28.95, 41.02, w, h);
      if (year === 1204) expect(d, `year ${year}`).toBeLessThan(0);
      else expect(d, `year ${year}`).toBeGreaterThan(0);
    }
  });

  it('leaves holes outside', () => {
    const f = rasterizeTerritoryData(square(true));
    expect(at(f, 20, 40)).toBeLessThan(0);
    expect(at(f, 12, 40)).toBeGreaterThan(0);
  });
});
