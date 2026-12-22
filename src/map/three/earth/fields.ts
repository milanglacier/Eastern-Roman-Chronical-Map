/**
 * The world's source fields, decoded from public/terrain/ (scripts/build-world.mjs)
 * and handed to the GPU: relief height, coast and river distances, drainage,
 * climate and sea depth. The CPU keeps the heights and the coast for the
 * drone's clearance and the DOM markers.
 */
import {
  ClampToEdgeWrapping,
  DataTexture,
  DataUtils,
  FloatType,
  HalfFloatType,
  LinearFilter,
  RedFormat,
  Texture,
  UnsignedByteType,
} from 'three';
import { z } from 'zod';
import { decodeResiduals, expandMeters } from '../../../lib/heightCodec';
import { LAT_MAX, LAT_MIN, LON_MAX, LON_MIN } from '../../../lib/hex';
import { fetchInflated } from '../../../lib/planes';
import { reliefY } from '../../../lib/relief';

export const WorldMetaSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  climate: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
  bbox: z.object({ lonMin: z.number(), lonMax: z.number(), latMin: z.number(), latMax: z.number() }),
  pixelsPerDegree: z.number().positive(),
});
export type WorldMeta = z.infer<typeof WorldMetaSchema>;

export interface WorldFields {
  width: number;
  height: number;
  /** World-unit height, bilinear (0 = sea). */
  yAt(lon: number, lat: number): number;
  /** Metres, bilinear (negative under the sea). */
  metersAt(lon: number, lat: number): number;
  isLand(lon: number, lat: number): boolean;
  /** A lookup of river distance (field pixels from the bank, + = dry) valid around a place. */
  riversAround(lon: number, lat: number, radiusDeg: number): (lon: number, lat: number) => number;
  /** R16F relief height in world units (sea = 0). */
  heightTex: DataTexture;
  /** RGB8: coast distance, river distance, drainage. */
  surfaceTex: Texture;
  /** RGB8: aridity, sand/lava, woodland. */
  climateTex: Texture;
  /** R8: sqrt sea depth, 1 = 4,000 m. */
  depthTex: DataTexture;
  dispose(): void;
}

function fieldTexture(data: Uint16Array | Uint8Array | Float32Array, w: number, h: number): DataTexture {
  const type = data instanceof Uint16Array ? HalfFloatType : data instanceof Float32Array ? FloatType : UnsignedByteType;
  const tex = new DataTexture(data as Uint8Array<ArrayBuffer>, w, h, RedFormat, type);
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.flipY = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

async function bitmap(url: string): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

/**
 * Distance to the nearest river bank in field pixels (+ = dry), for the area
 * around a place. Read through a canvas, so give or take a tenth of a pixel.
 */
function riverReader(img: ImageBitmap, w: number, h: number) {
  return (lon: number, lat: number, radiusDeg: number) => {
    const s = w / (LON_MAX - LON_MIN);
    const r = Math.ceil(radiusDeg * s) + 2;
    const cx = Math.round((lon - LON_MIN) * s);
    const cy = Math.round((LAT_MAX - lat) * s);
    const n = r * 2 + 1;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = n;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || h < 16) return () => 99;
    ctx.drawImage(img, cx - r, cy - r, n, n, 0, 0, n, n);
    const px = ctx.getImageData(0, 0, n, n).data;
    return (lo: number, la: number) => {
      const x = Math.min(n - 1, Math.max(0, Math.round((lo - LON_MIN) * s - 0.5) - cx + r));
      const y = Math.min(n - 1, Math.max(0, Math.round((LAT_MAX - la) * s - 0.5) - cy + r));
      return (200 - px[(y * n + x) * 4 + 1]) / 12;
    };
  };
}

function bitmapTexture(img: ImageBitmap): Texture {
  const tex = new Texture(img);
  tex.flipY = false;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function build(
  width: number,
  height: number,
  q: Int16Array,
  surface: Texture,
  climate: Texture,
  riversAround: WorldFields['riversAround'] = () => () => 99,
): WorldFields {
  // Companded height → world units, through a table (at most ~3,000 distinct values).
  const table = new Map<number, number>();
  const half = new Uint16Array(width * height);
  const halfOf = (v: number) => {
    let h = table.get(v);
    if (h === undefined) {
      h = DataUtils.toHalfFloat(reliefY(expandMeters(v)));
      table.set(v, h);
    }
    return h;
  };
  for (let i = 0; i < half.length; i++) half[i] = q[i] > 0 ? halfOf(q[i]) : 0;

  const DS = 4;
  const dw = Math.max(1, Math.floor(width / DS));
  const dh = Math.max(1, Math.floor(height / DS));
  const depth = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let sum = 0;
      let n = 0;
      for (let j = 0; j < DS && y * DS + j < height; j++) {
        for (let i = 0; i < DS && x * DS + i < width; i++) {
          sum += Math.min(0, expandMeters(q[(y * DS + j) * width + x * DS + i]));
          n++;
        }
      }
      depth[y * dw + x] = Math.round(Math.min(1, Math.sqrt(-sum / n / 4000)) * 255);
    }
  }

  const sample = (lon: number, lat: number, f: (v: number) => number): number => {
    const fx = ((lon - LON_MIN) / (LON_MAX - LON_MIN)) * width - 0.5;
    const fy = ((LAT_MAX - lat) / (LAT_MAX - LAT_MIN)) * height - 0.5;
    const cx = Math.min(Math.max(fx, 0), width - 1);
    const cy = Math.min(Math.max(fy, 0), height - 1);
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(x0 + 1, width - 1);
    const y1 = Math.min(y0 + 1, height - 1);
    const tx = cx - x0;
    const ty = cy - y0;
    const a = f(q[y0 * width + x0]) * (1 - tx) + f(q[y0 * width + x1]) * tx;
    const b = f(q[y1 * width + x0]) * (1 - tx) + f(q[y1 * width + x1]) * tx;
    return a * (1 - ty) + b * ty;
  };
  const landY = (v: number) => (v > 0 ? reliefY(expandMeters(v)) : 0);

  const heightTex = fieldTexture(half, width, height);
  const depthTex = fieldTexture(depth, dw, dh);
  return {
    width,
    height,
    yAt: (lon, lat) => sample(lon, lat, landY),
    metersAt: (lon, lat) => sample(lon, lat, expandMeters),
    isLand: (lon, lat) => sample(lon, lat, expandMeters) > 0,
    riversAround,
    heightTex,
    surfaceTex: surface,
    climateTex: climate,
    depthTex,
    dispose() {
      heightTex.dispose();
      depthTex.dispose();
      surface.dispose();
      climate.dispose();
    },
  };
}

/** An empty ocean, so the app still boots when the assets are missing. */
export function fallbackFields(): WorldFields {
  const blank = () => {
    const t = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
  };
  return build(8, 8, new Int16Array(64).fill(-200), blank(), blank());
}

export async function loadWorldFields(baseUrl = 'terrain/'): Promise<WorldFields> {
  try {
    const metaRes = await fetch(`${baseUrl}world.json`);
    if (!metaRes.ok) throw new Error(`world.json: ${metaRes.status}`);
    const meta = WorldMetaSchema.parse(await metaRes.json());
    const [residuals, surfaceImg, climateImg] = await Promise.all([
      fetchInflated(`${baseUrl}height.bin`, meta.width * meta.height),
      bitmap(`${baseUrl}surface.webp`),
      bitmap(`${baseUrl}climate.png`),
    ]);
    const q = decodeResiduals(residuals, meta.width, meta.height);
    return build(meta.width, meta.height, q, bitmapTexture(surfaceImg), bitmapTexture(climateImg), riverReader(surfaceImg, meta.width, meta.height));
  } catch (err) {
    console.warn('world fields unavailable, showing open sea:', err);
    return fallbackFields();
  }
}
