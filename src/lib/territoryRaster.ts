/**
 * Territory rasterization, free of three.js and the DOM so it runs on the
 * main thread and in the territory worker (map/three/territoryWorker.ts)
 * alike: a snapshot's MultiPolygon → a signed distance field to the frontier
 * in the shared world UV space. A distance field stays sharp at any zoom, so
 * the ground shader draws the frontier as a hairline from orbit and from the
 * air alike, and clips it to the land itself.
 */
import type { Territory as TerritoryGeometry } from '../data/schema';
import { distanceTransform } from './distanceField';
import { LON_MIN, LON_MAX, LAT_MIN, LAT_MAX } from './hex';

export const TERRITORY_TEX_W = 1440; // 5 px per world unit, 20 per degree
export const TERRITORY_TEX_H = 700;
/** Distance (world units) at which the field saturates: 128 ± 127. */
export const TERRITORY_REACH = 4;
const PX_PER_UNIT = TERRITORY_TEX_W / ((LON_MAX - LON_MIN) * 4);

/**
 * MultiPolygon (lon/lat) → pixel rings in territory-texture space (row 0 =
 * north, matching every world texture). Pure — unit-testable in jsdom.
 */
export function multiPolygonToPixelRings(
  geometry: TerritoryGeometry,
  width = TERRITORY_TEX_W,
  height = TERRITORY_TEX_H,
): number[][][] {
  const rings: number[][][] = [];
  for (const polygon of geometry.coordinates) {
    for (const ring of polygon) {
      rings.push(
        ring.map(([lon, lat]) => [
          ((lon - LON_MIN) / (LON_MAX - LON_MIN)) * width,
          ((LAT_MAX - lat) / (LAT_MAX - LAT_MIN)) * height,
        ]),
      );
    }
  }
  return rings;
}

/** Even-odd coverage of pixel centres, by scanline. */
export function fillRings(rings: number[][][], width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  const xs: number[] = [];
  for (let y = 0; y < height; y++) {
    const cy = y + 0.5;
    xs.length = 0;
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const [ax, ay] = ring[i];
        const [bx, by] = ring[(i + 1) % ring.length];
        if (cy < ay === cy < by) continue;
        xs.push(ax + ((cy - ay) / (by - ay)) * (bx - ax));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = x0; x <= x1; x++) mask[y * width + x] ^= 1;
    }
  }
  return mask;
}

/** Rasterize a snapshot into R8 signed distances (128 = frontier, + = inside). */
export function rasterizeTerritoryData(
  geometry: TerritoryGeometry,
  width = TERRITORY_TEX_W,
  height = TERRITORY_TEX_H,
): Uint8Array {
  // Polygons may overlap (Europe and Asia do, across the straits): the empire is
  // their union, and holes count within their own polygon only.
  const mask = new Uint8Array(width * height);
  for (const polygon of geometry.coordinates) {
    const part = fillRings(multiPolygonToPixelRings({ type: 'MultiPolygon', coordinates: [polygon] }, width, height), width, height);
    for (let i = 0; i < mask.length; i++) mask[i] |= part[i];
  }
  const inside = distanceTransform(width, height, (i) => mask[i] === 0);
  const outside = distanceTransform(width, height, (i) => mask[i] === 1);
  const data = new Uint8Array(width * height);
  const unitsPerPx = TERRITORY_TEX_W / width / PX_PER_UNIT;
  for (let i = 0; i < data.length; i++) {
    const px = mask[i] ? inside[i] - 0.5 : 0.5 - outside[i];
    data[i] = Math.max(0, Math.min(255, Math.round(128 + ((px * unitsPerPx) / TERRITORY_REACH) * 127)));
  }
  return data;
}
