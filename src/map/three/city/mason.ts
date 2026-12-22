/**
 * Building in stone. A Mason takes parts modelled in real metres, sets them on
 * the ground at a place and bearing, and merges them into one geometry whose
 * vertices know their material, their building and their height above the
 * street. `cityMaterial` lights them.
 */
import { BufferAttribute, BufferGeometry, GLSL3, ShaderMaterial, type IUniform } from 'three';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL, TEX_NOISE_GLSL } from '../gpu/glsl';
import { SUN_SHADOW_GLSL } from './sunShadow';
import { CAST_ONLY_FRAG } from './terrain';

export const M = {
  plaster: 0,
  tile: 1,
  rampart: 2,
  lead: 3,
  gold: 4,
  cloth: 5,
  wood: 6,
  marble: 7,
  bronze: 8,
  porphyry: 9,
  leaf: 10,
  church: 11,
  dark: 12,
  rubble: 13,
  sand: 14,
  lawn: 15,
} as const;
export type Material = (typeof M)[keyof typeof M];

/** Four sides and the top of a block standing on y = 0: a normal and six corners each. */
const BLOCK_FACES: ReadonlyArray<readonly [readonly number[], ReadonlyArray<readonly number[]>]> = (
  [
    [[0, 0, 1], [-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]],
    [[0, 0, -1], [0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, -0.5], [0.5, 1, -0.5]],
    [[1, 0, 0], [0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5]],
    [[-1, 0, 0], [-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0.5], [-0.5, 1, -0.5]],
    [[0, 1, 0], [-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 1, -0.5], [-0.5, 1, -0.5]],
  ] as number[][][]
).map(([n, a, b, c, d]) => [n, [a, b, c, a, c, d]] as const);

export class Mason {
  private pos: number[] = [];
  private nor: number[] = [];
  private info: number[] = [];

  /** `unit` = city units per metre. */
  constructor(private readonly unit: number) {}

  /**
   * Stand something at (x, y, z) in city units, its local +X turned to
   * `bearing` radians clockwise from east seen from above, enlarged `scale` times.
   */
  site(x: number, y: number, z: number, turn = 0, scale = 1, seed = 1) {
    const c = Math.cos(turn);
    const s = Math.sin(turn);
    const k = this.unit * scale;
    return (g: BufferGeometry, material: Material, tint = seed) => {
      const flat = g.index ? g.toNonIndexed() : g;
      const params = (g as unknown as { parameters?: { radialSegments?: number } }).parameters;
      const round = g.type === 'SphereGeometry' || (g.type === 'CylinderGeometry' && (params?.radialSegments ?? 0) > 8);
      if (!round) flat.computeVertexNormals();
      const p = flat.getAttribute('position');
      const n = flat.getAttribute('normal');
      for (let i = 0; i < p.count; i++) {
        const px = p.getX(i);
        const py = p.getY(i);
        const pz = p.getZ(i);
        this.pos.push(x + (c * px - s * pz) * k, y + py * k, z + (s * px + c * pz) * k);
        const nx = n.getX(i);
        const nz = n.getZ(i);
        this.nor.push(c * nx - s * nz, n.getY(i), s * nx + c * nz);
        this.info.push(material, tint, py * scale);
      }
      flat.dispose();
      if (flat !== g) g.dispose();
    };
  }

  /**
   * The same for one plain block, `size` metres, its base at `at` (metres from
   * the site): battlements by the thousand, so without a geometry each. No underside.
   */
  blocks(x: number, y: number, z: number, turn = 0, seed = 1) {
    const c = Math.cos(turn);
    const s = Math.sin(turn);
    const k = this.unit;
    return (size: readonly [number, number, number], at: readonly [number, number, number], material: Material) => {
      for (const [n, corners] of BLOCK_FACES) {
        const nx = c * n[0] - s * n[2];
        const nz = s * n[0] + c * n[2];
        for (const q of corners) {
          const px = at[0] + q[0] * size[0];
          const py = at[1] + q[1] * size[1];
          const pz = at[2] + q[2] * size[2];
          this.pos.push(x + (c * px - s * pz) * k, y + py * k, z + (s * px + c * pz) * k);
          this.nor.push(nx, n[1], nz);
          this.info.push(material, seed, py);
        }
      }
    };
  }

  /**
   * A wall `height` metres tall and `thick` metres deep that follows the
   * ground along a line of points (city units), its top a smooth line.
   */
  ribbon(line: ReadonlyArray<{ x: number; y: number; z: number }>, height: number, thick: number, material: Material, tint = 1): void {
    const h = height * this.unit;
    const t = (thick * this.unit) / 2;
    const sink = 9 * this.unit;
    const side = line.map((_, i) => {
      const a = line[Math.max(0, i - 1)];
      const b = line[Math.min(line.length - 1, i + 1)];
      const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      return { x: (-(b.z - a.z) / l) * t, z: ((b.x - a.x) / l) * t };
    });
    const quad = (c: number[][], n: number[], hs: number[]) => {
      for (const k of [0, 1, 2, 0, 2, 3]) {
        this.pos.push(c[k][0], c[k][1], c[k][2]);
        this.nor.push(n[0], n[1], n[2]);
        this.info.push(material, tint, hs[k]);
      }
    };
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i];
      const b = line[i + 1];
      const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const nx = -(b.z - a.z) / l;
      const nz = (b.x - a.x) / l;
      for (const s of [1, -1]) {
        quad(
          [
            [a.x + side[i].x * s, a.y - sink, a.z + side[i].z * s],
            [b.x + side[i + 1].x * s, b.y - sink, b.z + side[i + 1].z * s],
            [b.x + side[i + 1].x * s, b.y + h, b.z + side[i + 1].z * s],
            [a.x + side[i].x * s, a.y + h, a.z + side[i].z * s],
          ],
          [nx * s, 0, nz * s],
          [-9, -9, height, height],
        );
      }
      quad(
        [
          [a.x + side[i].x, a.y + h, a.z + side[i].z],
          [b.x + side[i + 1].x, b.y + h, b.z + side[i + 1].z],
          [b.x - side[i + 1].x, b.y + h, b.z - side[i + 1].z],
          [a.x - side[i].x, a.y + h, a.z - side[i].z],
        ],
        [0, 1, 0],
        [height, height, height, height],
      );
    }
  }

  get empty(): boolean {
    return this.pos.length === 0;
  }

  build(): BufferGeometry {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('normal', new BufferAttribute(new Float32Array(this.nor), 3));
    g.setAttribute('aInfo', new BufferAttribute(new Float32Array(this.info), 3));
    g.computeBoundingSphere();
    this.pos = [];
    this.nor = [];
    this.info = [];
    return g;
  }
}

/** Everything built in the city: `vWorld` unbent position, `vInfo` = material, seed, metres above the street. */
export const CITY_BUILT_FRAG = /* glsl */ `
precision highp float;
in vec3 vN;
in vec3 vWorld;
in vec3 vBent;
in vec3 vInfo;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
uniform float uPixel;
uniform float uMetres;   // metres per city unit
${NOISE_GLSL}
${TEX_NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
${SUN_SHADOW_GLSL}
void main() {
  vec3 n = normalize(vN);
  vec3 toCam = uCam - vBent;
  float dist = length(toCam);
  vec3 v = toCam / dist;
  if (dot(n, v) < 0.0) n = -n;
  #ifdef LEAF
  {
    // Ragged outlines: where a crown turns away one sees between the leaves.
    float px_ = dist * uPixel * uMetres;
    float tuft = tfbm(vWorld.xz * uMetres * 0.8 + vInfo.z * vec2(0.71, -0.63) + vInfo.y);
    if (vInfo.x > 9.5 && dot(n, v) < 0.72 * smoothstep(0.34, 0.66, tuft) * smoothstep(1.4, 0.35, px_)) discard;
  }
  #endif
  float kind = floor(vInfo.x + 0.5);
  float seed = vInfo.y;
  float px = dist * uPixel * uMetres;            // metres per pixel
  float s1 = hash12(vec2(seed, 3.7));
  float s2 = hash12(vec2(seed, 9.1));
  float h = vInfo.z;
  // Along the wall in metres, whichever way it faces.
  vec2 along = normalize(vec2(-n.z, n.x) + 1e-5);
  float u = dot(vWorld.xz, along) * uMetres;
  float upright = 1.0 - smoothstep(0.35, 0.6, abs(n.y));
  float grime = tfbm(vec2(u * 0.13, h * 0.09) + seed);
  float fine = tfbm(vec2(u, h) * 0.9 + vWorld.xz * uMetres * 0.4);
  vec3 alb;
  float glow = 0.0;
  float gloss = 0.0;
  float soft = 0.0;
  if (kind < 0.5) {                               // lime-washed houses
    alb = mix(vec3(0.42, 0.365, 0.285), vec3(0.56, 0.52, 0.445), s1);
    alb = mix(alb, vec3(0.44, 0.285, 0.195), step(0.80, s2) * 0.8);
    alb = mix(alb, vec3(0.40, 0.265, 0.195), step(0.93, s1) * 0.7);
    vec2 q = vec2(u / 3.3, (h - 0.5) / 3.4);
    vec2 c = floor(q);
    vec2 f = fract(q);
    float rnd = hash12(c + seed * 3.1);
    float open = step(0.34, f.x) * step(f.x, 0.63) * step(0.34, f.y) * step(f.y, 0.76) * upright * step(0.2, rnd);
    float sharp = 1.0 - smoothstep(0.5, 1.6, px);
    alb *= 1.0 - 0.76 * mix(0.11, open, sharp);
    glow = mix(0.12 * step(0.3, s2), open * step(0.62, rnd), sharp) * uNight * upright;
  } else if (kind < 1.5) {                        // terracotta
    alb = mix(vec3(0.205, 0.076, 0.038), vec3(0.275, 0.124, 0.064), s1);
    alb = mix(alb, vec3(0.152, 0.092, 0.064), s2 * 0.75);
    alb *= 0.72 + 0.56 * grime;
    float rows = abs(fract(u / 0.55) - 0.5) * 2.0;
    alb *= mix(1.0, 0.66 + 0.5 * rows, 1.0 - smoothstep(0.12, 0.4, px));
    alb = mix(alb, vec3(0.17, 0.175, 0.10), smoothstep(0.62, 0.8, grime) * 0.4); // lichen
  } else if (kind < 2.5) {                        // walls: limestone laced with brick
    alb = mix(vec3(0.42, 0.375, 0.30), vec3(0.50, 0.455, 0.37), s1);
    float band = smoothstep(0.70, 0.74, fract(h / 5.2 + 0.1)) * upright;
    alb = mix(alb, vec3(0.365, 0.190, 0.120), band * 0.78 * (1.0 - smoothstep(1.2, 4.0, px)) + band * 0.12);
    vec2 q = vec2(u / 1.7 + floor(h / 0.8) * 0.5, h / 0.8);
    float joint = step(0.08, fract(q.x)) * step(0.1, fract(q.y));
    alb *= mix(1.0, 0.7 + 0.3 * joint + 0.16 * (hash12(floor(q)) - 0.5), (1.0 - smoothstep(0.15, 0.5, px)));
    alb *= 0.68 + 0.6 * grime;
  } else if (kind < 3.5) {                        // sheets of lead
    alb = vec3(0.235, 0.262, 0.280) * (0.86 + 0.28 * grime);
    gloss = 0.35;
  } else if (kind < 4.5) {
    alb = vec3(0.98, 0.68, 0.24);
    gloss = 1.0;
  } else if (kind < 5.5) {
    alb = mix(vec3(0.72, 0.66, 0.54), vec3(0.50, 0.17, 0.12), step(0.66, s1));
    soft = 0.4;
  } else if (kind < 6.5) {
    alb = vec3(0.150, 0.096, 0.058) * (0.7 + 0.6 * fine);
  } else if (kind < 7.5) {                        // Proconnesian marble
    alb = mix(vec3(0.60, 0.585, 0.555), vec3(0.70, 0.685, 0.65), fine);
    alb *= 0.82 + 0.3 * grime;
    gloss = 0.08;
  } else if (kind < 8.5) {
    alb = vec3(0.115, 0.215, 0.165) * (0.8 + 0.5 * grime);
    gloss = 0.3;
  } else if (kind < 9.5) {
    alb = vec3(0.215, 0.070, 0.085) * (0.8 + 0.4 * fine);
    gloss = 0.2;
  } else if (kind < 10.5) {                       // foliage
    alb = mix(vec3(0.030, 0.052, 0.016), vec3(0.062, 0.078, 0.028), s1) * (0.55 + 0.9 * fine);
    alb *= 0.45 + 0.55 * smoothstep(0.0, 9.0, h);
    vec2 clump = tfbm2(vWorld.xz * uMetres * 0.55 + h * 0.4 + seed);
    n = normalize(n + vec3(clump.x - 0.49, 0.25, clump.y - 0.49) * 2.6);
    soft = 0.25;
  } else if (kind < 11.5) {                       // church walls: brick and stone, arched windows
    alb = mix(vec3(0.46, 0.335, 0.250), vec3(0.50, 0.400, 0.310), s1);
    float band = smoothstep(0.45, 0.55, fract(h / 2.6));
    alb = mix(alb, vec3(0.50, 0.455, 0.380), band * 0.55 * (1.0 - smoothstep(0.8, 2.6, px)));
    alb *= 0.74 + 0.5 * grime;
    vec2 q = vec2(u / 6.4, (h - 2.0) / 9.6);
    vec2 c = floor(q);
    vec2 f = (fract(q) - vec2(0.5, 0.44)) * vec2(6.4, 9.6);
    float r = 1.35;
    float arch = max(abs(f.x) - r, f.y > 1.6 ? length(vec2(f.x, f.y - 1.6)) - r : -f.y - 2.6);
    float sharp = 1.0 - smoothstep(0.7, 2.4, px);
    float open = (1.0 - smoothstep(-0.12, 0.12, arch)) * upright;
    float rim = (1.0 - smoothstep(0.35, 0.55, arch)) * upright;
    alb = mix(alb, vec3(0.42, 0.21, 0.14), rim * 0.55 * sharp);
    alb *= 1.0 - 0.82 * mix(0.13 * upright, open, sharp);
    glow = mix(0.18 * upright, open, sharp) * uNight * 0.9;
  } else if (kind < 12.5) {
    alb = vec3(0.035, 0.028, 0.024);
  } else if (kind < 13.5) {
    alb = mix(vec3(0.30, 0.265, 0.215), vec3(0.17, 0.145, 0.125), fine) * (0.6 + 0.8 * grime);
  } else if (kind < 14.5) {
    alb = vec3(0.49, 0.405, 0.275) * (0.86 + 0.28 * fine);
  } else {
    alb = mix(vec3(0.100, 0.130, 0.040), vec3(0.165, 0.170, 0.066), fine);
  }

  float light = cloudShadow(vWorld) * sunShadow(vWorld, n);
  float nl = dot(n, uSunDir);
  nl = max(mix(nl, nl * 0.5 + 0.5, soft), 0.0);
  float foot = 0.42 + 0.58 * smoothstep(0.0, 13.0, h);
  vec3 amb = mix(uAmbientGround * 1.1, uAmbientSky, 0.5 + 0.5 * n.y) * foot;
  vec3 c = alb * (uSunColor * nl * light + amb);
  // Sun off the paving onto the walls.
  c += alb * vec3(0.40, 0.33, 0.25) * uSunColor * uSunDir.y * 0.17 * upright * (0.35 + 0.65 * light);
  if (gloss > 0.0) {
    vec3 hv = normalize(v + uSunDir);
    vec3 r = reflect(-v, n);
    c += uSunColor * light * gloss * (pow(max(dot(n, hv), 0.0), 70.0) * 1.6 + pow(max(dot(n, hv), 0.0), 12.0) * 0.10);
    c += skyFromGround(normalize(vec3(r.x, max(r.y, 0.06), r.z))) * gloss * mix(vec3(0.22), alb, kind > 3.5 && kind < 4.5 ? 0.8 : 0.0);
  }
  c += vec3(1.0, 0.54, 0.20) * glow * 4.2;
  // Torches along the streets warm the walls by night.
  c += alb * vec3(1.0, 0.50, 0.20) * uNight * uNight * 0.85 * exp(-h / 8.0) * upright;
  vec3 T = airTransmittance(dist, uCam.y, vWorld.y);
  outColor = vec4(c * T + hazeRadiance(-v) * (1.0 - T), 1.0);
}
`;

const VERT = /* glsl */ `
precision highp float;
in vec3 aInfo;
uniform float uRise;      // 0 below ground … 1 standing
uniform float uTall;      // city units it sinks by
#ifndef CAST
${CURVE_GLSL}
out vec3 vN;
out vec3 vWorld;
out vec3 vBent;
out vec3 vInfo;
#endif
void main() {
  vec3 p = position - vec3(0.0, (1.0 - uRise) * uTall, 0.0);
  #ifndef CAST
    vN = normal;
    vWorld = p;
    vInfo = aInfo;
    p.y -= curveDrop(p.xz);
    vBent = p;
  #endif
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

/** Material pair for one structure: what the camera sees, and what the sun sees. */
export function structureMaterials(shared: Record<string, IUniform>) {
  const rise = { value: 0 };
  const tall = { value: 0.1 };
  const own = { uRise: rise, uTall: tall };
  const material = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CITY_BUILT_FRAG, uniforms: { ...shared, ...own }, side: 2 });
  const cast = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CAST_ONLY_FRAG, uniforms: own, defines: { CAST: '' }, side: 2 });
  return { material, cast, rise, tall };
}
