/**
 * Ships on the sea lanes: lateen-rigged traders sailing out and home along the
 * lanes in sea-lanes.json, each trailing a wake. They come and go with the
 * years their lane was Roman.
 */
import { DynamicDrawUsage, GLSL3, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, PlaneGeometry, ShaderMaterial, Vector3, type IUniform, type PerspectiveCamera } from 'three';
import type { SeaLane } from '../../../data/schema';
import { mulberry32 } from '../../../lib/prng';
import { lonLatToGround } from '../geo';
import { CURVE_GLSL, NOISE_GLSL, SKY_GLSL } from '../gpu/glsl';
import { ship } from './parts';
import { BUILT_FRAG } from './towns';

const VERT = /* glsl */ `
precision highp float;
in float aPart;
in vec4 iPlace;  // x, z, heading, seed
in float iScale;
${CURVE_GLSL}
uniform float uTime;
out vec3 vN;
out vec3 vBent;
out vec3 vLocal;
out vec4 vInfo;
out float vSun;
void main() {
  float roll = sin(uTime * 1.1 + iPlace.w) * 0.07 - 0.10;
  float pitch = sin(uTime * 0.8 + iPlace.w * 1.7) * 0.05;
  vec3 p = position;
  vec3 n = normal;
  p.yz = mat2(cos(roll), sin(roll), -sin(roll), cos(roll)) * p.yz;
  n.yz = mat2(cos(roll), sin(roll), -sin(roll), cos(roll)) * n.yz;
  p.xy = mat2(cos(pitch), sin(pitch), -sin(pitch), cos(pitch)) * p.xy;
  float c = cos(iPlace.z);
  float s = sin(iPlace.z);
  p *= iScale;
  vec2 at = iPlace.xy + vec2(c * p.x + s * p.z, -s * p.x + c * p.z);
  vN = normalize(vec3(c * n.x + s * n.z, n.y, -s * n.x + c * n.z));
  vLocal = p;
  vInfo = vec4(aPart, iPlace.w, max(p.y, 0.0), 0.02);
  vSun = 1.0;
  vBent = vec3(at.x, p.y - curveDrop(at), at.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(vBent, 1.0);
}
`;

const WAKE_VERT = /* glsl */ `
precision highp float;
in vec4 iPlace;
in float iScale;
${CURVE_GLSL}
out vec2 vW;
out vec3 vBent;
void main() {
  // position.x: 0 at the bow … 1 far astern; position.y: −1 … 1 across.
  vW = position.xy;
  vec2 p = vec2(0.45 - position.x * 5.0, position.y * (0.12 + position.x * 0.85)) * iScale;
  float c = cos(iPlace.z);
  float s = sin(iPlace.z);
  vec2 at = iPlace.xy + vec2(c * p.x + s * p.y, -s * p.x + c * p.y);
  vBent = vec3(at.x, 0.0008 - curveDrop(at), at.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(vBent, 1.0);
}
`;
const WAKE_FRAG = /* glsl */ `
precision highp float;
in vec2 vW;
in vec3 vBent;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
${NOISE_GLSL}
${SKY_GLSL}
void main() {
  float a = abs(vW.y);
  float arms = smoothstep(0.62, 0.9, a) * (1.0 - smoothstep(0.92, 1.0, a));
  float mid = (1.0 - smoothstep(0.0, 0.22, a)) * (1.0 - smoothstep(0.0, 0.6, vW.x));
  float foam = fbm(vec2(vW.x * 26.0 + uTime * 1.2, vW.y * 9.0), 3);
  float k = (arms * 0.55 + mid * 0.7) * (1.0 - vW.x) * smoothstep(0.3, 0.62, foam + 0.12);
  vec3 c = vec3(0.8, 0.84, 0.86) * (uSunColor * max(uSunDir.y, 0.1) * 0.34 + uAmbientSky * 0.8);
  outColor = vec4(applyAir(c, uCam, vBent, 0.0), k * 0.75);
}
`;

export interface Ships {
  group: Group;
  setYear(year: number): void;
  update(camera: PerspectiveCamera, altitude: number, time: number, deltaSeconds: number): void;
  dispose(): void;
}

interface Lane {
  data: SeaLane;
  pts: Array<{ x: number; z: number }>;
  at: number[];
  length: number;
  shown: number;
}

/** Place and heading at distance `d` along a lane (rounded corners by averaging). */
function along(l: Lane, d: number): { x: number; z: number } {
  const t = Math.min(l.length - 1e-4, Math.max(0, d));
  let k = 0;
  while (k < l.pts.length - 2 && l.at[k + 1] <= t) k++;
  const f = (t - l.at[k]) / (l.at[k + 1] - l.at[k]);
  const p = l.pts[k];
  const q = l.pts[k + 1];
  return { x: p.x + (q.x - p.x) * f, z: p.z + (q.z - p.z) * f };
}

export function createShips(lanes: readonly SeaLane[], shared: Record<string, IUniform>): Ships {
  const group = new Group();
  const rnd = mulberry32(330);
  const L: Lane[] = lanes.map((data) => {
    const pts = data.path.map(([lon, lat]) => lonLatToGround(lon, lat));
    const at = [0];
    for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
    return { data, pts, at, length: at[at.length - 1], shown: 0 };
  });
  const fleet = L.flatMap((lane) =>
    Array.from({ length: lane.data.ships }, (_, i) => ({ lane, start: ((i + rnd() * 0.6) / lane.data.ships) * lane.length * 2, speed: 0.016 + rnd() * 0.008, side: (rnd() - 0.5) * 0.5, seed: Math.floor(rnd() * 97) })),
  );
  const place = new InstancedBufferAttribute(new Float32Array(fleet.length * 4), 4);
  const scale = new InstancedBufferAttribute(new Float32Array(fleet.length), 1);
  place.setUsage(DynamicDrawUsage);
  scale.setUsage(DynamicDrawUsage);
  const cam = { value: new Vector3() };
  const uniforms = { ...shared, uCam: cam };
  const instanced = (g: InstancedBufferGeometry) => {
    g.setAttribute('iPlace', place);
    g.setAttribute('iScale', scale);
    g.instanceCount = 0;
    return g;
  };
  const shape = ship();
  const hullG = instanced(new InstancedBufferGeometry());
  for (const n of ['position', 'normal', 'aPart']) hullG.setAttribute(n, shape.getAttribute(n));
  const plane = new PlaneGeometry(1, 2, 8, 4).translate(0.5, 0, 0);
  const wakeG = instanced(new InstancedBufferGeometry());
  wakeG.setAttribute('position', plane.getAttribute('position'));
  wakeG.setIndex(plane.index);
  const hullM = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: VERT, fragmentShader: BUILT_FRAG, uniforms, side: 2 });
  const wakeM = new ShaderMaterial({ glslVersion: GLSL3, vertexShader: WAKE_VERT, fragmentShader: WAKE_FRAG, uniforms, side: 2, transparent: true, depthWrite: false });
  const hulls = new Mesh(hullG, hullM);
  const wakes = new Mesh(wakeG, wakeM);
  hulls.frustumCulled = wakes.frustumCulled = false;
  wakes.renderOrder = 7;
  hulls.renderOrder = 8;
  group.add(wakes, hulls);
  let year = 330;
  let first = true;

  return {
    group,
    setYear(y) {
      year = y;
    },
    update(camera, altitude, time, dt) {
      cam.value.copy(camera.position);
      for (const l of L) {
        const want = year >= l.data.from && year <= l.data.to ? 1 : 0;
        l.shown = first ? want : l.shown + (want - l.shown) * Math.min(1, dt * 0.9);
      }
      first = false;
      group.visible = altitude < 16;
      if (!group.visible) return;
      let n = 0;
      const P = place.array as Float32Array;
      const S = scale.array as Float32Array;
      // Larger than life from high up, so a sail is still a sail.
      const size = 0.024 * Math.min(2.6, 0.8 + altitude * 0.34);
      for (const s of fleet) {
        if (s.lane.shown < 0.02) continue;
        const loop = s.lane.length * 2;
        const d = (s.start + time * s.speed) % loop;
        const out = d < s.lane.length;
        const q = out ? d : loop - d;
        const a = along(s.lane, q - 0.7);
        const b = along(s.lane, q + 0.7);
        const mid = along(s.lane, q);
        const hx = b.x - a.x;
        const hz = b.z - a.z;
        const len = Math.hypot(hx, hz) || 1;
        const x = (a.x + b.x + mid.x * 2) / 4 + (-hz / len) * s.side;
        const z = (a.z + b.z + mid.z * 2) / 4 + (hx / len) * s.side;
        const ends = Math.min(1, Math.min(q, s.lane.length - q) / 0.4);
        P.set([x, z, -Math.atan2(out ? hz : -hz, out ? hx : -hx), s.seed], n * 4);
        S[n] = size * s.lane.shown * ends;
        n++;
      }
      hullG.instanceCount = wakeG.instanceCount = n;
      place.needsUpdate = scale.needsUpdate = true;
    },
    dispose() {
      hullG.dispose();
      wakeG.dispose();
      shape.dispose();
      plane.dispose();
      hullM.dispose();
      wakeM.dispose();
    },
  };
}
