/**
 * Shipping in the city's waters: merchantmen and dromons at anchor or under
 * way in the Golden Horn, the Bosphorus and the Propontis, thicker in the
 * city's great centuries and nearly gone in its last.
 */
import { GLSL3, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, ShaderMaterial, type IUniform } from 'three';
import type { CityPlan } from '../../../data/schema';
import type { CityFrame } from '../../../lib/cityFrame';
import { sampleKeyframes, type CityState } from '../../../lib/cityTimeline';
import { hashStringSeed, mulberry32 } from '../../../lib/prng';
import { CURVE_GLSL } from '../gpu/glsl';
import { ship } from '../life/parts';
import { CITY_BUILT_FRAG } from './mason';
import { CAST_ONLY_FRAG, type CityGround } from './terrain';

const VERT = /* glsl */ `
precision highp float;
in float aPart;
in vec4 iPlace;  // x, z, heading, seed
in vec4 iTrip;   // length (units), rank, circuit radius, speed
uniform float uTime;
uniform float uTrade;
uniform float uUnit;
#ifndef CAST
${CURVE_GLSL}
out vec3 vN;
out vec3 vWorld;
out vec3 vBent;
out vec3 vInfo;
#endif
void main() {
  float here = smoothstep(iTrip.y - 0.02, iTrip.y + 0.02, uTrade);
  if (here <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  // Those under way tack slowly up and down their stretch of water.
  float run = uTime * iTrip.w + iPlace.w;
  float turn = iPlace.z + (iTrip.w > 0.0 ? 1.5707963 * (1.0 - sign(cos(run))) : sin(uTime * 0.05 + iPlace.w) * 0.12);
  vec2 at = iPlace.xy + vec2(cos(iPlace.z), sin(iPlace.z)) * sin(run) * iTrip.z;
  float roll = sin(uTime * 1.1 + iPlace.w) * 0.05 - (iTrip.w > 0.0 ? 0.08 : 0.0);
  vec3 p = position;
  // At anchor the sails are furled to the yard.
  if (aPart > 4.5 && aPart < 5.5 && iTrip.w <= 0.0) p = vec3(p.x, mix(p.y, 0.92 - abs(p.x) * 0.5, 0.88), p.z * 0.25);
  p.yz = mat2(cos(roll), sin(roll), -sin(roll), cos(roll)) * p.yz;
  p *= iTrip.x * here;
  float c = cos(turn);
  float s = sin(turn);
  vec3 w = vec3(at.x + c * p.x - s * p.z, p.y, at.y + s * p.x + c * p.z);
  #ifndef CAST
    vN = normalize(vec3(c * normal.x - s * normal.z, normal.y, s * normal.x + c * normal.z));
    vWorld = w;
    vInfo = vec3(aPart, iPlace.w, 14.0);
    w.y -= curveDrop(w.xz);
    vBent = w;
  #endif
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}
`;

export interface CityShips {
  group: Group;
  casters: Group;
  setState(state: CityState): void;
  dispose(): void;
}

export function createCityShips(plan: CityPlan, frame: CityFrame, ground: CityGround, shared: Record<string, IUniform>): CityShips {
  const rnd = mulberry32(hashStringSeed(`${plan.id}-ships`));
  const u = frame.units(1);
  const place: number[] = [];
  const trip: number[] = [];
  const deep = (x: number, z: number, m: number) => ground.shoreAt(x, z) < -m;
  const add = (x: number, z: number, heading: number, metres: number, rank: number, run: number, speed: number) => {
    place.push(x, z, heading, Math.floor(rnd() * 97));
    trip.push(metres * 1.7 * u, rank, run, speed);
  };
  for (const v of plan.vessels) {
    const p = frame.toPage(v.position[0], v.position[1]);
    add(p.x, p.z, rnd() * 6, v.kind === 'dromon' ? 42 : 30, 0.02, 0, 0);
  }
  for (let k = 0, tries = 0; k < 190 && tries < 20000; tries++) {
    const x = (rnd() - 0.55) * frame.width * 0.9;
    const z = (rnd() - 0.45) * frame.depth;
    if (!deep(x, z, 48)) continue;
    const inshore = !deep(x, z, 310);
    if (!inshore && rnd() > 0.3) continue;
    let heading = rnd() * Math.PI * 2;
    let run = 0;
    if (rnd() < 0.5) {
      // Find a clear reach of water to sail.
      for (let t = 0; t < 10; t++) {
        heading = rnd() * Math.PI * 2;
        const r = (0.05 + rnd() * 0.16) * 1;
        const ok = [-1, -0.6, -0.3, 0.3, 0.6, 1].every((f) => deep(x + Math.cos(heading) * r * f, z + Math.sin(heading) * r * f, 45));
        if (ok) {
          run = r;
          break;
        }
      }
    }
    add(x, z, heading, 20 + rnd() * 16, 0.04 + rnd() * 0.92, run, run > 0 ? 0.012 / run / 4 : 0);
    k++;
  }
  // Moored in rows inside the harbours, sterns to the quay.
  for (const f of plan.features) {
    if (f.kind !== 'harbour' || !f.ring) continue;
    const pts = f.ring.map((p) => frame.toPage(p[0], p[1]));
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      for (let d = 26 * u; d < len; d += 30 * u) {
        const px = a.x + ((b.x - a.x) * d) / len;
        const pz = a.z + ((b.z - a.z) * d) / len;
        const l = Math.hypot(cx - px, cz - pz) || 1;
        const x = px + ((cx - px) / l) * 34 * u;
        const z = pz + ((cz - pz) / l) * 34 * u;
        if (rnd() < 0.7) add(x, z, Math.atan2(cz - pz, cx - px), 18 + rnd() * 9, 0.08 + rnd() * 0.85, 0, 0);
      }
    }
  }
  const shape = ship();
  const g = new InstancedBufferGeometry();
  for (const n of ['position', 'normal', 'aPart']) g.setAttribute(n, shape.getAttribute(n));
  g.setAttribute('iPlace', new InstancedBufferAttribute(new Float32Array(place), 4));
  g.setAttribute('iTrip', new InstancedBufferAttribute(new Float32Array(trip), 4));
  g.instanceCount = place.length / 4;
  const own = { uTrade: { value: 0.2 }, uUnit: { value: u }, uTime: shared.uTime };
  const material = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CITY_BUILT_FRAG, uniforms: { ...shared, ...own }, side: 2 });
  const cast = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: CAST_ONLY_FRAG, uniforms: own, defines: { CAST: '' }, side: 2 });
  const group = new Group();
  const casters = new Group();
  const mesh = new Mesh(g, material);
  const shadow = new Mesh(g, cast);
  mesh.frustumCulled = shadow.frustumCulled = false;
  group.add(mesh);
  casters.add(shadow);
  return {
    group,
    casters,
    setState(state) {
      own.uTrade.value = Math.min(1, 0.06 + sampleKeyframes(plan.population, state.year) / 420000);
    },
    dispose() {
      g.dispose();
      shape.dispose();
      material.dispose();
      cast.dispose();
    },
  };
}
