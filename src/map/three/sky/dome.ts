/**
 * The sky behind everything: the shared air table, the sun or moon with its
 * aureole, high thin cirrus, and by night the stars and the Milky Way.
 */
import { BackSide, GLSL3, Mesh, ShaderMaterial, SphereGeometry, type IUniform, type PerspectiveCamera } from 'three';
import { NOISE_GLSL, SKY_GLSL } from '../gpu/glsl';

const VERT = /* glsl */ `
out vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0);
  gl_Position = p.xyww;
}
`;

const FRAG = /* glsl */ `
precision highp float;
in vec3 vDir;
layout(location = 0) out vec4 outColor;
${NOISE_GLSL}
${SKY_GLSL}
uniform float uCirrus;
uniform float uHigh;   // 0 near the ground … 1 above the air
void main() {
  vec3 d = normalize(vDir);
  float above = asin(clamp(d.y, -1.0, 1.0)) + uHorizonDip;
  vec3 col = skyRadiance(d);
  float mu = dot(d, uSunDir);
  float clear = smoothstep(-0.004, 0.02, above);

  float ang = acos(clamp(mu, -1.0, 1.0));
  float disc = 1.0 - smoothstep(0.0125, 0.0145, ang);
  float moon = smoothstep(0.5, 0.95, uNight);
  if (moon < 1.0) {
    col += uSunColor * (disc * 26.0 + exp(-ang * 26.0) * 0.55 + exp(-ang * 7.0) * 0.075) * clear * (1.0 - moon);
  }
  if (moon > 0.0) {
    // A full moon with its seas.
    vec3 r = normalize(cross(uSunDir, vec3(0.0, 1.0, 0.0)));
    vec3 u = cross(r, uSunDir);
    vec2 m = vec2(dot(d, r), dot(d, u)) / 0.021;
    float rim = 1.0 - smoothstep(0.94, 1.0, length(m));
    float seas = 0.72 + 0.42 * fbm(m * 1.9 + 4.0, 4);
    col += vec3(1.0, 0.97, 0.9) * rim * seas * 1.9 * moon * clear;
    col += uSunColor * (exp(-ang * 16.0) * 0.30 + exp(-ang * 4.0) * 0.05) * moon * clear;
  }
  float dark = max(smoothstep(0.25, 0.9, uNight), uHigh * 0.7 * smoothstep(0.12, 0.5, above));
  if (dark > 0.0 && above > 0.0) {
    // Stars on a cube-face grid, so they stay points anywhere in the sky.
    vec3 a = abs(d);
    vec2 f = a.x > a.y && a.x > a.z ? d.yz / a.x : a.y > a.z ? d.xz / a.y : d.xy / a.z;
    float face = a.x > a.y && a.x > a.z ? 1.0 : a.y > a.z ? 2.0 : 3.0;
    vec3 stars = vec3(0.0);
    for (int k = 0; k < 2; k++) {
      vec2 g = f * (k == 0 ? 62.0 : 150.0) + face * 19.0;
      vec2 id = floor(g);
      vec2 h = hash22(id + float(k) * 71.0);
      float mag = pow(hash12(id * 1.31 + 3.0), k == 0 ? 9.0 : 6.0);
      float s = exp(-dot(fract(g) - 0.2 - h * 0.6, fract(g) - 0.2 - h * 0.6) * (k == 0 ? 260.0 : 120.0));
      float twinkle = 0.8 + 0.2 * sin(uTime * (1.5 + h.x * 3.0) + h.y * 40.0);
      stars += mix(vec3(1.0, 0.82, 0.66), vec3(0.72, 0.84, 1.0), h.x) * s * mag * twinkle * (k == 0 ? 2.6 : 0.9);
    }
    float band = exp(-pow(dot(d, normalize(vec3(0.45, 0.35, -0.82))) * 3.4, 2.0));
    vec3 way = vec3(0.50, 0.58, 0.82) * band * pow(fbm(d.xz * 5.0 + d.y * 3.0, 5), 2.4) * 0.34;
    col += (stars + way) * dark * smoothstep(0.0, 0.25, above) * (1.0 - moon * 0.35) * (1.0 - disc);
  }
  if (uCirrus > 0.0 && d.y > 0.02) {
    vec2 p = d.xz / (d.y + 0.12);
    float streak = fbm(ROT * p * vec2(0.55, 2.6) + vec2(uTime * 0.0035, fbm(p * 0.7, 3) * 2.2), 5);
    float c = smoothstep(0.50, 0.86, streak + uCirrus * 0.16) * smoothstep(0.02, 0.2, d.y) * (1.0 - uHigh);
    vec3 lit = uSunColor * (0.10 + 0.32 * pow(max(mu, 0.0), 6.0)) + uAmbientSky * 0.55;
    col = mix(col, lit, c * 0.5);
  }
  outColor = vec4(col, 1.0);
}
`;

export interface SkyDome {
  mesh: Mesh;
  setClouds(amount: number): void;
  update(camera: PerspectiveCamera, high: number): void;
  dispose(): void;
}

export function createSkyDome(shared: Record<string, IUniform>): SkyDome {
  const own = { uCirrus: { value: 0.4 }, uHigh: { value: 0 } };
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { ...shared, ...own },
    side: BackSide,
    depthWrite: false,
  });
  const geometry = new SphereGeometry(1, 64, 40);
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 900; // after the ground: only the open sky is shaded
  return {
    mesh,
    setClouds(amount) {
      own.uCirrus.value = 0.35 + amount * 0.6;
    },
    update(_camera, high) {
      own.uHigh.value = high;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
