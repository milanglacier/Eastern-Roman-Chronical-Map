/**
 * Houses, gardens and countryside trees. The built-up areas are divided into
 * quarters whose streets follow the nearest avenue or the lie of the land;
 * lots line the streets back to back. Every lot knows how early it is built
 * on: as the city's density rises and falls with the year, houses stand or
 * give way to gardens, all in the vertex shader.
 */
import {
  BufferAttribute,
  BufferGeometry,
  Frustum,
  GLSL3,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix4,
  Mesh,
  ShaderMaterial,
  Sphere,
  Vector3,
  type IUniform,
  type PerspectiveCamera,
} from 'three';
import type { CityPlan } from '../../../data/schema';
import type { CityFrame } from '../../../lib/cityFrame';
import { hashStringSeed, mulberry32 } from '../../../lib/prng';
import { curvatureUniforms } from '../curvature';
import { CURVE_GLSL } from '../gpu/glsl';
import type { Pacer } from '../pace';
import { CITY_BUILT_FRAG, M } from './mason';
import { CAST_ONLY_FRAG, planScale, type CityGround } from './terrain';

/** Houses are half as large again as life: a street must read from the air. */
const BIG = 1.35;

export type LotKind = 'house' | 'tenement' | 'crown' | 'cypress';
export interface Lot {
  kind: LotKind;
  x: number;
  y: number;
  z: number;
  turn: number;
  /** Metres: along the street, high, deep. */
  size: [number, number, number];
  seed: number;
  from: number;
  /** Built on once the density passes this. */
  rank: number;
  /** 0 = stands with the density, 1 = and burns in 1203, 2 = a tree where no house stands, 3 = always. */
  rule: number;
}

/** Raster of where nobody may build (roads, walls, harbours, monuments). */
function keepOut(plan: CityPlan, frame: CityFrame): (x: number, z: number) => { blocked: boolean; burnt: boolean } {
  const W = 2048;
  const { height: H, perMetre, at } = planScale(frame, W);
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineJoin = ctx.lineCap = 'round';
  const path = (pts: ReadonlyArray<readonly [number, number]>, metres: number) => {
    ctx.beginPath();
    pts.map(at).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.strokeStyle = '#f00';
    ctx.lineWidth = metres * perMetre;
    ctx.stroke();
  };
  const disc = (p: readonly [number, number], metres: number) => {
    const c = at(p);
    ctx.fillStyle = '#f00';
    ctx.beginPath();
    ctx.arc(c.x, c.y, metres * perMetre, 0, Math.PI * 2);
    ctx.fill();
  };
  for (const f of plan.features) {
    if (f.ring) {
      ctx.beginPath();
      f.ring.map(at).forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      ctx.fillStyle = f.kind === 'burnt' ? '#00f' : '#f00';
      ctx.fill();
    } else if (f.path) path(f.path, 40);
    else if (f.position && f.size) {
      const c = at(f.position);
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(((f.bearing ?? 0) * Math.PI) / 180);
      ctx.fillStyle = '#f00';
      const [a, b] = [f.size[0] + 40, f.size[1] + 40].map((v) => v * perMetre);
      ctx.fillRect(-a / 2, -b / 2, a, b);
      ctx.restore();
    }
  }
  const RADIUS: Record<string, number> = { 'great-church': 128, church: 58, palace: 150, forum: 92, column: 24, gate: 44, tower: 30 };
  for (const s of plan.structures) {
    if (s.path) path(s.path, s.id === 'theodosian-walls' ? 190 : s.kind === 'land-wall' ? 46 : 34);
    if (!s.position) continue;
    if (s.kind === 'hippodrome') {
      // Its long axis, as built in landmarks.ts.
      const c = frame.toPage(...s.position);
      const l = frame.units(225);
      const a = frame.fromPage(c.x - Math.cos(0.86) * l, c.z + Math.sin(0.86) * l);
      const b = frame.fromPage(c.x + Math.cos(0.86) * l, c.z - Math.sin(0.86) * l);
      path([[a.lon, a.lat], [b.lon, b.lat]], 165);
    } else {
      const big = s.id === 'holy-apostles' ? 1.8 : s.id === 'st-polyeuctus' || s.id === 'pantokrator' ? 1.35 : 1;
      disc(s.position, (RADIUS[s.kind] ?? 40) * big);
    }
  }
  const px = ctx.getImageData(0, 0, W, H).data;
  return (x, z) => {
    const u = Math.round((x / frame.width + 0.5) * W);
    const v = Math.round((z / frame.depth + 0.5) * H);
    if (u < 0 || v < 0 || u >= W || v >= H) return { blocked: false, burnt: false };
    const i = (v * W + u) * 4;
    return { blocked: px[i] > 100, burnt: px[i + 2] > 100 };
  };
}

const inside = (x: number, z: number, ring: ReadonlyArray<{ x: number; z: number }>) => {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) hit = !hit;
  }
  return hit;
};

export async function layLots(plan: CityPlan, frame: CityFrame, ground: CityGround, pace: Pacer): Promise<Lot[]> {
  const rnd = mulberry32(hashStringSeed(`${plan.id}-lots`));
  const no = keepOut(plan, frame);
  await pace.rest();
  const u = frame.units(1);
  const lots: Lot[] = [];
  const avenues = plan.features.filter((f) => f.path).map((f) => f.path!.map((p) => frame.toPage(p[0], p[1])));
  /** Bearing of the nearest avenue within reach, else along the contour. */
  const lie = (x: number, z: number): number => {
    let best = 620 * u;
    let turn: number | null = null;
    for (const a of avenues) {
      for (let i = 0; i + 1 < a.length; i++) {
        const dx = a[i + 1].x - a[i].x;
        const dz = a[i + 1].z - a[i].z;
        const t = Math.min(1, Math.max(0, ((x - a[i].x) * dx + (z - a[i].z) * dz) / (dx * dx + dz * dz)));
        const d = Math.hypot(a[i].x + dx * t - x, a[i].z + dz * t - z);
        if (d < best) {
          best = d;
          turn = Math.atan2(dz, dx);
        }
      }
    }
    if (turn !== null) return turn + (rnd() - 0.5) * 0.12;
    const e = 90 * u;
    const gx = ground.yAt(x + e, z) - ground.yAt(x - e, z);
    const gz = ground.yAt(x, z + e) - ground.yAt(x, z - e);
    return Math.hypot(gx, gz) < 1e-6 ? rnd() * 3 : Math.atan2(gx, -gz) + (rnd() - 0.5) * 0.3;
  };
  const heart = frame.toPage(28.9745, 41.0085);

  const width = 14.5 * BIG;
  const depth = 13 * BIG;
  const lane = 6.5 * BIG;
  const areas = plan.urbanAreas.map((a) => ({ ...a, pts: a.ring.map((p) => frame.toPage(p[0], p[1])) }));
  const old = areas.find((a) => a.to !== undefined);
  for (const area of areas) {
    if (area === old) continue; // it lies inside the later city
    const xs = area.pts.map((p) => p.x);
    const zs = area.pts.map((p) => p.z);
    const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
    // Quarters: jittered seeds, each lot belongs to the nearest.
    const Q = 360 * u;
    const seeds: Array<{ x: number; z: number; turn: number }> = [];
    for (let z = z0 - Q; z < z1 + Q; z += Q) for (let x = x0 - Q; x < x1 + Q; x += Q) {
      const sx = x + (rnd() - 0.5) * Q * 0.7;
      const sz = z + (rnd() - 0.5) * Q * 0.7;
      seeds.push({ x: sx, z: sz, turn: lie(sx, sz) });
    }
    for (const q of seeds) {
      if (pace.due) await pace.rest();
      const close = seeds.filter((o) => o !== q && Math.hypot(o.x - q.x, o.z - q.z) < Q * 2.4);
      const c = Math.cos(q.turn);
      const s = Math.sin(q.turn);
      const reach = Math.ceil((Q * 0.95) / (width * u));
      const rows = Math.ceil((Q * 0.95) / ((depth + lane / 2) * u));
      for (let j = -rows; j <= rows; j++) {
        // Two rows back to back, then a lane.
        const v = (j * depth + Math.floor((j + 200) / 2) * lane - 100 * lane) * u;
        for (let i = -reach; i <= reach; i++) {
          const block = Math.floor((i + 700) / 7);
          const a = (i * width + (block - 100) * lane * 0.9) * u;
          const x = q.x + c * a - s * v;
          const z = q.z + s * a + c * v;
          const roll = [rnd(), rnd(), rnd(), rnd(), rnd()];
          if (x < x0 || x > x1 || z < z0 || z > z1) continue;
          const d = (x - q.x) ** 2 + (z - q.z) ** 2;
          if (close.some((o) => (x - o.x) ** 2 + (z - o.z) ** 2 < d)) continue;
          if (!inside(x, z, area.pts)) continue;
          if (ground.shoreAt(x, z) < 42) continue;
          const spot = no(x, z);
          if (spot.blocked) continue;
          const late = old ? !inside(x, z, old.pts) : false;
          const far = Math.hypot(x - heart.x, z - heart.z);
          // The old heart fills first and empties last.
          const rank = Math.min(0.97, (0.05 + roll[0] * 0.66 + Math.min(0.42, far * 0.13)) / area.weight ** 0.7);
          const y = ground.yAt(x, z);
          const seed = Math.floor(roll[1] * 997);
          const central = Math.max(0, 1 - far / 0.9);
          const tall = roll[2] < 0.12 + central * 0.3;
          const storeys = tall ? 3 + Math.floor(roll[3] * 2.2) : 1 + Math.floor(roll[3] * 2.3);
          lots.push({
            kind: tall && roll[4] < 0.5 ? 'tenement' : 'house',
            x,
            y,
            z,
            turn: q.turn + (roll[4] < 0.32 ? Math.PI / 2 : 0),
            size: [width * (0.80 + roll[3] * 0.17), (2.2 + storeys * 3.3) * BIG, depth * (0.74 + roll[4] * 0.22)],
            seed,
            from: late && area.id === 'city-theodosius' ? 413 : 330,
            rank,
            rule: spot.burnt ? 1 : 0,
          });
          if (roll[2] > 0.42) {
            lots.push({
              kind: roll[4] < 0.3 ? 'cypress' : 'crown',
              x: x + (roll[3] - 0.5) * width * 0.5 * u,
              y,
              z: z + (roll[0] - 0.5) * depth * 0.4 * u,
              turn: roll[1] * 6,
              size: roll[4] < 0.3 ? [4.4, 17 + roll[1] * 6, 4.4] : [9 + roll[1] * 5, 8 + roll[3] * 4, 9 + roll[1] * 5],
              seed,
              from: 330,
              rank: late && area.id === 'city-theodosius' ? rank : rank,
              rule: 2,
            });
          }
        }
      }
    }
  }

  // Woods and orchards of the country around.
  const wave = (x: number, z: number) => Math.sin(x * 5.1 + 1.3) * Math.cos(z * 4.3 - 0.6) + 0.6 * Math.sin(x * 11.7 - z * 9.1);
  for (let k = 0; k < 90000 && lots.length < 120000; k++) {
    const x = (rnd() - 0.5) * frame.width * 1.25;
    const z = (rnd() - 0.5) * frame.depth * 1.2;
    const r = [rnd(), rnd(), rnd(), rnd()];
    if (r[0] > 0.10 + 0.62 * Math.max(0, wave(x, z)) ** 1.4) continue;
    if (ground.shoreAt(x, z) < 45 || areas.some((a) => inside(x, z, a.pts)) || no(x, z).blocked) continue;
    lots.push({
      kind: r[1] < 0.22 ? 'cypress' : 'crown',
      x,
      y: ground.yAt(x, z),
      z,
      turn: r[2] * 6,
      size: r[1] < 0.22 ? [5, 18 + r[2] * 8, 5] : [12 + r[2] * 8, 10 + r[3] * 6, 12 + r[3] * 8],
      seed: Math.floor(r[2] * 997),
      from: 330,
      rank: 0,
      rule: 3,
    });
  }
  return lots;
}

/** A house as few corners as it can have: walls without floor or ceiling, a gabled or hipped roof. */
function lean(hipped: boolean): BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const part: number[] = [];
  const index: number[] = [];
  const face = (c: number[][], n: number[], p: number) => {
    const o = pos.length / 3;
    for (const v of c) {
      pos.push(...v);
      nor.push(...n);
      part.push(p);
    }
    for (let i = 1; i + 1 < c.length; i++) index.push(o, o + i, o + i + 1);
  };
  const eave = 0.64;
  const w = 0.5;
  face([[-w, 0, w], [w, 0, w], [w, eave, w], [-w, eave, w]], [0, 0, 1], M.plaster);
  face([[w, 0, -w], [-w, 0, -w], [-w, eave, -w], [w, eave, -w]], [0, 0, -1], M.plaster);
  face(hipped ? [[w, 0, w], [w, 0, -w], [w, eave, -w], [w, eave, w]] : [[w, 0, w], [w, 0, -w], [w, eave, -w], [w, 0.98, 0], [w, eave, w]], [1, 0, 0], M.plaster);
  face(hipped ? [[-w, 0, -w], [-w, 0, w], [-w, eave, w], [-w, eave, -w]] : [[-w, 0, -w], [-w, 0, w], [-w, eave, w], [-w, 0.98, 0], [-w, eave, -w]], [-1, 0, 0], M.plaster);
  const e = 0.57;
  const y = 0.6;
  const r = hipped ? 0.2 : e;
  const k = Math.hypot(0.4, e);
  face([[-e, y, e], [e, y, e], [r, 1, 0], [-r, 1, 0]], [0, e / k, 0.4 / k], M.tile);
  face([[e, y, -e], [-e, y, -e], [-r, 1, 0], [r, 1, 0]], [0, e / k, -0.4 / k], M.tile);
  if (hipped) {
    face([[e, y, e], [e, y, -e], [r, 1, 0]], [0.73, 0.68, 0], M.tile);
    face([[-e, y, -e], [-e, y, e], [-r, 1, 0]], [-0.73, 0.68, 0], M.tile);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  g.setAttribute('aPart', new BufferAttribute(new Float32Array(part), 1));
  g.setIndex(index);
  return g;
}

/** A leafy crown, or a slim cypress: rings of corners, shared between facets. */
function tree(kind: 'crown' | 'cypress'): BufferGeometry {
  const sides = kind === 'crown' ? 7 : 5;
  const rings = kind === 'crown' ? [[0.14, 0.24], [0.45, 0.38], [0.5, 0.62], [0.35, 0.87], [0.04, 1]] : [[0.14, 0], [0.48, 0.2], [0.34, 0.62], [0.02, 1]];
  const pos: number[] = [];
  const nor: number[] = [];
  const index: number[] = [];
  rings.forEach(([radius, y], r) => {
    for (let i = 0; i < sides; i++) {
      const a = ((i + r * 0.5) / sides) * Math.PI * 2;
      const wob = kind === 'crown' ? 1 + 0.2 * Math.sin(i * 2.7 + r * 5.1) : 1;
      const p = [Math.cos(a) * radius * wob, y + (kind === 'crown' && r > 0 && r < 4 ? 0.05 * Math.sin(i * 4.1 + r) : 0), Math.sin(a) * radius * wob];
      const n = [p[0], kind === 'crown' ? p[1] - 0.45 : 0.16, p[2]];
      const l = Math.hypot(...n) || 1;
      pos.push(...p);
      nor.push(n[0] / l, n[1] / l, n[2] / l);
      if (r + 1 < rings.length) {
        const j = r * sides + i;
        const k = r * sides + ((i + 1) % sides);
        index.push(j, j + sides, k, k, j + sides, k + sides);
      }
    }
  });
  const leaves = pos.length / 3;
  if (kind === 'crown') {
    // A trunk under it.
    for (let i = 0; i < 6; i++) {
      const a = ((i >> 1) / 3) * Math.PI * 2;
      pos.push(Math.cos(a) * 0.05, i % 2 ? 0.42 : 0, Math.sin(a) * 0.05);
      nor.push(Math.cos(a), 0, Math.sin(a));
      const [p, q] = [leaves + i, leaves + ((i + 2) % 6)];
      if (i % 2 === 0) index.push(p, p + 1, q, q, p + 1, q + 1);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nor), 3));
  g.setAttribute('aPart', new BufferAttribute(Float32Array.from({ length: pos.length / 3 }, (_, i) => (i < leaves ? M.leaf : M.wood)), 1));
  g.setIndex(index);
  return g;
}

const VERT = /* glsl */ `
precision highp float;
in float aPart;
in vec4 iPlace;   // x, y, z, turn
in vec4 iSize;    // metres along, up, deep; seed
in vec4 iLife;    // from-year, rank, rule, unused
uniform float uYear;
uniform float uDensity;
uniform float uUnit;
#ifndef CAST
${CURVE_GLSL}
out vec3 vN;
out vec3 vWorld;
out vec3 vBent;
out vec3 vInfo;
#endif
void main() {
  float want = uDensity;
  if (iLife.z > 0.5 && iLife.z < 1.5 && uYear > 1202.5 && uYear < 1260.5) want *= 0.18;
  float stands = clamp((want - iLife.y) * 30.0 + 0.5, 0.0, 1.0) * step(iLife.x, uYear + 0.5);
  if (iLife.z > 1.5) stands = iLife.z > 2.5 ? 1.0 : 1.0 - stands;
  if (stands <= 0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float c = cos(iPlace.w);
  float s = sin(iPlace.w);
  vec3 p = position * iSize.xyz * vec3(1.0, stands, 1.0) * uUnit;
  // Walls go down past the slope of the ground.
  float h = p.y / uUnit;
  if (position.y < 0.001) p.y -= 5.0 * uUnit;
  vec3 w = vec3(iPlace.x + c * p.x - s * p.z, iPlace.y + p.y, iPlace.z + s * p.x + c * p.z);
  #ifndef CAST
    vec3 n = normal / iSize.xyz;
    vN = normalize(vec3(c * n.x - s * n.z, n.y, s * n.x + c * n.z));
    vWorld = w;
    vInfo = vec3(aPart, iSize.w, h);
    w.y -= curveDrop(w.xz);
    vBent = w;
  #endif
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}
`;

export interface Houses {
  group: Group;
  casters: Group;
  count: number;
  update(camera: PerspectiveCamera): void;
  dispose(): void;
}

/** `life` holds the uYear and uDensity the lots follow. */
export function createHouses(lots: readonly Lot[], frame: CityFrame, shared: Record<string, IUniform>, life: { uYear: IUniform; uDensity: IUniform }): Houses {
  const own = { ...life, uUnit: { value: frame.units(1) } };
  const material = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CITY_BUILT_FRAG, uniforms: { ...shared, ...own }, side: 2 });
  const cast = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CAST_ONLY_FRAG, uniforms: own, defines: { CAST: '' }, side: 2 });
  const leafy = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CITY_BUILT_FRAG, uniforms: { ...shared, ...own }, defines: { LEAF: '' }, side: 2 });
  const shapes: Record<LotKind, BufferGeometry> = { house: lean(false), tenement: lean(true), crown: tree('crown'), cypress: tree('cypress') };
  const CELL = 0.42;
  const cells = new Map<string, Lot[]>();
  for (const l of lots) {
    const key = `${l.kind}|${Math.floor(l.x / CELL)}|${Math.floor(l.z / CELL)}`;
    const list = cells.get(key);
    if (list) list.push(l);
    else cells.set(key, [l]);
  }
  const group = new Group();
  const casters = new Group();
  const chunks: Array<{ mesh: Mesh; ball: Sphere; y: number; tree: boolean }> = [];
  for (const [key, list] of cells) {
    const kind = key.split('|')[0] as LotKind;
    const g = new InstancedBufferGeometry();
    for (const n of ['position', 'normal', 'aPart']) g.setAttribute(n, shapes[kind].getAttribute(n));
    g.setIndex(shapes[kind].index);
    const place = new Float32Array(list.length * 4);
    const size = new Float32Array(list.length * 4);
    const when = new Float32Array(list.length * 4);
    let cx = 0;
    let cy = 0;
    let cz = 0;
    list.forEach((l, i) => {
      place.set([l.x, l.y, l.z, l.turn], i * 4);
      size.set([...l.size, l.seed], i * 4);
      when.set([l.from, l.rank, l.rule, 0], i * 4);
      cx += l.x / list.length;
      cy += l.y / list.length;
      cz += l.z / list.length;
    });
    g.setAttribute('iPlace', new InstancedBufferAttribute(place, 4));
    g.setAttribute('iSize', new InstancedBufferAttribute(size, 4));
    g.setAttribute('iLife', new InstancedBufferAttribute(when, 4));
    g.instanceCount = list.length;
    const isTree = kind === 'crown' || kind === 'cypress';
    const mesh = new Mesh(g, isTree ? leafy : material);
    const shadow = new Mesh(g, cast);
    mesh.frustumCulled = shadow.frustumCulled = false;
    group.add(mesh);
    casters.add(shadow);
    chunks.push({ mesh, ball: new Sphere(new Vector3(cx, cy, cz), CELL * 0.85), y: cy, tree: isTree });
  }
  const frustum = new Frustum();
  const m = new Matrix4();
  return {
    group,
    casters,
    count: lots.length,
    update(camera) {
      frustum.setFromProjectionMatrix(m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const c = curvatureUniforms.uCurveCenter.value;
      const k = 1 / (2 * curvatureUniforms.uCurveRadius.value);
      for (const t of chunks) {
        const o = t.ball.center;
        o.y = t.y - ((o.x - c.x) ** 2 + (o.z - c.y) ** 2) * k;
        t.mesh.visible = frustum.intersectsSphere(t.ball) && (!t.tree || o.distanceTo(camera.position) < 3.1);
      }
    },
    dispose() {
      for (const t of chunks) t.mesh.geometry.dispose();
      for (const g of Object.values(shapes)) g.dispose();
      material.dispose();
      leafy.dispose();
      cast.dispose();
    },
  };
}
