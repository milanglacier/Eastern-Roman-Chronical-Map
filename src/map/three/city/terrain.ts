/**
 * The ground of a city view: hills, shore and water out to the horizon, from
 * the bake in public/city/<id>/ (scripts/build-city.mjs), with the avenues,
 * harbours and burnt quarters of the year drawn into a plan texture.
 *
 * Coordinates are the city frame's (lib/cityFrame.ts): one unit is about
 * 2.8 km, the plan's centre at the origin, +X east, +Z south.
 */
import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  DataTexture,
  DataUtils,
  Frustum,
  GLSL3,
  Group,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  Mesh,
  MirroredRepeatWrapping,
  NoColorSpace,
  RGFormat,
  ShaderMaterial,
  Sphere,
  Vector3,
  Vector4,
  type IUniform,
  type PerspectiveCamera,
} from 'three';
import { z } from 'zod';
import type { CityPlan } from '../../../data/schema';
import { decodeResiduals } from '../../../lib/heightCodec';
import { fetchInflated } from '../../../lib/planes';
import type { CityFrame } from '../../../lib/cityFrame';
import type { CityState } from '../../../lib/cityTimeline';
import { sampleKeyframes } from '../../../lib/cityTimeline';
import { curvatureUniforms } from '../curvature';
import { WATER_GLSL } from '../earth/ground';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL, TEX_NOISE_GLSL } from '../gpu/glsl';
import { SUN_SHADOW_GLSL } from './sunShadow';

/** The hills stand a little taller than life, as everywhere on the map. */
export const CITY_RELIEF = 1.7;

export const CityGroundMetaSchema = z.object({
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  outerBbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  metresPerPixel: z.number().positive(),
  heightStepsPerMetre: z.number().positive(),
  /** First value of either plane. */
  corner: z.tuple([z.number().int(), z.number().int()]),
  coastStepsPerPixel: z.number().positive(),
  coast: z.array(z.array(z.tuple([z.number(), z.number()]))),
});
export type CityGroundMeta = z.infer<typeof CityGroundMetaSchema>;

export interface CityGround {
  meta: CityGroundMeta;
  /** Ground height (city units; 0 = sea) at a point of the frame. */
  yAt(x: number, z: number): number;
  /** Distance to the shore in metres, + inland. */
  shoreAt(x: number, z: number): number;
  /** Outer ground in city units. */
  rect: { x: number; z: number; w: number; d: number };
  texture: DataTexture;
  dispose(): void;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** `planes`: the two residual planes of ground.bin. */
export function decodeCityPlanes(meta: CityGroundMeta, planes: Uint8Array): { up: Int16Array; toShore: Int16Array } {
  const { width: W, height: H } = meta;
  return { up: decodeResiduals(planes.subarray(0, W * H), W, H, meta.corner[0]), toShore: decodeResiduals(planes.subarray(W * H), W, H, meta.corner[1]) };
}

export function buildCityGround(meta: CityGroundMeta, planes: Uint8Array, frame: CityFrame): CityGround {
  const { width: W, height: H } = meta;
  const { up, toShore } = decodeCityPlanes(meta, planes);
  const y = new Float32Array(W * H);
  const shore = new Float32Array(W * H);
  const packed = new Uint16Array(W * H * 2);
  for (let i = 0; i < W * H; i++) {
    const m = up[i] / meta.heightStepsPerMetre;
    const s = toShore[i] / meta.coastStepsPerPixel;
    shore[i] = s * meta.metresPerPixel;
    y[i] = s <= 0 ? 0 : frame.units(m * CITY_RELIEF * smooth(-0.5, 3.2, s) + 1.5 * smooth(0, 0.6, s));
    packed[i * 2] = DataUtils.toHalfFloat(y[i]);
    packed[i * 2 + 1] = DataUtils.toHalfFloat(s);
  }
  const nw = frame.toPage(meta.outerBbox[0], meta.outerBbox[3]);
  const se = frame.toPage(meta.outerBbox[2], meta.outerBbox[1]);
  const rect = { x: nw.x, z: nw.z, w: se.x - nw.x, d: se.z - nw.z };
  const sample = (f: Float32Array, px: number, pz: number) => {
    const cx = Math.min(W - 1, Math.max(0, ((px - rect.x) / rect.w) * W - 0.5));
    const cy = Math.min(H - 1, Math.max(0, ((pz - rect.z) / rect.d) * H - 0.5));
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(W - 1, x0 + 1);
    const y1 = Math.min(H - 1, y0 + 1);
    const tx = cx - x0;
    const ty = cy - y0;
    return (f[y0 * W + x0] * (1 - tx) + f[y0 * W + x1] * tx) * (1 - ty) + (f[y1 * W + x0] * (1 - tx) + f[y1 * W + x1] * tx) * ty;
  };
  const texture = new DataTexture(packed, W, H, RGFormat, HalfFloatType);
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.wrapS = texture.wrapT = MirroredRepeatWrapping;
  texture.needsUpdate = true;
  return { meta, yAt: (px, pz) => sample(y, px, pz), shoreAt: (px, pz) => sample(shore, px, pz), rect, texture, dispose: () => texture.dispose() };
}

export async function loadCityGround(id: string, frame: CityFrame, baseUrl = 'city/'): Promise<CityGround> {
  const metaRes = await fetch(`${baseUrl}${id}/ground.json`);
  if (!metaRes.ok) throw new Error(`city ground ${id}: ${metaRes.status}`);
  const meta = CityGroundMetaSchema.parse(await metaRes.json());
  const planes = await fetchInflated(`${baseUrl}${id}/ground.bin`, meta.width * meta.height * 2);
  return buildCityGround(meta, planes, frame);
}

/* ------------------------------------------------------------------ */
/* The plan: what the year has laid on the ground                      */

const PLAN_W = 2048;

export interface PlanCanvas {
  texture: CanvasTexture;
  /** Red: harbours (1) and pools (½). Green: paving. Blue: burnt ground. */
  draw(state: CityState): void;
  dispose(): void;
}

type Ctx = CanvasRenderingContext2D;
function tracePath(ctx: Ctx, pts: Array<{ x: number; y: number }>, close: boolean): void {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  if (close) ctx.closePath();
}

/** Canvas pixels of a lon/lat point, and pixels per metre, over the plan. */
export function planScale(frame: CityFrame, width: number) {
  const height = Math.round((width * frame.depth) / frame.width);
  const perMetre = width / (frame.width * frame.metresPerUnit);
  const at = (p: readonly [number, number]) => {
    const q = frame.toUv(p[0], p[1]);
    return { x: q.u * width, y: q.v * height };
  };
  return { height, perMetre, at };
}

export function createPlanCanvas(frame: CityFrame): PlanCanvas {
  const { height, perMetre, at } = planScale(frame, PLAN_W);
  const canvas = document.createElement('canvas');
  canvas.width = PLAN_W;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const texture = new CanvasTexture(canvas);
  texture.flipY = false;
  texture.colorSpace = NoColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  let key = '';
  return {
    texture,
    draw(state) {
      if (state.pageKey === key) return;
      key = state.pageKey;
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, PLAN_W, height);
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = ctx.lineJoin = 'round';
      for (const f of state.features) {
        if (f.ring) {
          tracePath(ctx, f.ring.map(at), true);
          ctx.fillStyle = f.kind === 'burnt' ? '#0000ff' : '#ff0000';
          ctx.fill();
        } else if (f.path) {
          tracePath(ctx, f.path.map(at), false);
          ctx.strokeStyle = '#00ff00';
          ctx.lineWidth = 25 * perMetre;
          ctx.stroke();
        } else if (f.position && f.size) {
          const p = at(f.position);
          const [a, b] = f.size;
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(((f.bearing ?? 0) * Math.PI) / 180);
          ctx.fillStyle = f.kind === 'cistern' ? '#800000' : '#00ff00';
          ctx.beginPath();
          if (f.shape === 'ellipse') ctx.ellipse(0, 0, (a / 2) * perMetre, (b / 2) * perMetre, 0, 0, Math.PI * 2);
          else ctx.rect((-a / 2) * perMetre, (-b / 2) * perMetre, a * perMetre, b * perMetre);
          ctx.fill();
          ctx.restore();
        }
      }
      // The moat before the triple walls.
      for (const { structure, stage } of state.structures) {
        if (structure.kind !== 'land-wall' || !structure.path || !['triple', 'breached'].includes(stage.variant)) continue;
        const pts = structure.path.map(at);
        const moat = offsetWest(pts, 62 * perMetre);
        tracePath(ctx, moat, false);
        ctx.strokeStyle = '#800000';
        ctx.lineWidth = 20 * perMetre;
        ctx.lineCap = 'butt';
        ctx.stroke();
      }
      texture.needsUpdate = true;
    },
    dispose() {
      texture.dispose();
    },
  };
}

/** Shift a line sideways toward the west (the land walls face west). */
export function offsetWest<P extends { x: number; y: number }>(pts: P[], d: number): Array<{ x: number; y: number }> {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    let nx = (b.y - a.y) / l;
    let ny = -(b.x - a.x) / l;
    if (nx > 0) {
      nx = -nx;
      ny = -ny;
    }
    return { x: p.x + nx * d, y: p.y + ny * d };
  });
}

/* ------------------------------------------------------------------ */

/** Ground height and shore from the baked texture, with the plan's basins cut in. */
export const CITY_GROUND_GLSL = /* glsl */ `
uniform sampler2D uGround;   // r: height, g: shore distance in 20 m pixels
uniform sampler2D uPlan;
uniform vec4 uGroundRect;    // x, z, 1/w, 1/d
uniform vec4 uPlanRect;
vec2 groundTex(vec2 xz) { return texture(uGround, (xz - uGroundRect.xy) * uGroundRect.zw).rg; }
vec3 planTex(vec2 xz) {
  vec2 uv = (xz - uPlanRect.xy) * uPlanRect.zw;
  if (min(uv.x, uv.y) < 0.0 || max(uv.x, uv.y) > 1.0) return vec3(0.0);
  return textureLod(uPlan, uv, 0.0).rgb;
}
`;

const VERT = /* glsl */ `
precision highp float;
${CURVE_GLSL}
${CITY_GROUND_GLSL}
out vec3 vWorld;
out vec3 vBent;
void main() {
  vec2 xz = position.xz;
  float y = groundTex(xz).r * (1.0 - smoothstep(0.55, 0.95, planTex(xz).r));
  vWorld = vec3(xz.x, y, xz.y);
  vBent = vec3(xz.x, y - curveDrop(xz), xz.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(vBent, 1.0);
}
`;

const FRAG = /* glsl */ `
precision highp float;
precision highp int;
in vec3 vWorld;
in vec3 vBent;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
uniform float uPixel;
uniform float uDensity;
uniform float uYear;
uniform sampler2D uWaves;
uniform sampler2D uQuarter; // r: built-up weight, g: from-year class
${CURVE_GLSL}
${NOISE_GLSL}
${TEX_NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
${SUN_SHADOW_GLSL}
${CITY_GROUND_GLSL}
${WATER_GLSL}
vec3 plot(vec2 p) {
  vec2 ip = floor(p);
  vec2 fp = fract(p);
  float best = 9.0;
  float second = 9.0;
  vec2 id = vec2(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 o = vec2(float(i), float(j));
    vec2 h = hash22(ip + o);
    vec2 d = abs(o + h * 0.8 - fp);
    float m = max(d.x, d.y * 1.5);
    if (m < best) { second = best; best = m; id = ip + o; } else second = min(second, m);
  }
  return vec3(hash22(id * 1.7), second - best);
}
void main() {
  vec2 xz = vWorld.xz;
  vec3 toCam = uCam - vBent;
  float dist = length(toCam);
  vec3 v = toCam / dist;
  float px = dist * uPixel;
  vec3 plan = planTex(xz);
  vec2 g = groundTex(xz);
  vec3 up = normalize(vec3((xz - uCurveCenter) / uCurveRadius, 1.0).xzy);
  float shore = g.g;
  float aw = max(fwidth(shore) * 0.7, 0.01);
  if (shore < -aw) {
    // Open water: nothing of the land to work out.
    float sh = cloudShadow(vWorld) * mix(1.0, sunShadow(vWorld, vec3(0.0, 1.0, 0.0)), 0.6);
    vec3 w = waterColor(xz, v, dist, px, shore * 0.42, 1.2 - shore * 5.5, 1.0, sh, up);
    vec3 A = airTransmittance(dist, uCam.y, 0.0);
    outColor = vec4(w * A + hazeRadiance(-v) * (1.0 - A), 1.0);
    return;
  }
  float nM = tfbm(xz * 7.0 + 17.0);
  float nS = tfbm(ROT * xz * 42.0 + 5.0);
  float nT = tfbm(xz * 260.0);
  float nU = tfbm(ROT * xz * 1500.0);

  // Relief: the baked hills with finer folds and tilth over them.
  const float E = 0.0072;
  float hx = groundTex(xz + vec2(E, 0.0)).r - groundTex(xz - vec2(E, 0.0)).r;
  float hz = groundTex(xz + vec2(0.0, E)).r - groundTex(xz - vec2(0.0, E)).r;
  vec2 q = xz * 24.0;
  float n0 = tfbm(q);
  vec2 fold = vec2(tfbm(q + vec2(0.4, 0.0)), tfbm(q + vec2(0.0, 0.4))) - n0;
  vec3 n = normalize(vec3(-hx, 2.0 * E, -hz) + vec3(fold.x, 0.0, fold.y) * -0.0016 + vec3(nU - 0.5, 0.0, nT - 0.5) * 0.003);
  float steep = 1.0 - n.y;

  vec3 quarter = texture(uQuarter, clamp((xz - uPlanRect.xy) * uPlanRect.zw, 0.0, 1.0)).rgb;
  vec2 quv = (xz - uPlanRect.xy) * uPlanRect.zw;
  float inPlan = step(0.0, min(min(quv.x, quv.y), 1.0 - max(quv.x, quv.y)));
  float built = (uYear < 413.0 ? quarter.r : max(quarter.r, quarter.g)) * inPlan;
  built = max(built, quarter.b * 0.8 * inPlan);

  // Countryside of Thrace and Bithynia: pasture, scrub, ploughland, vineyards.
  vec3 grass = mix(vec3(0.112, 0.124, 0.048), vec3(0.205, 0.172, 0.088), smoothstep(0.3, 0.7, nM * 0.6 + nT * 0.4));
  vec3 col = mix(grass, vec3(0.062, 0.078, 0.030), smoothstep(0.47, 0.6, nS * 0.5 + nM * 0.25 + nT * 0.25 + steep * 1.4));
  float farm = smoothstep(0.38, 0.56, tfbm(xz * 1.9 + 3.0)) * (1.0 - smoothstep(0.012, 0.05, steep));
  if (farm > 0.0) {
    vec3 c = plot(ROT * xz * 21.0);
    vec3 crop = c.x < 0.34 ? vec3(0.345, 0.262, 0.098) : c.x < 0.6 ? vec3(0.135, 0.160, 0.044) : c.x < 0.8 ? vec3(0.245, 0.200, 0.085) : vec3(0.190, 0.128, 0.076);
    vec2 row = mat2(cos(c.y * 6.0), sin(c.y * 6.0), -sin(c.y * 6.0), cos(c.y * 6.0)) * xz;
    crop *= 0.86 + 0.22 * mix(0.5, 0.5 + 0.5 * sin(row.x * 2600.0), smoothstep(0.0009, 0.0003, px));
    crop *= 0.6 + 0.4 * smoothstep(0.0, 0.08, c.z);
    col = mix(col, crop, farm * 0.8);
  }
  // Inside the walls: trodden streets, yards, and gardens where nobody builds.
  vec3 street = mix(vec3(0.300, 0.252, 0.190), vec3(0.222, 0.186, 0.142), nS) * (0.82 + 0.36 * nT);
  vec3 garden = mix(vec3(0.120, 0.140, 0.046), vec3(0.205, 0.180, 0.082), nT * 0.6 + nM * 0.4);
  float busy = smoothstep(0.15, 0.62, uDensity + (nM - 0.5) * 0.5 + (nS - 0.5) * 0.35);
  col = mix(col, mix(garden, street, busy), smoothstep(0.2, 0.7, built));
  // Fire leaves ash.
  float ash = smoothstep(0.35, 0.8, plan.b + (nS - 0.5) * 0.9) * step(0.05, plan.b);
  col = mix(col, vec3(0.062, 0.055, 0.050) * (0.6 + 0.9 * nT), ash * 0.85);
  // Marble paving of the avenues and forums.
  float paved = smoothstep(0.3, 0.7, plan.g);
  vec2 slab = fract(xz * 420.0);
  float joint = smoothstep(0.0, 0.08, min(slab.x, slab.y)) * 0.18 + 0.82;
  col = mix(col, vec3(0.470, 0.430, 0.365) * (0.82 + 0.3 * nT) * mix(1.0, joint, smoothstep(0.0009, 0.0003, px)), paved * 0.92);
  // Bare banks on the steepest hillsides, sand along the shore.
  col = mix(col, vec3(0.330, 0.285, 0.215) * (0.7 + 0.6 * nT), smoothstep(0.10, 0.24, steep + (nS - 0.5) * 0.08) * (1.0 - paved) * 0.7);
  float shorePx = g.g + (nS - 0.5) * 0.5 + (nT - 0.5) * 0.2;
  col = mix(col, vec3(0.430, 0.365, 0.262), (1.0 - smoothstep(0.35, 1.1, shorePx)) * 0.8);
  col *= 0.84 + 0.32 * nU;

  float light = cloudShadow(vWorld) * sunShadow(vWorld, n);
  float nl = max(dot(n, uSunDir), 0.0);
  // Narrow streets see little sky.
  float open = 1.0 - 0.42 * smoothstep(0.3, 0.8, built) * smoothstep(0.2, 0.7, uDensity) * (1.0 - paved);
  vec3 amb = mix(uAmbientGround, uAmbientSky, 0.5 + 0.5 * n.y) * open;
  vec3 land = col * (uSunColor * nl * light + amb);
  // Lamplight in the streets.
  float lamps = smoothstep(0.5, 0.8, vnoise(xz * 120.0)) * smoothstep(0.3, 0.8, built) * smoothstep(0.1, 0.6, uDensity);
  land += col * vec3(1.0, 0.55, 0.22) * (lamps * 3.4 + paved * inPlan * 1.7) * uNight * uNight;

  // Water: the sea, and the plan's harbours and pools.
  float isLand = smoothstep(-aw, aw, shore);
  float pool = smoothstep(0.22, 0.36, plan.r) * isLand;
  vec3 outc = land;
  if (isLand < 0.999) {
    float metres = 1.2 + max(-shore, 0.0) * 5.5;
    outc = mix(waterColor(xz, v, dist, px, shore * 0.42, metres, 1.0, cloudShadow(vWorld) * mix(1.0, sunShadow(vWorld, vec3(0.0, 1.0, 0.0)), 0.6), up), land, isLand);
  }
  if (pool > 0.0) {
    vec3 w = waterColor(xz, v, dist, px, -9.0, 9.0, 0.35, light, up);
    outc = mix(outc, w, pool);
  }
  vec3 T = airTransmittance(dist, uCam.y, vWorld.y);
  outc = outc * T + hazeRadiance(-v) * (1.0 - T);
  outColor = vec4(outc, 1.0);
}
`;

const CAST_VERT = /* glsl */ `
precision highp float;
${CITY_GROUND_GLSL}
void main() {
  float y = groundTex(position.xz).r * (1.0 - smoothstep(0.55, 0.95, planTex(position.xz).r));
  gl_Position = projectionMatrix * viewMatrix * vec4(position.x, y - 0.0012, position.z, 1.0);
}
`;
export const CAST_ONLY_FRAG = /* glsl */ `
precision highp float;
layout(location = 0) out vec4 o;
void main() { o = vec4(1.0); }
`;

export interface CityTerrain {
  group: Group;
  casters: Group;
  /** Shared with everything standing on this ground. */
  uniforms: Record<string, IUniform>;
  setState(state: CityState): void;
  update(camera: PerspectiveCamera, viewportHeight: number, deltaSeconds: number): void;
  dispose(): void;
}

export function createCityTerrain(plan: CityPlan, frame: CityFrame, ground: CityGround, shared: Record<string, IUniform>): CityTerrain {
  const paper = createPlanCanvas(frame);
  const quarter = quarterTexture(plan, frame);
  const { rect } = ground;
  const own = {
    uGround: { value: ground.texture },
    uPlan: { value: paper.texture },
    uGroundRect: { value: new Vector4(rect.x, rect.z, 1 / rect.w, 1 / rect.d) },
    uPlanRect: { value: new Vector4(-frame.width / 2, -frame.depth / 2, 1 / frame.width, 1 / frame.depth) },
    uQuarter: { value: quarter },
    uDensity: { value: 0.3 },
    uYear: { value: 330 },
  };
  const cam = { value: new Vector3() };
  const pixel = { value: 0.001 };
  const material = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: FRAG, uniforms: { ...shared, ...own, uCam: cam, uPixel: pixel } });
  const cast = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: CAST_VERT, fragmentShader: CAST_ONLY_FRAG, uniforms: own });

  // Grid lines: every ~30 m over the city, spreading out toward the horizon.
  const lines = (half: number, lo: number, hi: number) => {
    const at: number[] = [];
    for (let p = -half; p <= half + 1e-6; p += 0.0112) at.push(p);
    for (let p = half, s = 0.0112; p < hi; ) at.push((p += s *= 1.07));
    for (let p = -half, s = 0.0112; p > lo; ) at.unshift((p -= s *= 1.07));
    return at;
  };
  const xs = lines(frame.width / 2, rect.x - 3, rect.x + rect.w + 3);
  const zs = lines(frame.depth / 2, rect.z - 3, rect.z + rect.d + 3);
  const group = new Group();
  const casters = new Group();
  const tiles: Array<{ mesh: Mesh; ball: Sphere }> = [];
  const STEP = 48;
  for (let j = 0; j + 1 < zs.length; j += STEP) {
    for (let i = 0; i + 1 < xs.length; i += STEP) {
      const ix = xs.slice(i, i + STEP + 1);
      const iz = zs.slice(j, j + STEP + 1);
      const pos = new Float32Array(ix.length * iz.length * 3);
      iz.forEach((pz, b) => ix.forEach((px_, a) => pos.set([px_, 0, pz], (b * ix.length + a) * 3)));
      const idx: number[] = [];
      for (let b = 0; b + 1 < iz.length; b++) {
        for (let a = 0; a + 1 < ix.length; a++) {
          const k = b * ix.length + a;
          idx.push(k, k + ix.length, k + 1, k + 1, k + ix.length, k + ix.length + 1);
        }
      }
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(pos, 3));
      g.setIndex(idx);
      const mesh = new Mesh(g, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 10; // behind the buildings that hide it
      const cx = (ix[0] + ix[ix.length - 1]) / 2;
      const cz = (iz[0] + iz[iz.length - 1]) / 2;
      const r = Math.hypot(ix[ix.length - 1] - ix[0], iz[iz.length - 1] - iz[0]) / 2 + 0.1;
      tiles.push({ mesh, ball: new Sphere(new Vector3(cx, 0, cz), r) });
      group.add(mesh);
      if (Math.abs(cx) < frame.width / 2 + 0.4 && Math.abs(cz) < frame.depth / 2 + 0.4) {
        const c = new Mesh(g, cast);
        c.frustumCulled = false;
        casters.add(c);
      }
    }
  }
  const frustum = new Frustum();
  const m = new Matrix4();
  let density = own.uDensity.value;
  let first = true;

  return {
    group,
    casters,
    uniforms: own,
    setState(state) {
      paper.draw(state);
      density = sampleKeyframes(plan.density, state.year);
      own.uYear.value = state.year;
      if (first) own.uDensity.value = density;
      first = false;
    },
    update(camera, viewportHeight, dt) {
      own.uDensity.value += (density - own.uDensity.value) * Math.min(1, dt * 1.8);
      cam.value.copy(camera.position);
      pixel.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / viewportHeight;
      frustum.setFromProjectionMatrix(m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const c = curvatureUniforms.uCurveCenter.value;
      const k = 1 / (2 * curvatureUniforms.uCurveRadius.value);
      for (const t of tiles) {
        const o = t.ball.center;
        o.y = -((o.x - c.x) ** 2 + (o.z - c.y) ** 2) * k;
        t.mesh.visible = frustum.intersectsSphere(t.ball);
      }
    },
    dispose() {
      for (const t of tiles) t.mesh.geometry.dispose();
      material.dispose();
      cast.dispose();
      paper.dispose();
      quarter.dispose();
    },
  };
}

/** Built-up areas, softened: red = Constantine's city, green = Theodosius', blue = suburbs. */
function quarterTexture(plan: CityPlan, frame: CityFrame): CanvasTexture {
  const width = 512;
  const { height, at } = planScale(frame, width);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = 'lighter';
  ctx.filter = 'blur(2px)';
  for (const a of plan.urbanAreas) {
    tracePath(ctx, a.ring.map((p) => at(p)), true);
    ctx.fillStyle = a.to !== undefined ? '#ff0000' : a.from > 330 ? '#00ff00' : '#0000ff';
    ctx.fill();
  }
  const tex = new CanvasTexture(canvas);
  tex.flipY = false;
  tex.colorSpace = NoColorSpace;
  tex.minFilter = tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}
