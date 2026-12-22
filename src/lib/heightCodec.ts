/**
 * Height codec shared by the offline bake (scripts/build-world.mjs) and the
 * runtime decoder: metres are companded to integers (1 m steps in the
 * lowlands, coarser on high peaks and in the deep sea) and stored as the
 * residuals of a gradient predictor, one byte each, which deflate several
 * times smaller than raw 16-bit heights.
 *
 * The encoder predicts from what the decoder will have reconstructed, so a
 * clamped residual (a cliff steeper than a byte can say) corrects itself on
 * the next pixels instead of smearing.
 */
const LAND_KNEE = 1000;
const SEA_KNEE = 60;

export function compandMeters(m: number): number {
  return Math.round(m >= 0 ? LAND_KNEE * Math.asinh(m / LAND_KNEE) : SEA_KNEE * Math.asinh(m / SEA_KNEE));
}

export function expandMeters(q: number): number {
  return q >= 0 ? LAND_KNEE * Math.sinh(q / LAND_KNEE) : SEA_KNEE * Math.sinh(q / SEA_KNEE);
}

/** Median (LOCO-I) predictor: exact on planes, edge-aware at coasts. */
function predict(a: number, b: number, c: number): number {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  if (c >= hi) return lo;
  if (c <= lo) return hi;
  return a + b - c;
}

/** Companded heights (row-major) → residual bytes, 128 = as predicted. `start` = what to expect of the first. */
export function encodeResiduals(q: ArrayLike<number>, width: number, height: number, start = 0): Uint8Array {
  const out = new Uint8Array(width * height);
  const rec = new Int16Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const p = predictAt(rec, i, x, y, width, start);
      const r = Math.max(-128, Math.min(127, q[i] - p));
      out[i] = r + 128;
      rec[i] = p + r;
    }
  }
  return out;
}

function predictAt(rec: Int16Array, i: number, x: number, y: number, width: number, start: number): number {
  if (y === 0) return x === 0 ? start : rec[i - 1];
  if (x === 0) return rec[i - width];
  return predict(rec[i - 1], rec[i - width], rec[i - width - 1]);
}

/** Residual bytes → companded heights; `start` as encoded. */
export function decodeResiduals(bytes: ArrayLike<number>, width: number, height: number, start = 0): Int16Array {
  const rec = new Int16Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      rec[i] = predictAt(rec, i, x, y, width, start) + bytes[i] - 128;
    }
  }
  return rec;
}
