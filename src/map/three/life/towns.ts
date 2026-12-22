/**
 * The towns of the map as small 3D settlements. Each is laid out once from its
 * record in cities.json: a street grid turned to suit the coast, tiled houses
 * thinning toward the edge, a wall that gives way to the shore, churches, and
 * the monument the data names. Buildings stand on the relief in the vertex
 * shader and throw projected shadows; at night their windows are lit.
 */
import {
  CustomBlending,
  EqualStencilFunc,
  Frustum,
  GLSL3,
  Group,
  IncrementStencilOp,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix4,
  Mesh,
  ShaderMaterial,
  Sphere,
  Vector3,
  ZeroFactor,
  SrcColorFactor,
  type BufferGeometry,
  type IUniform,
  type PerspectiveCamera,
} from 'three';
import { cityPlans } from '../../../data';
import type { City, TownLandmark } from '../../../data/schema';
import { hashStringSeed, mulberry32 } from '../../../lib/prng';
import { curvatureUniforms } from '../curvature';
import type { WorldFields } from '../earth/fields';
import { GROUND_GLSL } from '../earth/ground';
import type { TerrainSynth } from '../earth/synth';
import { groundToLonLat, lonLatToGround } from '../geo';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL } from '../gpu/glsl';
import { church, citadel, colosseum, curtain, house, pharos, rotunda, temple, tenement, theatre, tower } from './parts';

/** Where a town stands and how far it spreads (also clears and paves the ground). */
export interface TownSite {
  id: string;
  x: number;
  z: number;
  radius: number;
  seed: number;
}

export function townSites(cities: readonly City[]): TownSite[] {
  return cities.map((c) => {
    const g = lonLatToGround(c.lonlat[0], c.lonlat[1]);
    return { id: c.id, x: g.x, z: g.z, radius: cityPlans.has(c.id) ? 0.34 : c.rank === 1 ? 0.25 : 0.145, seed: hashStringSeed(c.id) % 1000 };
  });
}

/** Lit surfaces shared by everything built: walls, tiles, stone, domes, sails. */
export const BUILT_FRAG = /* glsl */ `
precision highp float;
in vec3 vN;
in vec3 vBent;
in vec3 vLocal;
in vec4 vInfo;   // part, seed, flat height, height above the ground
in float vSun;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
${NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
void main() {
  vec3 n = normalize(vN);
  vec3 toCam = uCam - vBent;
  vec3 v = normalize(toCam);
  if (dot(n, v) < 0.0) n = -n;
  float part = floor(vInfo.x + 0.5);
  float seed = vInfo.y;
  float s1 = hash12(vec2(seed, 3.7));
  float s2 = hash12(vec2(seed, 9.1));
  float px = length(toCam) * 0.0007;
  vec3 alb;
  float glow = 0.0;
  float gloss = 0.0;
  if (part < 0.5) {
    alb = mix(vec3(0.52, 0.45, 0.35), vec3(0.62, 0.57, 0.48), s1);
    alb = mix(alb, vec3(0.50, 0.32, 0.22), step(0.84, s2));
    // Windows: one row per storey; a dark opening by day, a lamp by night.
    vec2 q = vec2(abs(n.x) > abs(n.z) ? vLocal.z : vLocal.x, vLocal.y) / vec2(0.0034, 0.0042);
    vec2 c = floor(q);
    vec2 f = fract(q);
    float open = step(0.32, f.x) * step(f.x, 0.62) * step(0.34, f.y) * step(f.y, 0.74) * step(abs(n.y), 0.5);
    float sharp = 1.0 - smoothstep(0.0008, 0.0028, px);
    alb *= 1.0 - 0.72 * mix(0.13, open, sharp);
    float lit = step(0.52, hash12(c + seed * 7.0));
    glow = mix(0.12 * step(0.35, s2), open * lit, sharp) * uNight;
  } else if (part < 1.5) {
    alb = mix(vec3(0.34, 0.155, 0.085), vec3(0.42, 0.235, 0.135), s1);
    alb = mix(alb, vec3(0.27, 0.165, 0.115), s2 * 0.6);
    float rows = 0.5 + 0.5 * sin(vLocal.y * 5200.0);
    alb *= mix(1.0, 0.8 + 0.3 * rows, 1.0 - smoothstep(0.0004, 0.0014, px));
  } else if (part < 2.5) {
    alb = mix(vec3(0.40, 0.355, 0.285), vec3(0.50, 0.455, 0.375), s1);
    // Courses of brick through the stone.
    float band = smoothstep(0.62, 0.7, fract(vLocal.y * 210.0));
    alb = mix(alb, vec3(0.40, 0.215, 0.140), band * 0.55 * (1.0 - smoothstep(0.001, 0.003, px)));
  } else if (part < 3.5) {
    alb = vec3(0.255, 0.285, 0.300);
    gloss = 0.30;
  } else if (part < 4.5) {
    alb = vec3(0.95, 0.66, 0.22);
    gloss = 1.0;
  } else if (part < 5.5) {
    alb = mix(vec3(0.74, 0.68, 0.55), vec3(0.60, 0.24, 0.16), step(0.7, s1));
  } else {
    alb = vec3(0.155, 0.095, 0.055);
  }
  float light = vSun * cloudShadow(vec3(vBent.x, vInfo.z, vBent.z));
  float nl = max(dot(n, uSunDir), 0.0);
  if (part > 4.5 && part < 5.5) nl = nl * 0.7 + 0.35; // cloth lets light through
  float foot = 0.55 + 0.45 * smoothstep(0.0, 0.011, vInfo.w);
  vec3 amb = mix(uAmbientGround, uAmbientSky, 0.5 + 0.5 * n.y);
  vec3 c = alb * (uSunColor * nl * light + amb * foot);
  // Light thrown back up from the sunny street.
  c += alb * vec3(0.42, 0.34, 0.25) * uSunColor * uSunDir.y * 0.18 * (1.0 - abs(n.y)) * light;
  if (gloss > 0.0) {
    vec3 h = normalize(v + uSunDir);
    c += uSunColor * light * gloss * pow(max(dot(n, h), 0.0), 60.0) * 1.4;
    c += skyFromGround(reflect(-v, n) * vec3(1.0, 0.0, 1.0) + vec3(0.0, max(reflect(-v, n).y, 0.05), 0.0)) * gloss * 0.22;
  }
  c += vec3(1.0, 0.52, 0.18) * glow * 2.6;
  outColor = vec4(applyAir(c, uCam, vBent, vInfo.z), 1.0);
}
`;

const VERT = /* glsl */ `
precision highp float;
precision highp int;
in float aPart;
in vec4 iPlace;  // x, z, turn, seed
in vec4 iSize;   // length, height, depth, footing
${CURVE_GLSL}
${GROUND_GLSL}
uniform sampler2D uMacroShadow;
uniform float uGrow;
#ifdef CAST
uniform vec3 uSunDir;
#else
out vec3 vN;
out vec3 vBent;
out vec3 vLocal;
out vec4 vInfo;
out float vSun;
#endif
void main() {
  float c = cos(iPlace.z);
  float s = sin(iPlace.z);
  vec3 p = position * iSize.xyz * vec3(1.0, uGrow, 1.0);
  vec2 at = iPlace.xy + vec2(c * p.x + s * p.z, -s * p.x + c * p.z);
  float ground = groundHeight(iPlace.xy, 0.004);
  float y = ground + iSize.w + p.y;
  #ifdef CAST
    // The building laid flat along the sunlight, draped on the ground.
    float up = max(p.y + iSize.w, 0.0);
    at -= uSunDir.xz / max(uSunDir.y, 0.16) * up;
    float g = groundHeight(at, 0.004);
    vec3 bent = vec3(at.x, max(g, 0.0012) + 0.0009 - curveDrop(at), at.y);
  #else
    vec3 m = normal / iSize.xyz;
    vN = normalize(vec3(c * m.x + s * m.z, m.y, -s * m.x + c * m.z));
    vLocal = p;
    vInfo = vec4(aPart, iPlace.w, y, max(p.y, 0.0));
    vSun = textureLod(uMacroShadow, iPlace.xy / WORLD, 0.0).r;
    vec3 bent = vec3(at.x, y - curveDrop(at), at.y);
    vBent = bent;
  #endif
  gl_Position = projectionMatrix * viewMatrix * vec4(bent, 1.0);
}
`;

const CAST_FRAG = /* glsl */ `
precision highp float;
uniform float uShade;
layout(location = 0) out vec4 outColor;
void main() { outColor = vec4(vec3(1.0 - uShade) * vec3(0.94, 0.97, 1.08), 1.0); }
`;

/**
 * Projected shadow: multiplies the ground, and the stencil lets each pixel be
 * darkened only once however many roofs overlap.
 */
export function castMaterial(vertexShader: string, uniforms: Record<string, IUniform>): ShaderMaterial {
  return new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader,
    fragmentShader: CAST_FRAG,
    uniforms,
    defines: { CAST: '' },
    transparent: true,
    depthWrite: false,
    blending: CustomBlending,
    blendSrc: ZeroFactor,
    blendDst: SrcColorFactor,
    stencilWrite: true,
    stencilRef: 0,
    stencilFunc: EqualStencilFunc,
    stencilZPass: IncrementStencilOp,
    side: 2,
  });
}

type Kind = 'house' | 'tenement' | 'church' | 'curtain' | 'tower' | TownLandmark;
interface Item {
  x: number;
  z: number;
  turn: number;
  seed: number;
  size: [number, number, number];
  foot?: number;
}

/** Lay out one town. Pure: positions only, tested against the coast by `dry`. */
export function layoutTown(city: City, site: TownSite, dry: (x: number, z: number) => boolean, heightAt: (x: number, z: number) => number): Map<Kind, Item[]> {
  const rnd = mulberry32(hashStringSeed(city.id));
  const out = new Map<Kind, Item[]>();
  const put = (k: Kind, item: Item) => {
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  };
  const R = site.radius;
  // A coarse shoreline can leave the record's point in the water: start from the nearest dry ground.
  search: for (let r = 0; r < R; r += R * 0.05) {
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const x = site.x + Math.cos(a) * r;
      const z = site.z + Math.sin(a) * r;
      if (dry(x, z) && dry(x + 0.02, z) && dry(x - 0.02, z) && dry(x, z + 0.02) && dry(x, z - 0.02)) {
        site = { ...site, x, z };
        break search;
      }
    }
  }
  // Turn the grid to the shore: along the direction with the most sea.
  let sx = 0;
  let sz = 0;
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    if (!dry(site.x + Math.cos(a) * R, site.z + Math.sin(a) * R)) {
      sx += Math.cos(a);
      sz += Math.sin(a);
    }
  }
  const turn = Math.hypot(sx, sz) > 1 ? -Math.atan2(sz, sx) : rnd() * Math.PI;
  const c = Math.cos(turn);
  const s = Math.sin(turn);
  const at = (u: number, v: number) => ({ x: site.x + c * u + s * v, z: site.z - s * u + c * v });
  const free = (u: number, v: number, m: number) => {
    const p = at(u, v);
    return dry(p.x, p.z) && dry(p.x + m, p.z) && dry(p.x - m, p.z) && dry(p.x, p.z + m) && dry(p.x, p.z - m);
  };
  const inland = (list: Array<[number, number]>, m: number) => list.find(([u, v]) => free(u, v, m)) ?? null;
  const taken: Array<{ u: number; v: number; r: number }> = [];

  // The wall: a rounded circuit, drawn in where the sea is.
  const N = Math.round((Math.PI * 2 * R * 0.74) / 0.026);
  const ring: Array<{ u: number; v: number; sea: boolean }> = [];
  const p1 = rnd() * 6;
  const p2 = rnd() * 6;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    const want = R * 0.74 * (1 + 0.1 * Math.sin(a * 2 + p1) + 0.07 * Math.sin(a * 3 + p2));
    // Outward from the middle, so the circuit never jumps across a strait or a river.
    let r = R * 0.06;
    while (r < want && free(Math.cos(a) * (r + R * 0.02), Math.sin(a) * (r + R * 0.02), 0.006)) r += R * 0.02;
    r = Math.min(r, want);
    ring.push({ u: Math.cos(a) * r, v: Math.sin(a) * r, sea: r < want - 1e-6 });
  }
  // A stretch that jumps inland around a bay is smoothed over.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < N; i++) {
      const a = ring[(i + N - 1) % N];
      const b = ring[(i + 1) % N];
      const mu = (a.u + b.u) / 2;
      const mv = (a.v + b.v) / 2;
      if (free(mu, mv, 0.004)) ring[i] = { ...ring[i], u: ring[i].u * 0.5 + mu * 0.5, v: ring[i].v * 0.5 + mv * 0.5 };
    }
  }
  for (let i = 0; i < N; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % N];
    const len = Math.hypot(b.u - a.u, b.v - a.v);
    const mid = at((a.u + b.u) / 2, (a.v + b.v) / 2);
    if (len > 0.09 || !dry(mid.x, mid.z)) continue;
    const pa = at(a.u, a.v);
    const pb = at(b.u, b.v);
    put('curtain', { x: mid.x, z: mid.z, turn: -Math.atan2(pb.z - pa.z, pb.x - pa.x), seed: 40 + (i % 3), size: [len, 0.0125, 0.0036] });
    if (i % 2 === 0) put('tower', { x: pa.x, z: pa.z, turn: -Math.atan2(pb.z - pa.z, pb.x - pa.x), seed: 40 + (i % 3), size: [0.0082, 0.0185, 0.0082] });
  }
  const inside = (u: number, v: number) => {
    const a = (Math.atan2(v, u) + Math.PI * 2) % (Math.PI * 2);
    const q = ring[Math.min(N - 1, Math.floor((a / (Math.PI * 2)) * N))];
    return Math.hypot(u, v) < Math.hypot(q.u, q.v) - 0.009;
  };

  // The monument takes the best ground: the highest for a temple or a castle, the shore for the lighthouse.
  if (city.landmark) {
    const sizes: Record<TownLandmark, [number, number, number]> = {
      pharos: [0.032, 0.105, 0.032],
      colosseum: [0.085, 0.030, 0.085],
      temple: [0.060, 0.036, 0.060],
      rotunda: [0.062, 0.050, 0.062],
      theatre: [0.062, 0.030, 0.062],
      citadel: [0.062, 0.046, 0.062],
    };
    const spots: Array<{ u: number; v: number; y: number; r: number }> = [];
    for (let k = 0; k < 260; k++) {
      const a = rnd() * Math.PI * 2;
      const r = R * (0.12 + rnd() * 0.75);
      const u = Math.cos(a) * r;
      const v = Math.sin(a) * r;
      if (!free(u, v, city.landmark === 'pharos' ? 0.012 : 0.034)) continue;
      if (city.landmark !== 'pharos' && !(inside(u, v) && inside(u * 1.25, v * 1.25))) continue;
      const p = at(u, v);
      spots.push({ u, v, y: heightAt(p.x, p.z), r });
    }
    const shoreward = (q: { u: number }) => q.u; // +u looks at the sea
    const best = spots.sort((a, b) =>
      city.landmark === 'pharos' ? shoreward(b) - shoreward(a) : city.landmark === 'temple' || city.landmark === 'citadel' ? b.y - a.y : Math.abs(a.r - R * 0.4) - Math.abs(b.r - R * 0.4),
    )[0];
    if (best) {
      const p = at(best.u, best.v);
      const size = sizes[city.landmark];
      put(city.landmark, { x: p.x, z: p.z, turn, seed: 11, size, foot: city.landmark === 'temple' ? 0.004 : 0 });
      taken.push({ u: best.u, v: best.v, r: size[0] * 0.75 });
    }
  }

  // Churches: the cathedral by the forum, parish churches in the quarters.
  const nChurch = city.rank === 1 ? 5 : 2;
  for (let k = 0; k < nChurch; k++) {
    const big = k === 0;
    const size = big ? (city.rank === 1 ? 0.052 : 0.036) : 0.02 + rnd() * 0.008;
    const tries: Array<[number, number]> = Array.from({ length: 60 }, () => {
      const a = rnd() * Math.PI * 2;
      const r = R * (big ? 0.06 + rnd() * 0.22 : 0.2 + rnd() * 0.48);
      return [Math.cos(a) * r, Math.sin(a) * r];
    });
    const spot = inland(tries.filter(([u, v]) => inside(u, v) && taken.every((t) => Math.hypot(t.u - u, t.v - v) > t.r + size * 0.7)), size * 0.5);
    if (!spot) continue;
    const p = at(...spot);
    // Churches face the sunrise, whatever the streets do.
    put('church', { x: p.x, z: p.z, turn: (rnd() - 0.5) * 0.25, seed: Math.floor(rnd() * 90), size: [size, size * 0.82, size] });
    taken.push({ u: spot[0], v: spot[1], r: size * 0.62 });
  }

  // Houses along the streets, block by block, thinning past the wall.
  const lot = 0.0102;
  const span = Math.ceil((R * 1.15) / lot);
  for (let j = -span; j <= span; j++) {
    for (let i = -span; i <= span; i++) {
      if (i % 5 === 0 || j % 4 === 0) continue; // side streets
      if (Math.abs(i) < 1 || Math.abs(j) < 1) continue; // cardo and decumanus
      const u = (i + (rnd() - 0.5) * 0.24) * lot;
      const v = (j + (rnd() - 0.5) * 0.24) * lot;
      const r = Math.hypot(u, v) / R;
      const within = inside(u, v);
      const keep = within ? 0.93 - r * 0.28 : r > 0.74 ? 0.24 * Math.max(0, 1.12 - r) * 2.4 : 0.08;
      const roll = rnd();
      const kind: Kind = within && rnd() < 0.3 * (1.1 - r) ? 'tenement' : 'house';
      const w = lot * (0.74 + rnd() * 0.2);
      const d = lot * (0.6 + rnd() * 0.2);
      const h = kind === 'tenement' ? 0.0085 + rnd() * 0.0055 : 0.0052 + rnd() * 0.0036;
      const along = (i % 5 === 1 || i % 5 === 4 || i % 5 === -1 || i % 5 === -4 ? Math.PI / 2 : 0) + (rnd() - 0.5) * 0.08;
      const seed = Math.floor(rnd() * 997);
      if (roll > keep || !free(u, v, lot * 0.7)) continue;
      if (taken.some((t) => Math.hypot(t.u - u, t.v - v) < t.r + lot * 0.4)) continue;
      const p = at(u, v);
      put(kind, { x: p.x, z: p.z, turn: turn + along, seed, size: [w, h, kind === 'tenement' ? w : d] });
    }
  }
  return out;
}

const SHAPES: Record<Kind, () => BufferGeometry> = { house, tenement, church, curtain, tower, pharos, colosseum, temple, rotunda, theatre, citadel };

export interface Towns {
  group: Group;
  /** Show the towns that stand in this year. */
  setYear(year: number): void;
  update(camera: PerspectiveCamera, deltaSeconds: number): void;
  readonly visible: number;
  dispose(): void;
}

export function createTowns(
  cities: readonly City[],
  sites: readonly TownSite[],
  fields: WorldFields,
  synth: TerrainSynth,
  shared: Record<string, IUniform>,
): Towns {
  const group = new Group();
  const cam = { value: new Vector3() };
  const base = { ...shared, ...(synth.uniforms as unknown as Record<string, IUniform>), uCam: cam };
  const shapes = new Map<Kind, BufferGeometry>();
  const heightAt = (x: number, z: number) => {
    const { lon, lat } = groundToLonLat(x, z);
    return fields.yAt(lon, lat);
  };
  const shade = { value: 0.55 };

  const towns = cities.map((city, k) => {
    const site = sites[k];
    const node = new Group();
    const grow = { value: 1 };
    const material = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: BUILT_FRAG, uniforms: { ...base, uGrow: grow }, side: 2 });
    const cast = castMaterial(VERT, { ...base, uGrow: grow, uShade: shade });
    let built = false;
    const geoms: InstancedBufferGeometry[] = [];
    const build = () => {
      built = true;
      const river = fields.riversAround(city.lonlat[0], city.lonlat[1], (site.radius * 1.4) / 4);
      const dry = (x: number, z: number) => {
        const { lon, lat } = groundToLonLat(x, z);
        return fields.metersAt(lon, lat) > 1.5 && river(lon, lat) > 0.75;
      };
      for (const [kind, items] of layoutTown(city, site, dry, heightAt)) {
        let shape = shapes.get(kind);
        if (!shape) shapes.set(kind, (shape = SHAPES[kind]()));
        const g = new InstancedBufferGeometry();
        for (const name of ['position', 'normal', 'aPart']) g.setAttribute(name, shape.getAttribute(name));
        const place = new Float32Array(items.length * 4);
        const size = new Float32Array(items.length * 4);
        items.forEach((it, i) => {
          place.set([it.x, it.z, it.turn, it.seed], i * 4);
          size.set([...it.size, it.foot ?? 0], i * 4);
        });
        g.setAttribute('iPlace', new InstancedBufferAttribute(place, 4));
        g.setAttribute('iSize', new InstancedBufferAttribute(size, 4));
        g.instanceCount = items.length;
        geoms.push(g);
        const shadow = new Mesh(g, cast);
        shadow.renderOrder = 5;
        shadow.frustumCulled = false;
        const mesh = new Mesh(g, material);
        mesh.renderOrder = 6;
        mesh.frustumCulled = false;
        node.add(shadow, mesh);
      }
    };
    node.visible = false;
    group.add(node);
    return { city, site, node, grow, target: 1, ball: new Sphere(new Vector3(), site.radius * 1.3), get built() { return built; }, build, geoms, material, cast };
  });

  // Towns are laid out when first approached; a hidden stand-in puts their
  // materials in the scene from the start, so the shaders are compiled by then.
  if (towns.length) {
    const house = SHAPES.house();
    shapes.set('house', house);
    const stand = new Group();
    stand.visible = false;
    stand.add(new Mesh(house, towns[0].cast), new Mesh(house, towns[0].material));
    group.add(stand);
  }

  const frustum = new Frustum();
  const m = new Matrix4();
  let shown = 0;
  let first = true;
  return {
    group,
    get visible() {
      return shown;
    },
    setYear(year) {
      for (const t of towns) {
        t.target = year >= (t.city.founded ?? 0) ? 1 : 0;
        if (first) t.grow.value = t.target;
      }
      first = false;
    },
    update(camera, dt) {
      cam.value.copy(camera.position);
      shade.value = 0.58 * (1 - 0.55 * (shared.uNight.value as number));
      frustum.setFromProjectionMatrix(m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const c = curvatureUniforms.uCurveCenter.value;
      const k = 1 / (2 * curvatureUniforms.uCurveRadius.value);
      shown = 0;
      let budget = 1; // lay out at most one town per frame
      for (const t of towns) {
        const { x, z } = t.site;
        t.grow.value += (t.target - t.grow.value) * Math.min(1, dt * 1.6);
        const y = heightAt(x, z) - ((x - c.x) ** 2 + (z - c.y) ** 2) * k;
        t.ball.center.set(x, y, z);
        const dist = t.ball.center.distanceTo(camera.position);
        const see = t.grow.value > 0.02 && dist < 24 && frustum.intersectsSphere(t.ball);
        if (see && !t.built) {
          if (budget <= 0) continue;
          budget--;
          t.build();
        }
        t.node.visible = see;
        if (see) shown++;
      }
    },
    dispose() {
      for (const t of towns) {
        for (const g of t.geoms) g.dispose();
        t.material.dispose();
        t.cast.dispose();
      }
      for (const g of shapes.values()) g.dispose();
    },
  };
}
