/**
 * Offline bake for a city view's ground: heights and shoreline of the land
 * around the city. Fully offline (inputs are committed assets) and
 * deterministic: run twice, same bytes.
 *
 * Usage: node --experimental-strip-types scripts/build-city.mjs [cityId ...]
 *        (default: every scripts/assets/city/<id>.json with a DEM beside it)
 *
 * Reads:
 *   scripts/assets/city/<id>.json            extents, grid resolution, coast fixes
 *   scripts/assets/city/<id>-dem.png(.json)  Terrarium mercator mosaic (z13)
 *
 * Writes (committed) to public/city/<id>/:
 *   ground.bin   two byte planes over the outer bbox, north up, deflated:
 *                heights in quarter metres and distances to the shore (8 per
 *                pixel, + = land), both as residuals (src/lib/heightCodec.ts)
 *   ground.json  bboxes, grid size, coast lines in lon/lat
 */
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { encodeResiduals } from '../src/lib/heightCodec.ts';
import { isolines, simplifyPolyline, polylineLength } from '../src/lib/isolines.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const cityDir = join(dir, 'assets', 'city');
const M_PER_DEG_LAT = 111320;
const HEIGHT_STEPS_PER_M = 4;
const COAST_STEPS_PER_PX = 8;

const round5 = (v) => Math.round(v * 1e5) / 1e5;

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function blur(src, w, h, r) {
  if (r <= 0) return Float32Array.from(src);
  const pass = (get, put, n, m) => {
    for (let j = 0; j < m; j++) {
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let k = -r; k <= r; k++) s += get(Math.min(n - 1, Math.max(0, i + k)), j);
        put(i, j, s / (2 * r + 1));
      }
    }
  };
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  pass((i, j) => src[j * w + i], (i, j, v) => (tmp[j * w + i] = v), w, h);
  pass((i, j) => tmp[i * w + j], (i, j, v) => (out[i * w + j] = v), h, w);
  return out;
}

/** Flip connected regions of `value` smaller than `minPx` (4-connected). */
function removeSmallRegions(mask, w, h, value, minPx) {
  const seen = new Uint8Array(w * h);
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || mask[start] !== value) continue;
    const region = [start];
    seen[start] = 1;
    let border = false;
    for (let at = 0; at < region.length; at++) {
      const i = region[at];
      const x = i % w;
      const y = (i - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (!seen[j] && mask[j] === value) {
          seen[j] = 1;
          region.push(j);
        }
      }
    }
    if (region.length < minPx && !border) for (const i of region) mask[i] = 1 - value;
  }
}

/** Distance (px) from every pixel to the 0.5 level of a smooth 0..1 field, brute force near the line. */
function shoreDistance(field, w, h, reach) {
  const out = new Float32Array(w * h).fill(reach);
  const mark = (x, y, px, py) => {
    const r = reach;
    for (let j = Math.max(0, Math.floor(py - r)); j <= Math.min(h - 1, Math.ceil(py + r)); j++) {
      for (let i = Math.max(0, Math.floor(px - r)); i <= Math.min(w - 1, Math.ceil(px + r)); i++) {
        const d = Math.hypot(i - px, j - py);
        const k = j * w + i;
        if (d < out[k]) out[k] = d;
      }
    }
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = field[y * w + x] - 0.5;
      if (x + 1 < w) {
        const b = field[y * w + x + 1] - 0.5;
        if (a > 0 !== b > 0) mark(x, y, x + a / (a - b), y);
      }
      if (y + 1 < h) {
        const b = field[(y + 1) * w + x] - 0.5;
        if (a > 0 !== b > 0) mark(x, y, x, y + a / (a - b));
      }
    }
  }
  for (let i = 0; i < out.length; i++) if (field[i] <= 0.5) out[i] = -out[i];
  return out;
}

async function bakeCity(id) {
  const config = JSON.parse(await readFile(join(cityDir, `${id}.json`), 'utf8'));
  const demMeta = JSON.parse(await readFile(join(cityDir, `${id}-dem.json`), 'utf8'));
  const { data: px, info } = await sharp(join(cityDir, `${id}-dem.png`)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const n = 2 ** demMeta.zoom;
  const metres = (x, y) => {
    const i = (Math.min(info.height - 1, Math.max(0, y)) * info.width + Math.min(info.width - 1, Math.max(0, x))) * 3;
    return px[i] * 256 + px[i + 1] + px[i + 2] / 256 - 32768;
  };
  const demAt = (lon, lat) => {
    const r = (lat * Math.PI) / 180;
    const x = ((((lon + 180) / 360) * n) - demMeta.tileXMin) * demMeta.tileSize - 0.5;
    const y = (((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n - demMeta.tileYMin) * demMeta.tileSize - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    return (metres(x0, y0) * (1 - fx) + metres(x0 + 1, y0) * fx) * (1 - fy) + (metres(x0, y0 + 1) * (1 - fx) + metres(x0 + 1, y0 + 1) * fx) * fy;
  };

  const [west, south, east, north] = config.outerBbox;
  const mPerDegLon = M_PER_DEG_LAT * Math.cos((((south + north) / 2) * Math.PI) / 180);
  const W = Math.round(((east - west) * mPerDegLon) / config.metresPerPixel);
  const H = Math.round(((north - south) * M_PER_DEG_LAT) / config.metresPerPixel);
  const lonAt = (x) => west + ((x + 0.5) / W) * (east - west);
  const latAt = (y) => north - ((y + 0.5) / H) * (north - south);

  const heights = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const lon = lonAt(x);
      const lat = latAt(y);
      let m = demAt(lon, lat);
      for (const f of config.seaFixes) if (pointInRing(lon, lat, f.ring)) m = -2;
      for (const f of config.landFixes) if (pointInRing(lon, lat, f.ring)) m = Math.max(2, m);
      heights[y * W + x] = m;
    }
  }
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < mask.length; i++) mask[i] = heights[i] > config.landThresholdM ? 1 : 0;
  removeSmallRegions(mask, W, H, 1, config.minIslandPx);
  removeSmallRegions(mask, W, H, 0, config.minLakePx);
  const field = blur(mask, W, H, config.smoothPx);
  const shore = shoreDistance(field, W, H, 15.9);
  // The DEM carries today's roofs and embankments: smooth them off the hills.
  const land = blur(blur(heights.map((h, i) => (mask[i] ? Math.max(1, h) : 0)), W, H, 1), W, H, 1);

  const up = land.map((h) => Math.round(Math.max(0, h) * HEIGHT_STEPS_PER_M));
  const toShore = shore.map((d) => Math.min(127, Math.max(-128, Math.round(d * COAST_STEPS_PER_PX))));
  const coast = isolines(field, W, H, 0.5)
    .map((l) => simplifyPolyline(l, config.simplifyM / config.metresPerPixel))
    .filter((l) => polylineLength(l) * config.metresPerPixel > 150)
    .map((l) => l.map(([x, y]) => [round5(lonAt(x)), round5(latAt(y))]));

  const outDir = join(dir, '..', 'public', 'city', id);
  await mkdir(outDir, { recursive: true });
  const planes = Buffer.concat([encodeResiduals(up, W, H, up[0]), encodeResiduals(toShore, W, H, toShore[0])]);
  await writeFile(join(outDir, 'ground.bin'), deflateSync(planes, { level: 9 }));
  const meta = {
    $comment: `Baked by scripts/build-city.mjs from ${id}-dem.png; do not edit by hand.`,
    bbox: config.bbox,
    outerBbox: config.outerBbox,
    width: W,
    height: H,
    metresPerPixel: config.metresPerPixel,
    heightStepsPerMetre: HEIGHT_STEPS_PER_M,
    coastStepsPerPixel: COAST_STEPS_PER_PX,
    corner: [up[0], toShore[0]],
    coast,
  };
  await writeFile(join(outDir, 'ground.json'), JSON.stringify(meta) + '\n');
  console.log(`${id}: ${W}×${H}, ${coast.length} coast lines`);
}

const wanted = process.argv.slice(2);
const ids = wanted.length
  ? wanted
  : (await readdir(cityDir)).filter((f) => /^[a-z-]+\.json$/.test(f) && !/-(dem|plate)\.json$/.test(f) && existsSync(join(cityDir, f.replace('.json', '-dem.png')))).map((f) => f.replace('.json', ''));
for (const id of ids) await bakeCity(id);
