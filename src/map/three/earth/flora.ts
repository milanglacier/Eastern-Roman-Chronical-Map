/**
 * Trees. Three nested rings of grid cells follow the camera; every cell may
 * hold one tree, decided in the vertex shader from the same woodland map that
 * colours the ground, so forests stand exactly where the land is wooded and
 * nothing is stored or uploaded per tree. The CPU only picks which blocks of
 * cells are in view.
 *
 * One lathe of a few rings plays every species: its profile becomes a fir, an
 * oak, a cypress or a palm by climate and altitude. Trees are larger than
 * life, like everything standing on this map.
 */
import {
  BufferAttribute,
  DynamicDrawUsage,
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
import { curvatureUniforms } from '../curvature';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL } from '../gpu/glsl';
import { GROUND_GLSL } from './ground';
import type { TerrainSynth } from './synth';

const BLOCK = 16; // cells per block side
const PER_BLOCK = BLOCK * BLOCK;
/** Cell spacing, blocks per side, tree size of each ring. */
const RINGS_SPEC = [
  { spacing: 0.0058, blocks: 17, size: 0.0078, sides: 7, rings: 6 },
  { spacing: 0.0112, blocks: 21, size: 0.0128, sides: 6, rings: 5 },
  { spacing: 0.0275, blocks: 23, size: 0.0275, sides: 5, rings: 4 },
];
const MAX_BLOCKS = 340; // per ring

const VERT = /* glsl */ `
precision highp float;
precision highp int;
in vec4 iBlock;   // origin x, z, spacing, size
in vec2 iRange;   // fade in after, fade out by (distance)
in vec3 iTown;    // nearest town: x, z, cleared radius
${CURVE_GLSL}
${NOISE_GLSL}
${GROUND_GLSL}
uniform sampler2D uMacroColor;
uniform sampler2D uClipColor;
uniform sampler2D uMacroWater;
uniform sampler2D uMacroShadow;
uniform sampler2D uClimate;
uniform vec3 uCam;
uniform float uTime;
out vec3 vN;
out vec3 vBent;
out vec4 vTint;     // colour, height on the tree
out vec2 vLight;    // sun visibility, flat height
out vec3 vLeaf;     // position in the crown
void main() {
  int id = gl_InstanceID % ${PER_BLOCK};
  vec2 cell = vec2(float(id % ${BLOCK}), float(id / ${BLOCK}));
  float s = iBlock.z;
  vec2 world = floor(iBlock.xy / s + 0.5) + cell;
  vec2 h = hash22(world * 0.731 + s * 91.0);
  vec2 xz = (world + 0.12 + h * 0.76) * s;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);   // culled unless a tree grows here
  vN = vec3(0.0); vBent = vec3(0.0); vTint = vec4(0.0); vLight = vec2(0.0); vLeaf = vec3(0.0);
  if (distance(xz, iTown.xy) < iTown.z * (0.86 + 0.24 * h.y)) return;
  vec2 dxz = xz - uCam.xz;
  float dist = length(dxz);
  float show = smoothstep(iRange.y, iRange.y * 0.55, dist + (hash12(world + 0.5) - 0.5) * iRange.y * 0.3) * smoothstep(iRange.x * 0.86, iRange.x, dist);
  if (show <= 0.01) return;
  vec2 uv = mirrorXz(xz) / WORLD;
  float wood = textureLod(uMacroColor, uv, 0.0).a;
  for (int k = 0; k < 2; k++) {
    vec3 c = clipUv(k, xz);
    if (c.z > 0.0) wood = mix(wood, textureLod(uClipColor, c.xy, 0.0).a, c.z);
  }
  vec3 clim = textureLod(uClimate, uv, 0.0).rgb;
  vec4 wat = textureLod(uMacroWater, uv, 0.0);
  float river = (0.75 - wat.g) * 21.0;
  float shore = (wat.r - 0.5) * 32.0;
  if (shore < 0.25 || river < 0.45) return;
  float pick = hash12(world * 1.37 + 7.0);
  // Groves, orchards and hedges break up open country; palms line desert rivers.
  float open_ = (1.0 - smoothstep(0.55, 0.8, clim.r)) * 0.05 + smoothstep(0.56, 0.72, vnoise(xz * 2.3)) * 0.10 * (1.0 - smoothstep(0.6, 0.85, clim.r));
  float oasis = smoothstep(0.62, 0.8, clim.r) * (1.0 - smoothstep(1.0, 6.0, river)) * 0.42;
  if (pick > max(wood * 0.96, max(open_, oasis))) return;

  float y = groundHeight(xz, s * 0.6);
  // Nothing but true forest clings to cliffs, and nothing grows on the summits.
  if (pick > wood * 0.96) {
    vec4 g = textureLod(uMacroGeo, uv, 1.0);
    if (dot(g.yz, g.yz) > 0.10 || y > 0.42) return;
  }
  float lat = 59.0 - mirrorXz(xz).y * 0.25;
  float alt = y * 4200.0; // roughly metres
  float r = hash12(world * 2.17 + 3.0);
  float firs = clamp(smoothstep(700.0, 1500.0, alt) + smoothstep(51.0, 57.0, lat) * 0.6, 0.0, 1.0);
  float kind = r < firs ? 0.0 : (oasis > wood && oasis > open_ ? 3.0 : (clim.r > 0.3 && r > 0.80 ? 2.0 : 1.0));

  float ring = position.y;     // 0 foot … 1 tip
  float ang = position.x;
  float grow = show * (0.72 + 0.62 * h.x) * iBlock.w;
  float rad;
  float hgt;
  float up;
  if (kind < 0.5) { // fir: a tall cone with skirts
    rad = (1.0 - ring) * 0.36 * (ring < 0.01 ? 0.2 : 1.0) + 0.02 * step(0.3, fract(ring * 2.0)) * (1.0 - ring);
    hgt = 1.25; up = 0.42;
  } else if (kind < 1.5) { // broad crown
    rad = 0.52 * sqrt(max(0.0, 1.0 - pow(abs(ring * 2.0 - 1.05), 2.2))) + (ring < 0.01 ? 0.05 : 0.0);
    hgt = 0.86; up = (ring - 0.42) * 1.7;
  } else if (kind < 2.5) { // cypress: a dark flame
    rad = 0.17 * sin(min(1.0, ring * 1.06 + 0.06) * 3.0) + 0.01;
    hgt = 1.55; up = (ring - 0.5) * 0.7;
  } else { // palm: bare stem, spreading head
    rad = ring < 0.6 ? 0.035 : 0.50 * (1.0 - (ring - 0.75) * (ring - 0.75) * 14.0) * step(0.6, ring) * step(ring, 0.99);
    hgt = 1.15; up = ring > 0.6 ? 0.9 : 0.0;
  }
  float lump = 1.0 + (hash12(world + vec2(ang * 3.1, ring * 17.0)) - 0.5) * (kind < 1.5 && kind > 0.5 ? 0.42 : 0.2);
  vec2 dir = vec2(cos(ang + h.y * 6.28), sin(ang + h.y * 6.28));
  float sway = sin(uTime * 1.3 + xz.x * 40.0 + xz.y * 31.0) * 0.018 * ring * ring;
  vec3 p = vec3(xz.x, y, xz.y);
  p.xz += (dir * rad * lump + sway) * grow;
  p.y += (ring * hgt - 0.03 + (hash12(world + ang) - 0.5) * 0.08 * step(0.1, ring)) * grow;
  vLeaf = vec3(dir * rad, ring * hgt) * 7.0 + h.xyx * 40.0;
  vN = normalize(vec3(dir.x, up, dir.y));
  vBent = vec3(p.x, p.y - curveDrop(p.xz), p.z);
  gl_Position = projectionMatrix * viewMatrix * vec4(vBent, 1.0);

  vec3 leaf = kind < 0.5 ? vec3(0.014, 0.030, 0.016) : kind < 1.5 ? mix(vec3(0.033, 0.056, 0.014), vec3(0.062, 0.068, 0.027), smoothstep(0.2, 0.55, clim.r)) : kind < 2.5 ? vec3(0.015, 0.031, 0.014) : (ring < 0.6 ? vec3(0.12, 0.085, 0.05) : vec3(0.055, 0.100, 0.028));
  leaf *= 0.62 + 0.8 * hash12(world * 3.3);
  leaf = mix(leaf, leaf * vec3(1.3, 1.08, 0.75), step(0.88, h.y));
  vTint = vec4(leaf, ring);
  vLight = vec2(textureLod(uMacroShadow, uv, 0.0).r, y);
}
`;

const FRAG = /* glsl */ `
precision highp float;
in vec3 vN;
in vec3 vBent;
in vec4 vTint;
in vec2 vLight;
in vec3 vLeaf;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
${NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
void main() {
  float dist = distance(uCam, vBent);
  // Clumps of leaves catch the light one by one.
  float near_ = 1.0 - smoothstep(0.5, 2.2, dist);
  float cl = near_ > 0.0 ? vnoise(vLeaf.xz + vLeaf.y * 1.7) * 0.6 + vnoise(vLeaf.xy * 2.3 + vLeaf.z) * 0.4 : 0.5;
  cl = mix(0.5, cl, near_);
  vec3 n = normalize(vN + (cl - 0.5) * vec3(0.9, 1.3, -0.9));
  vec3 v = normalize(uCam - vBent);
  float light = vLight.x * cloudShadow(vec3(vBent.x, vLight.y, vBent.z));
  float shade = 0.22 + 0.78 * smoothstep(0.05, 0.85, vTint.a);  // dark at the foot
  float nl = max(dot(n, uSunDir) * 0.8 + 0.2, 0.0);
  float back = pow(max(dot(-v, uSunDir), 0.0), 3.0) * 0.5;     // sun through the leaves
  vec3 amb = mix(uAmbientGround, uAmbientSky, 0.5 + 0.5 * n.y);
  shade *= 0.55 + 0.9 * cl;
  vec3 c = vTint.rgb * (uSunColor * light * (nl + back) * shade * 1.15 + amb * shade);
  outColor = vec4(applyAir(c, uCam, vBent, vLight.y), 1.0);
}
`;

export interface Flora {
  mesh: Group;
  /** Pick the blocks in view. `density` 0..1 thins the rings on slower machines. */
  update(camera: PerspectiveCamera, altitude: number, groundY: (x: number, z: number) => number): void;
  readonly blocks: number;
  dispose(): void;
}

export function createFlora(
  synth: TerrainSynth,
  shared: Record<string, IUniform>,
  life: { value: number },
  towns: ReadonlyArray<{ x: number; z: number; radius: number }>,
): Flora {
  const rings = RINGS_SPEC.map((spec) => {
    const geometry = new InstancedBufferGeometry();
    const { sides: S, rings: N } = spec;
    const verts: number[] = [];
    for (let r = 0; r < N; r++) for (let i = 0; i < S; i++) verts.push((i / S) * Math.PI * 2 + r * 0.5, r / (N - 1), 0);
    const index: number[] = [];
    for (let r = 0; r + 1 < N; r++) {
      for (let i = 0; i < S; i++) {
        const a = r * S + i;
        const b = r * S + ((i + 1) % S);
        index.push(a, a + S, b, b, a + S, b + S);
      }
    }
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(verts), 3));
    geometry.setIndex(index);
    const attr = (name: string, size: number) => {
      const at = new InstancedBufferAttribute(new Float32Array(MAX_BLOCKS * size), size, false, PER_BLOCK);
      at.setUsage(DynamicDrawUsage);
      geometry.setAttribute(name, at);
      return at;
    };
    geometry.instanceCount = 0;
    return { spec, geometry, block: attr('iBlock', 4), range: attr('iRange', 2), town: attr('iTown', 3), count: 0 };
  });

  const cam = { value: new Vector3() };
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { ...shared, ...(synth.uniforms as unknown as Record<string, IUniform>), uCam: cam },
    side: 2,
  });
  const group = new Group();
  const meshes = rings.map((r) => {
    const mesh = new Mesh(r.geometry, material);
    mesh.frustumCulled = false;
    group.add(mesh);
    return mesh;
  });

  const frustum = new Frustum();
  const m = new Matrix4();
  const ball = new Sphere();
  let total = 0;
  return {
    mesh: group,
    get blocks() {
      return total;
    },
    update(camera, altitude, groundY) {
      const p = camera.position;
      cam.value.copy(p);
      total = 0;
      frustum.setFromProjectionMatrix(m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const c = curvatureUniforms.uCurveCenter.value;
      const k = 1 / (2 * curvatureUniforms.uCurveRadius.value);
      let inner = 0;
      rings.forEach((ring, n) => {
        const { spec } = ring;
        const side = spec.spacing * BLOCK;
        const outer = ((side * spec.blocks) / 2) * (0.55 + 0.45 * life.value);
        // From high up the small rings are under a pixel: skip them.
        const useful = altitude < outer * 0.95;
        const A = ring.block.array as Float32Array;
        const R = ring.range.array as Float32Array;
        const W = ring.town.array as Float32Array;
        let count = 0;
        if (useful) {
          const bx = Math.floor(p.x / side);
          const bz = Math.floor(p.z / side);
          const half = Math.ceil(outer / side);
          for (let j = -half; j <= half && count < MAX_BLOCKS; j++) {
            for (let i = -half; i <= half && count < MAX_BLOCKS; i++) {
              const x = (bx + i) * side;
              const z = (bz + j) * side;
              const dx = Math.max(x - p.x, 0, p.x - x - side);
              const dz = Math.max(z - p.z, 0, p.z - z - side);
              if (dx * dx + dz * dz > outer * outer) continue;
              const fx = Math.max(Math.abs(x - p.x), Math.abs(x + side - p.x));
              const fz = Math.max(Math.abs(z - p.z), Math.abs(z + side - p.z));
              if (inner > 0 && fx * fx + fz * fz < inner * inner * 0.7) continue;
              const cx = x + side / 2;
              const cz = z + side / 2;
              const gy = groundY(cx, cz);
              ball.center.set(cx, gy - ((cx - c.x) ** 2 + (cz - c.y) ** 2) * k, cz);
              ball.radius = side * 0.95 + 0.06;
              if (!frustum.intersectsSphere(ball)) continue;
              // Open water grows nothing.
              if (gy <= 0 && groundY(x, z) <= 0 && groundY(x + side, z) <= 0 && groundY(x, z + side) <= 0 && groundY(x + side, z + side) <= 0) continue;
              A.set([x, z, spec.spacing, spec.size], count * 4);
              R.set([inner, outer], count * 2);
              const near = towns.find((t) => Math.hypot(t.x - cx, t.z - cz) < t.radius + side);
              if (near) W.set([near.x, near.z, near.radius], count * 3);
              else W.set([0, 0, -1], count * 3);
              count++;
            }
          }
        }
        inner = useful ? outer * 0.9 : 0;
        ring.geometry.instanceCount = count * PER_BLOCK;
        for (const [at, size] of [[ring.block, 4], [ring.range, 2], [ring.town, 3]] as const) {
          at.clearUpdateRanges();
          at.addUpdateRange(0, count * size);
          at.needsUpdate = true;
        }
        meshes[n].visible = count > 0;
        total += count;
      });
    },
    dispose() {
      for (const r of rings) r.geometry.dispose();
      material.dispose();
    },
  };
}
