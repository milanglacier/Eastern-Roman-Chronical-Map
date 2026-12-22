/**
 * Offline world bake for the cinematic 3D map: a pure, deterministic transform
 * of the committed map data (DEM mosaic, coastline, terrain-config.json) into
 * the few small rasters the GPU needs. Nothing here is a picture: colour,
 * light, sea and sky are all drawn by code at runtime from these fields.
 *
 * Writes (committed):
 *   public/terrain/height.bin     5760x2800 bytes, deflated: predictor residuals of the
 *                                 companded height (src/lib/heightCodec.ts)
 *   public/terrain/surface.webp   5760x2800 RGB: R coast distance, G river
 *                                 distance, B drainage (valleys, wadis)
 *   public/terrain/climate.png    1440x700 RGB: R aridity, G sand seas (>128)
 *                                 / lava fields (<128), B woodland
 *   public/terrain/world.json     sidecar: sizes, bbox, encodings
 *   scripts/assets/world-preview.png  hillshade + rivers, for eyeballing
 *
 * `--draft` packs the images quickly (larger files) while tuning; run without
 * it before committing.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { LON_MIN, LON_MAX, LAT_MIN, LAT_MAX } from '../src/lib/hex.ts';
import { signedDistanceField } from '../src/lib/distanceField.ts';
import { compandMeters, encodeResiduals } from '../src/lib/heightCodec.ts';
import { hashStringSeed, mulberry32 } from '../src/lib/prng.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const asset = (name) => join(dir, 'assets', name);
const out = (name) => join(dir, '..', 'public', 'terrain', name);

const EFFORT = process.argv.includes('--draft') ? 0 : 6;
const writes = []; // encoded in parallel
const PPD = 80; // px per degree
const W = (LON_MAX - LON_MIN) * PPD;
const H = (LAT_MAX - LAT_MIN) * PPD;
const N = W * H;
const lonAt = (x) => LON_MIN + (x + 0.5) / PPD;
const latAt = (y) => LAT_MAX - (y + 0.5) / PPD;
const pxLon = (lon) => (lon - LON_MIN) * PPD - 0.5;
const pxLat = (lat) => (LAT_MAX - lat) * PPD - 0.5;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const inBox = (lon, lat, b) => lon >= b[0] && lat >= b[1] && lon <= b[2] && lat <= b[3];

const config = JSON.parse(await readFile(asset('terrain-config.json'), 'utf8'));

/* ---------------------------------------------------------------- */
/* 1. Elevation                                                      */

console.log(`sampling elevation at ${W}x${H}…`);
const demMeta = JSON.parse(await readFile(asset('dem-terrarium-z7.json'), 'utf8'));
const demRaw = await sharp(asset('dem-terrarium-z7.png')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
const DW = demRaw.info.width;
const DH = demRaw.info.height;
const dem = new Float32Array(DW * DH);
for (let i = 0; i < dem.length; i++) {
  dem[i] = demRaw.data[i * 3] * 256 + demRaw.data[i * 3 + 1] + demRaw.data[i * 3 + 2] / 256 - 32768;
}
const nTiles = 2 ** demMeta.zoom;
const demX = (lon) => (((lon + 180) / 360) * nTiles - demMeta.tileXMin) * demMeta.tileSize - 0.5;
const demY = (lat) => {
  const r = (lat * Math.PI) / 180;
  return (((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * nTiles - demMeta.tileYMin) * demMeta.tileSize - 0.5;
};
const height = new Float32Array(N);
for (let y = 0; y < H; y++) {
  const sy = demY(latAt(y));
  const y0 = clamp(Math.floor(sy), 0, DH - 2);
  const fy = clamp(sy - y0, 0, 1);
  for (let x = 0; x < W; x++) {
    const sx = demX(lonAt(x));
    const x0 = clamp(Math.floor(sx), 0, DW - 2);
    const fx = clamp(sx - x0, 0, 1);
    const o = y0 * DW + x0;
    height[y * W + x] =
      (dem[o] * (1 - fx) + dem[o + 1] * fx) * (1 - fy) + (dem[o + DW] * (1 - fx) + dem[o + DW + 1] * fx) * fy;
  }
}

/* ---------------------------------------------------------------- */
/* 2. Coast: the DEM's own shoreline, guided by the vector outline    */

/** Even-odd scanline fill of lon/lat rings (1 = inside). */
function fillRings(rings, w = W, h = H, ppd = PPD) {
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const lat = LAT_MAX - (y + 0.5) / ppd;
    const xs = [];
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const [ax, ay] = ring[i];
        const [bx, by] = ring[(i + 1) % ring.length];
        if (lat < ay === lat < by) continue;
        xs.push(ax + ((lat - ay) / (by - ay)) * (bx - ax));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil((xs[k] - LON_MIN) * ppd - 0.5));
      const b = Math.min(w - 1, Math.floor((xs[k + 1] - LON_MIN) * ppd - 0.5));
      for (let x = a; x <= b; x++) mask[y * w + x] = 1;
    }
  }
  return mask;
}

/** Visit cells within `radius` px of a lon/lat polyline: visit(i, distance). */
function stamp(line, radius, visit) {
  const pts = line.map(([lon, lat]) => [pxLon(lon), pxLat(lat)]);
  if (pts.length === 1) pts.push(pts[0]);
  stampPx(pts, radius, visit);
}
function stampPx(pts, radius, visit) {
  for (let s = 0; s + 1 < pts.length; s++) {
    const [ax, ay] = pts[s];
    const [bx, by] = pts[s + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - radius));
    const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + radius));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - radius));
    const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + radius));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const t = l2 === 0 ? 0 : clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1);
        const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
        if (d <= radius) visit(y * W + x, d, s + t);
      }
    }
  }
}

console.log('coast…');
const outline = JSON.parse(await readFile(asset('coastline-50m.json'), 'utf8')).coordinates.flat();
const outlineLand = fillRings(outline);
const outlineSdf = signedDistanceField(W, H, outlineLand);
const CASPIAN = [46, 36, 55.5, 47.6];
const CASPIAN_LEVEL = -28;
// Land the DEM puts below sea level near the coast (polders, delta lagoons,
// the Netherlands) follows the outline instead of the DEM's sign.
const LOW_COASTS = [
  [2.5, 51, 9.5, 54.5],
  [29, 30.2, 32.9, 31.7],
  [11.8, 44.5, 12.7, 45.6],
];
const SHORE_BAND = 9; // px the DEM shoreline may wander from the outline
const land = new Uint8Array(N);
for (let y = 0; y < H; y++) {
  const lat = latAt(y);
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const lon = lonAt(x);
    if (inBox(lon, lat, CASPIAN)) {
      // The Caspian lies 28 m below the ocean: lift the basin so its shore is at 0.
      const local = height[i] - CASPIAN_LEVEL;
      const nearby = outlineSdf[i] < 40;
      if (nearby) {
        land[i] = local > 0.5 ? 1 : 0;
        height[i] = local;
        continue;
      }
    }
    if (LOW_COASTS.some((b) => inBox(lon, lat, b))) {
      land[i] = outlineLand[i];
      continue;
    }
    if (outlineSdf[i] > SHORE_BAND) land[i] = 1;
    else land[i] = height[i] > 0 ? 1 : 0;
  }
}
for (const strait of config.straits) {
  stamp(strait.line, 2.0, (i) => {
    land[i] = 0;
    height[i] = Math.min(height[i], -30);
  });
}

/** Label connected cells where `is(i)`; returns components as index arrays. */
function components(is) {
  const seen = new Uint8Array(N);
  const list = [];
  for (let s = 0; s < N; s++) {
    if (seen[s] || !is(s)) continue;
    const comp = [s];
    seen[s] = 1;
    for (let k = 0; k < comp.length; k++) {
      const i = comp[k];
      const x = i % W;
      if (x > 0 && !seen[i - 1] && is(i - 1)) (seen[i - 1] = 1), comp.push(i - 1);
      if (x < W - 1 && !seen[i + 1] && is(i + 1)) (seen[i + 1] = 1), comp.push(i + 1);
      if (i >= W && !seen[i - W] && is(i - W)) (seen[i - W] = 1), comp.push(i - W);
      if (i < N - W && !seen[i + W] && is(i + W)) (seen[i + W] = 1), comp.push(i + W);
    }
    list.push(comp);
  }
  return list;
}
// Shreds: tiny ponds cut off from the sea become land, lone wet pixels go.
{
  let ponds = 0;
  for (const c of components((i) => !land[i])) {
    if (c.length >= 700) continue;
    ponds++;
    for (const i of c) (land[i] = 1), (height[i] = Math.max(height[i], 1));
  }
  let rocks = 0;
  for (const c of components((i) => !!land[i])) {
    if (c.length >= 3) continue;
    rocks++;
    for (const i of c) (land[i] = 0), (height[i] = Math.min(height[i], -8));
  }
  console.log(`  ${ponds} shore ponds filled, ${rocks} single rocks dropped`);
}

/* ---------------------------------------------------------------- */
/* 3. Lakes: large dead-flat surfaces in the DEM, minus modern dams   */

console.log('lakes…');
const lake = new Uint8Array(N);
{
  const flat = (i) => {
    if (!land[i]) return false;
    const x = i % W;
    if (x === 0 || x === W - 1 || i < W || i >= N - W) return false;
    const h = height[i];
    return Math.abs(height[i - 1] - h) + Math.abs(height[i + 1] - h) + Math.abs(height[i - W] - h) + Math.abs(height[i + W] - h) < 0.3;
  };
  const dams = config.modernReservoirs ?? [];
  let kept = 0;
  for (const c of components(flat)) {
    if (c.length < 70) continue;
    let lo = Infinity;
    let hi = -Infinity;
    let sx = 0;
    let sy = 0;
    for (const i of c) {
      lo = Math.min(lo, height[i]);
      hi = Math.max(hi, height[i]);
      sx += i % W;
      sy += Math.floor(i / W);
    }
    if (hi - lo > 2.5) continue;
    const lon = lonAt(sx / c.length);
    const lat = latAt(sy / c.length);
    if (lat < 29.8 || dams.some((d) => inBox(lon, lat, d.bbox))) continue; // desert flats, reservoirs
    kept++;
    console.log(`  lake ${lon.toFixed(2)}E ${lat.toFixed(2)}N ${c.length}px ${lo.toFixed(0)}m`);
    for (const i of c) {
      lake[i] = 1;
      const x = i % W;
      for (const j of [i - 1, i + 1, i - W, i + W]) if (Math.abs(height[j] - height[i]) < 1.5) lake[j] = 1;
      void x;
    }
  }
  console.log(`  ${kept} lakes`);
}

// Land stands clear of the sea plane, the sea bed below it.
for (let i = 0; i < N; i++) height[i] = land[i] ? Math.max(height[i], 2) : Math.min(height[i], -4);

/* ---------------------------------------------------------------- */
/* 4. Climate fields (coarse): aridity, sand seas, lava, woodland     */

console.log('climate…');
const CP = 20; // px per degree
const CW = (LON_MAX - LON_MIN) * CP;
const CH = (LAT_MAX - LAT_MIN) * CP;
const CN = CW * CH;

/** Seeded value noise (lattice of `period`), fbm on top. */
function valueNoise(label, period = 256) {
  const rand = mulberry32(hashStringSeed(label));
  const g = new Float32Array(period * period);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  const s = (t) => t * t * (3 - 2 * t);
  const at = (x, y) => g[(((y % period) + period) % period) * period + (((x % period) + period) % period)];
  const v = (x, y) => {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = s(x - x0);
    const fy = s(y - y0);
    return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  };
  return (x, y, oct = 4) => {
    let sum = 0;
    let amp = 0.5;
    let norm = 0;
    for (let o = 0; o < oct; o++) {
      sum += v(x + o * 17.3, y - o * 9.1) * amp;
      norm += amp;
      amp *= 0.5;
      x *= 2.03;
      y *= 2.03;
    }
    return sum / norm;
  };
}
function boxBlur(src, w, h, radius, passes = 3) {
  let a = Float32Array.from(src);
  let b = new Float32Array(src.length);
  const r = Math.max(1, Math.round(radius));
  const inv = 1 / (2 * r + 1);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += a[row + clamp(k, 0, w - 1)];
      for (let x = 0; x < w; x++) {
        b[row + x] = acc * inv;
        acc += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += b[clamp(k, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc * inv;
        acc += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
      }
    }
  }
  return a;
}

const cHeight = new Float32Array(CN);
const cSea = new Float32Array(CN);
const K = PPD / CP;
for (let y = 0; y < CH; y++) {
  for (let x = 0; x < CW; x++) {
    let h = 0;
    let sea = 0;
    for (let j = 0; j < K; j++) {
      for (let i = 0; i < K; i++) {
        const o = (y * K + j) * W + x * K + i;
        h += Math.max(0, height[o]);
        sea += land[o] ? 0 : 1;
      }
    }
    cHeight[y * CW + x] = h / (K * K);
    cSea[y * CW + x] = sea / (K * K);
  }
}
const seaNear = boxBlur(cSea, CW, CH, 22);
const reliefLow = boxBlur(cHeight, CW, CH, 14);
const warp = valueNoise('climate-warp');
const patch = valueNoise('climate-patch');

/** Feathered weight of config polygons, with a noise-warped edge. */
function regionField(polygons, feather) {
  const m = fillRings(polygons, CW, CH, CP);
  const soft = boxBlur(Float32Array.from(m), CW, CH, feather);
  const res = new Float32Array(CN);
  for (let y = 0; y < CH; y++) {
    for (let x = 0; x < CW; x++) {
      const dx = (warp(x * 0.02, y * 0.02) - 0.5) * feather * 5;
      const dy = (warp(x * 0.02 + 91, y * 0.02 + 37) - 0.5) * feather * 5;
      const sx = clamp(Math.round(x + dx), 0, CW - 1);
      const sy = clamp(Math.round(y + dy), 0, CH - 1);
      res[y * CW + x] = soft[sy * CW + sx];
    }
  }
  return res;
}
const ofTerrain = (t) => config.regions.filter((r) => r.terrain === t).map((r) => r.polygon);
const desertW = regionField(ofTerrain('desert'), 16);
const steppeW = regionField(ofTerrain('plains'), 14);
const sandW = regionField(config.sandSeas.map((r) => r.polygon), 7);
const lavaW = regionField(config.lavaFields.map((r) => r.polygon), 5);
const green = new Float32Array(CN);
/** Irrigated land under the plough: no woods there, but for some palms. */
const tilled = new Float32Array(CN);
for (const c of config.greenCorridors) {
  const pts = c.line.map(([lon, lat]) => [(lon - LON_MIN) * CP - 0.5, (LAT_MAX - lat) * CP - 0.5]);
  const R = c.buffer * CP * 1.7;
  for (let y = 0; y < CH; y++) {
    for (let x = 0; x < CW; x++) {
      let best = Infinity;
      for (let s = 0; s + 1 < pts.length; s++) {
        const [ax, ay] = pts[s];
        const [bx, by] = pts[s + 1];
        const dx = bx - ax;
        const dy = by - ay;
        const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
        best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
      }
      const i = y * CW + x;
      if (best >= R) continue;
      const near = 1 - smoothstep(R * 0.25, R, best);
      green[i] = Math.max(green[i], (c.strength ?? 1) * near);
      if (c.tilled) tilled[i] = Math.max(tilled[i], near);
    }
  }
}

for (const o of config.oases) {
  const w = regionField([o.polygon], 2);
  for (let i = 0; i < CN; i++) {
    green[i] = Math.max(green[i], w[i] * o.strength);
    if (o.tilled) tilled[i] = Math.max(tilled[i], w[i]);
  }
}

const aridity = new Float32Array(CN);
const woodland = new Float32Array(CN);
for (let y = 0; y < CH; y++) {
  const lat = LAT_MAX - (y + 0.5) / CP;
  for (let x = 0; x < CW; x++) {
    const i = y * CW + x;
    const lon = LON_MIN + (x + 0.5) / CP;
    const n = warp(x * 0.012 + 5, y * 0.012 + 9) - 0.5;
    // Latitude belt: desert below ~31N, dry steppe to ~38N, humid above ~44N;
    // the interior dries out eastward, away from the Atlantic.
    const east = smoothstep(26, 60, lon);
    const lat2 = lat + n * 3.5 - east * 7.5 - smoothstep(20, 44, lon) * 1.0;
    let a = 1 - smoothstep(30.5, 47.5, lat2);
    a = Math.max(a, desertW[i] * 0.97, steppeW[i] * 0.6);
    a -= seaNear[i] * 0.3 * (1 - smoothstep(0.72, 0.98, desertW[i])); // sea air
    // Mountains wring rain from the wind; the lee side of high ground is dry.
    const up = reliefLow[i] - reliefLow[y * CW + Math.max(0, x - 26)];
    a -= smoothstep(150, 1100, up) * 0.34 * (1 - desertW[i] * 0.8);
    a += smoothstep(150, 900, -up) * 0.16;
    // Pontic, Caucasian and Hyrcanian rain coasts.
    for (const [bx, by, rx, ry, k] of [[40, 41.1, 5.5, 0.75, 0.75], [41.7, 42.4, 1.4, 1, 0.55], [51, 36.9, 3.6, 0.55, 0.8], [48.8, 38.2, 0.7, 1, 0.7]]) {
      a -= k * Math.exp(-(((lon - bx) / rx) ** 2) - ((lat - by) / ry) ** 2);
    }
    a += (patch(x * 0.05, y * 0.05) - 0.5) * 0.16;
    a = clamp(a - green[i] * 0.85, 0, 1);
    aridity[i] = a;
    let w = (1 - smoothstep(0.18, 0.62, a)) * (0.35 + 0.95 * patch(x * 0.09 + 40, y * 0.09 + 13, 5));
    w += smoothstep(250, 900, cHeight[i]) * 0.34 * (1 - smoothstep(0.4, 0.78, a)); // hill forests survive the axe
    w *= 1 - steppeW[i] * 0.55;
    // The open steppe north of the Black Sea and the Caspian.
    w *= 1 - 0.85 * smoothstep(30, 37, lon) * (1 - smoothstep(48.6, 52.5, lat + n * 3)) * smoothstep(43.4, 45.3, lat);
    woodland[i] = clamp(w * (1 - 0.88 * tilled[i]), 0, 1);
  }
}

/* ---------------------------------------------------------------- */
/* 5. Drainage: rain runs off the DEM; rivers are where it gathers    */

console.log('drainage…');
// Priority flood from the sea with integer-metre buckets: every cell learns
// which neighbour it drains to, and the visiting order is downstream-first.
const down = new Int32Array(N).fill(-1);
const order = new Int32Array(N);
{
  const visited = new Uint8Array(N);
  // Decimetre buckets. In a filled hollow every cell is level, so each step
  // also costs a little noise: the cheapest way out then meanders.
  const MAXB = 62000;
  const DM = 10;
  const buckets = Array.from({ length: MAXB }, () => []);
  const level = (h) => clamp(Math.round(h * DM), 0, MAXB - 1);
  // Route over the DEM with a little roughness, so water wanders across dead
  // flats instead of ruling straight lines, and with the known courses cut in.
  const rough = valueNoise('river-wander');
  const bed = new Float32Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) bed[y * W + x] = height[y * W + x] + 6 + rough(x * 0.09, y * 0.09, 4) * 14;
  for (const river of config.rivers) {
    stamp(river.line, 9, (i, d) => {
      bed[i] = Math.min(bed[i], height[i] + 6 + 14 * (d / 9) - 4 * (1 - d / 9) + rough((i % W) * 0.16, Math.floor(i / W) * 0.16, 3) * 14);
    });
  }
  for (let i = 0; i < N; i++) {
    const x = i % W;
    const edge = x === 0 || x === W - 1 || i < W || i >= N - W;
    if (land[i] && !edge) continue;
    if (!land[i]) {
      // Only shore cells need to seed the flood.
      const shore = (x > 0 && land[i - 1]) || (x < W - 1 && land[i + 1]) || (i >= W && land[i - W]) || (i < N - W && land[i + W]);
      visited[i] = 1;
      if (!shore) continue;
      buckets[0].push(i);
    } else {
      visited[i] = 1;
      buckets[level(bed[i] + 40)].push(i); // the map's edge drains reluctantly
    }
  }
  const nb = [-1, 1, -W, W, -W - 1, -W + 1, W - 1, W + 1];
  let count = 0;
  for (let b = 0; b < MAXB; b++) {
    const q = buckets[b];
    for (let k = 0; k < q.length; k++) {
      const i = q[k];
      order[count++] = i;
      const x = i % W;
      for (const d of nb) {
        const j = i + d;
        if (j < 0 || j >= N || visited[j]) continue;
        if (Math.abs((j % W) - x) > 1) continue;
        visited[j] = 1;
        down[j] = i;
        const wander = Math.round(rough((j % W) * 0.21, Math.floor(j / W) * 0.21, 2) * 7) - 2;
        buckets[Math.min(MAXB - 1, Math.max(b, level(bed[j])) + Math.max(0, wander))].push(j);
      }
    }
    buckets[b] = null;
  }
  console.log(`  ${count} cells drained`);
}
const rain = new Float32Array(N); // rain-weighted discharge
const area = new Float32Array(N); // bare catchment (desert wadis)
for (let y = 0; y < H; y++) {
  const cy = Math.min(CH - 1, Math.floor(y / K));
  const cos = Math.cos((latAt(y) * Math.PI) / 180);
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!land[i]) continue;
    const a = aridity[cy * CW + Math.min(CW - 1, Math.floor(x / K))];
    rain[i] = cos * (0.012 + (1 - a) ** 1.6) * (0.7 + Math.min(1.6, height[i] / 900));
    area[i] = cos;
  }
}
// Waters that enter from beyond the map's edge.
for (const inflow of config.inflows) {
  rain[Math.round(pxLat(inflow.at[1])) * W + Math.round(pxLon(inflow.at[0]))] += inflow.discharge;
}
for (let k = N - 1; k >= 0; k--) {
  const i = order[k];
  const d = down[i];
  if (d < 0 || !land[i]) continue;
  rain[d] += rain[i];
  area[d] += area[i];
}

console.log('rivers…');
const RIVER_MIN = 4200;
const isRiver = (i) => land[i] && rain[i] > RIVER_MIN;
const upstream = new Uint8Array(N);
for (let i = 0; i < N; i++) if (isRiver(i) && down[i] >= 0) upstream[down[i]] = 1;
const riverD = new Float32Array(N).fill(99); // px outside the bank (negative = in the water)
const traced = new Uint8Array(N);
const heads = [];
for (let i = 0; i < N; i++) if (isRiver(i) && !upstream[i]) heads.push(i);
heads.sort((a, b) => b - a);
let courses = 0;
for (const head of heads) {
  const pts = [];
  let i = head;
  let joined = false;
  while (i >= 0) {
    pts.push([i % W, Math.floor(i / W), rain[i]]);
    if (!land[i] || joined) break;
    if (traced[i]) joined = true;
    traced[i] = 1;
    i = down[i];
  }
  if (pts.length < 26) continue;
  courses++;
  // The grid walk is a staircase: relax it into a course.
  for (let pass = 0; pass < 5; pass++) {
    for (let k = 1; k + 1 < pts.length; k++) {
      pts[k][0] = (pts[k - 1][0] + 2 * pts[k][0] + pts[k + 1][0]) / 4;
      pts[k][1] = (pts[k - 1][1] + 2 * pts[k][1] + pts[k + 1][1]) / 4;
    }
  }
  const half = pts.map((p) => clamp(0.16 + 0.17 * Math.log2(p[2] / RIVER_MIN), 0.16, 1.05));
  stampPx(pts, 18, (c, d, s) => {
    const k = Math.min(half.length - 2, Math.floor(s));
    const hw = half[k] + (half[k + 1] - half[k]) * (s - k);
    riverD[c] = Math.min(riverD[c], d - hw);
  });
}
console.log(`  ${courses} courses from ${heads.length} springs`);
// Lakes join the rivers' water surface.
{
  const sdf = signedDistanceField(W, H, lake);
  for (let i = 0; i < N; i++) riverD[i] = Math.min(riverD[i], -sdf[i]);
}

/* ---------------------------------------------------------------- */
/* 6. Write                                                           */

await mkdir(join(dir, '..', 'public', 'terrain'), { recursive: true });

console.log('writing height…');
{
  // The sea bed only tints the water: soften it (and it packs far better).
  const bed = new Float32Array(N);
  for (let i = 0; i < N; i++) bed[i] = land[i] ? -2 : height[i];
  const soft = boxBlur(bed, W, H, 5, 3);
  const q = new Int16Array(N);
  for (let i = 0; i < N; i++) q[i] = compandMeters(land[i] ? height[i] : Math.min(-2, soft[i]));
  const residual = encodeResiduals(q, W, H);
  writes.push(writeFile(out('height.bin'), deflateSync(residual, { level: 9 })));
}

console.log('writing surface…');
{
  const coast = boxBlur(signedDistanceField(W, H, land), W, H, 1, 2);
  const flow = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (!land[i]) continue;
    flow[i] = clamp((Math.log2(1 + area[i]) - 3) / 13, 0, 1);
  }
  const flowSoft = boxBlur(flow, W, H, 1, 1);
  const rgb = Buffer.alloc(N * 3);
  for (let i = 0; i < N; i++) {
    rgb[i * 3] = clamp(Math.round(128 + coast[i] * 8), 0, 255); // ±16 px
    rgb[i * 3 + 1] = land[i] ? clamp(Math.round(200 - riverD[i] * (riverD[i] < 0 ? 40 : 12)), 0, 255) : 0; // bank at 200, reach 16 px
    rgb[i * 3 + 2] = Math.round(flowSoft[i] * 31) * 8; // drainage, 5 bits
  }
  writes.push(
    sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).webp({ lossless: true, effort: EFFORT }).toFile(out('surface.webp')),
  );
}

console.log('writing climate…');
{
  const rgb = Buffer.alloc(CN * 3);
  for (let i = 0; i < CN; i++) {
    rgb[i * 3] = Math.round(aridity[i] * 255);
    rgb[i * 3 + 1] = clamp(Math.round(128 + sandW[i] * 127 - lavaW[i] * 127 * (1 - sandW[i])), 0, 255);
    rgb[i * 3 + 2] = Math.round(woodland[i] * 255);
  }
  writes.push(
    sharp(rgb, { raw: { width: CW, height: CH, channels: 3 } }).png({ compressionLevel: 9 }).toFile(out('climate.png')),
  );
}

await writeFile(
  out('world.json'),
  `${JSON.stringify(
    {
      width: W,
      height: H,
      climate: { width: CW, height: CH },
      bbox: { lonMin: LON_MIN, lonMax: LON_MAX, latMin: LAT_MIN, latMax: LAT_MAX },
      pixelsPerDegree: PPD,
      encoding: {
        height: 'src/lib/heightCodec.ts: predictor residuals of the companded metres',
        coast: 'surface.R: 128 = shore, 8 per px, + = land',
        river: 'surface.G: 200 = bank; 12 per px outside, 40 per px in the water',
        drainage: 'surface.B: log2 catchment, 0..1',
      },
    },
    null,
    2,
  )}\n`,
);

console.log('preview…');
{
  const S = 2;
  const pw = W / S;
  const ph = H / S;
  const rgb = Buffer.alloc(pw * ph * 3);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const i = y * S * W + x * S;
      const o = (y * pw + x) * 3;
      if (!land[i]) {
        const d = clamp(-height[i] / 3000, 0, 1);
        rgb[o] = 40 - d * 30;
        rgb[o + 1] = 95 - d * 60;
        rgb[o + 2] = 130 - d * 60;
        continue;
      }
      const x1 = Math.min(W - 1, (i % W) + 1);
      const gx = height[y * S * W + x1] - height[i];
      const gy = height[Math.min(H - 1, y * S + 1) * W + (i % W)] - height[i];
      const shade = clamp(0.62 + (gx + gy) * -0.0016, 0.15, 1.15);
      const c = Math.floor(y / (K / S)) * CW + Math.floor(x / (K / S));
      const a = aridity[c];
      const w = woodland[c];
      let r = 120 + a * 95 - w * 60;
      let g = 135 + a * 40 - w * 35;
      let b = 80 + a * 50 - w * 35;
      if (sandW[c] > 0.5) (r = 235), (g = 190), (b = 120);
      if (lavaW[c] > 0.5) (r = 90), (g = 80), (b = 75);
      const f = clamp((Math.log2(1 + area[i]) - 6) / 12, 0, 1) * 0.3;
      rgb[o] = clamp(r * shade * (1 - f), 0, 255);
      rgb[o + 1] = clamp(g * shade * (1 - f * 0.6), 0, 255);
      rgb[o + 2] = clamp(b * shade * (1 - f), 0, 255);
      if (riverD[i] < 0.4) (rgb[o] = 40), (rgb[o + 1] = 120), (rgb[o + 2] = 190);
    }
  }
  writes.push(
    sharp(rgb, { raw: { width: pw, height: ph, channels: 3 } }).png({ compressionLevel: 9 }).toFile(asset('world-preview.png')),
  );
}
await Promise.all(writes);
console.log('done');
