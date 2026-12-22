/**
 * The air. A small physical model (Rayleigh, Mie and ozone, single scattering
 * plus a multiple-scattering estimate) is ray-marched into a lookup table each
 * time the light or the altitude changes; the sky dome, the haze over
 * distance, the sea's reflections and the clouds all read that one table, so
 * they always agree.
 *
 * The era moods (src/data/moods.json) steer it: where the sun or moon stands,
 * how hazy the air is, and a tint toward the authored sky colours.
 *
 * The world's horizon is closer than the real one (curvature.ts), so the table
 * is addressed by the angle above the *rendered* horizon.
 */
import { Color, HalfFloatType, LinearFilter, Vector2, Vector3, Vector4, WebGLRenderTarget, type Texture, type WebGLRenderer } from 'three';
import type { Mood } from '../../../lib/mood';
import { curvatureUniforms } from '../curvature';
import { GROUND_H, GROUND_W } from '../geo';
import { passMaterial, runPass } from '../gpu/pass';

const LUT_W = 192;
const LUT_H = 128;

const LUT_FRAG = /* glsl */ `
uniform float uSunElev;
uniform vec2 uAltKm;      // camera, ground
uniform float uMie;
uniform vec3 uTintZenith;
uniform vec3 uTintHorizon;
uniform vec3 uTintGlow;
uniform float uTintMix;
uniform float uGain;
layout(location = 0) out vec4 outC;
const float RE = 6371.0;
const float RA = 6471.0;
const vec3 BR = vec3(5.8, 13.5, 33.1) * 1e-3;
const vec3 BO = vec3(0.65, 1.88, 0.085) * 1e-3;
const float BM = 3.9e-3;
vec2 ball(vec3 o, vec3 d, float r) {
  float b = dot(o, d);
  float c = dot(o, o) - r * r;
  float h = b * b - c;
  if (h < 0.0) return vec2(1e9, -1e9);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}
vec3 density(float h) {
  return vec3(exp(-h / 8.0), exp(-h / 1.3) * uMie, max(0.0, 1.0 - abs(h - 25.0) / 15.0));
}
vec3 extinction(vec3 od) { return BR * od.x + vec3(BM * 1.11) * od.y + BO * od.z; }
vec3 lightT(vec3 p, vec3 s) {
  vec2 g = ball(p, s, RE - 1.0);
  if (g.x > 0.0 && g.x < 1e8) return vec3(0.0);
  float t = ball(p, s, RA).y;
  vec3 od = vec3(0.0);
  float dt = t / 10.0;
  for (int i = 0; i < 10; i++) od += density(length(p + s * dt * (float(i) + 0.5)) - RE) * dt;
  return exp(-extinction(od));
}
void main() {
  bool ground = vUv.y > 0.5;
  float v = fract(vUv.y * 2.0);
  float az = clamp((vUv.x * ${LUT_W.toFixed(1)} - 0.5) / ${(LUT_W - 1).toFixed(1)}, 0.0, 1.0) * 3.14159265;
  float w = v * 2.0 - 1.0;
  float above = sign(w) * w * w * 1.5707963;    // angle above the horizon
  float alt = ground ? uAltKm.y : uAltKm.x;
  float e = above - acos(RE / (RE + alt));
  vec3 o = vec3(0.0, RE + alt, 0.0);
  vec3 d = vec3(cos(e) * cos(az), sin(e), cos(e) * sin(az));
  vec3 s = vec3(cos(uSunElev), sin(uSunElev), 0.0);
  vec2 a = ball(o, d, RA);
  vec2 g = ball(o, d, RE);
  float t0 = max(0.0, a.x);
  float t1 = g.x > 0.0 && g.x < 1e8 ? g.x : a.y;
  vec3 L = vec3(0.0);
  if (t1 > t0) {
    float mu = dot(d, s);
    float pr = 0.0597 * (1.0 + mu * mu);
    const float G = 0.78;
    float pm = 0.1194 * (1.0 - G * G) * (1.0 + mu * mu) / ((2.0 + G * G) * pow(1.0 + G * G - 2.0 * G * mu, 1.5));
    vec3 T = vec3(1.0);
    const int N = 28;
    float len = t1 - t0;
    float prev = 0.0;
    for (int i = 0; i < N; i++) {
      float f = (float(i) + 1.0) / float(N);
      float x = len * f * f;
      float dt = x - prev;
      vec3 p = o + d * (t0 + prev + dt * 0.5);
      prev = x;
      vec3 den = density(length(p) - RE);
      vec3 st = exp(-extinction(den) * dt);
      vec3 lt = lightT(p, s);
      vec3 scat = BR * den.x * pr + vec3(BM * den.y * pm);
      // Light scattered more than once: soft and directionless.
      vec3 multi = (BR * den.x + vec3(BM * den.y)) * 0.075 * mix(lt, vec3(dot(lt, vec3(0.33))), 0.35);
      vec3 src = (scat * lt + multi) / max(extinction(den), vec3(1e-7));
      L += T * src * (1.0 - st);
      T *= st;
    }
  }
  L *= 7.6;
  // Lean toward the era's authored sky.
  vec3 grad = mix(uTintHorizon, uTintZenith, smoothstep(0.0, 0.7, above));
  float mu2 = dot(d, s);
  grad = mix(grad, uTintGlow, pow(max(mu2, 0.0), 8.0) * 0.7);
  float lum = dot(L, vec3(0.2126, 0.7152, 0.0722));
  L = mix(L, grad * lum / max(dot(grad, vec3(0.2126, 0.7152, 0.0722)), 1e-3), uTintMix);
  outC = vec4(max(L * uGain, 0.0), 1.0);
}
`;

/** Sunlight left after crossing the air at an elevation (the shader's twin, sea level). */
export function sunTransmittance(elevationRad: number, mie: number): [number, number, number] {
  const RE = 6371;
  const RA = 6471;
  const s = Math.sin(elevationRad);
  const o = RE + 0.3;
  const t = -o * s + Math.sqrt(o * o * s * s - o * o + RA * RA);
  const od = [0, 0, 0];
  const N = 40;
  const dt = t / N;
  for (let i = 0; i < N; i++) {
    const x = (i + 0.5) * dt;
    const h = Math.max(0, Math.sqrt(o * o + x * x + 2 * o * x * s) - RE);
    od[0] += Math.exp(-h / 8) * dt;
    od[1] += Math.exp(-h / 1.3) * mie * dt;
    od[2] += Math.max(0, 1 - Math.abs(h - 25) / 15) * dt;
  }
  const br = [5.8e-3, 13.5e-3, 33.1e-3];
  const bo = [0.65e-3, 1.88e-3, 0.085e-3];
  return [0, 1, 2].map((c) => Math.exp(-(br[c] * od[0] + 3.9e-3 * 1.11 * od[1] + bo[c] * od[2]))) as [number, number, number];
}

export interface AirUniforms {
  uSkyLut: { value: Texture };
  uSunDir: { value: Vector3 };
  uSunColor: { value: Color };
  uAmbientSky: { value: Color };
  uAmbientGround: { value: Color };
  uHorizonDip: { value: number };
  uHaze: { value: Vector4 };
  uWorldRect: { value: Vector4 };
  /** North-west corner of that rectangle. */
  uWorldOrigin: { value: Vector2 };
  uNight: { value: number };
  uCurveCenter: { value: Vector2 };
  uCurveRadius: { value: number };
  uTime: { value: number };
}

export interface Air {
  uniforms: AirUniforms;
  setMood(mood: Mood): void;
  /** After the camera moved. `reach` = world units the air should stay clear over. */
  setView(altitude: number, reach: number, mistScale: number, mist: number): void;
  /** Re-bake the sky table if anything changed. */
  update(renderer: WebGLRenderer): void;
  dispose(): void;
}

const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** `kmPerUnit` turns the drone's altitude into a physical one, for how dark the sky gets up high. */
export function createAir(options: {
  kmPerUnit: number;
  /** Cloud gathers from `edgeMist[0]` to `[1]` past the edge of `rect` (origin x, z, width, depth). */
  edgeMist?: [number, number];
  rect?: [number, number, number, number];
}): Air {
  const lut = new WebGLRenderTarget(LUT_W, LUT_H * 2, {
    type: HalfFloatType,
    depthBuffer: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: false,
  });
  const u = {
    uSunElev: { value: 0.4 },
    uAltKm: { value: new Vector2(1, 0.2) },
    uMie: { value: 1 },
    uTintZenith: { value: new Color() },
    uTintHorizon: { value: new Color() },
    uTintGlow: { value: new Color() },
    uTintMix: { value: 0.3 },
    uGain: { value: 1 },
  };
  const mat = passMaterial(LUT_FRAG, u);
  const [near, far] = options.edgeMist ?? [-9, 13];
  const uniforms: AirUniforms = {
    uSkyLut: { value: lut.texture },
    uSunDir: { value: new Vector3(0, 1, 0) },
    uSunColor: { value: new Color(1, 1, 1) },
    uAmbientSky: { value: new Color(0.3, 0.4, 0.6) },
    uAmbientGround: { value: new Color(0.1, 0.09, 0.08) },
    uHorizonDip: { value: 0 },
    uHaze: { value: new Vector4(0.01, 3, 0, 0) },
    uWorldRect: { value: new Vector4(options.rect?.[2] ?? GROUND_W, options.rect?.[3] ?? GROUND_H, near, far) },
    uWorldOrigin: { value: new Vector2(options.rect?.[0] ?? 0, options.rect?.[1] ?? 0) },
    uNight: { value: 0 },
    uCurveCenter: curvatureUniforms.uCurveCenter,
    uCurveRadius: curvatureUniforms.uCurveRadius,
    uTime: { value: 0 },
  };
  let dirty = true;
  let density = 1;
  let view = { altitude: 10, reach: 60, mistScale: 0.3, mist: 0 };

  const applyView = () => {
    const R = curvatureUniforms.uCurveRadius.value;
    uniforms.uHorizonDip.value = Math.acos(R / (R + Math.max(0, view.altitude)));
    uniforms.uHaze.value.set(density / view.reach, 1 / view.mistScale, view.mist * density, 0);
    const km = 0.4 + view.altitude * options.kmPerUnit;
    if (Math.abs(km - u.uAltKm.value.x) / u.uAltKm.value.x > 0.01) {
      u.uAltKm.value.x = km;
      dirty = true;
    }
  };

  return {
    uniforms,
    setMood(mood) {
      const day = 1 - mood.night;
      const elev = (mood.keyAltitudeDeg * Math.PI) / 180;
      const mie = 0.55 + 1.5 * mood.hazeDensity ** 2 * 0.6;
      u.uSunElev.value = elev;
      u.uMie.value = mie;
      u.uTintZenith.value.setRGB(...mood.skyZenith);
      u.uTintHorizon.value.setRGB(...mood.skyHorizon);
      u.uTintGlow.value.setRGB(...mood.skyGlow);
      u.uTintMix.value = 0.16 + 0.42 * mood.clouds ** 3 + mood.night * 0.5;
      // By night the "sun" is the moon: the same air, far less light.
      const power = Math.exp(Math.log(0.05) * Math.max(0, mood.night - 0.15) * 1.18);
      u.uGain.value = power * (0.75 + 0.25 * mood.keyIntensity / 2.6);
      uniforms.uSunDir.value.set(...mood.keyDir).normalize();
      const [tr, tg, tb] = sunTransmittance(elev, mie * 0.7);
      const kl = Math.max(1e-3, luminance(...mood.keyColor));
      const E = 4.3 * Math.max(power, 0.14 * mood.night) * (mood.keyIntensity / 2.7);
      // Half physical reddening, half the era's authored light colour.
      uniforms.uSunColor.value.setRGB(
        E * Math.sqrt(tr) * Math.sqrt(mood.keyColor[0] / kl),
        E * Math.sqrt(tg) * Math.sqrt(mood.keyColor[1] / kl),
        E * Math.sqrt(tb) * Math.sqrt(mood.keyColor[2] / kl),
      );
      // Moonlit nights are painted, not metered: the ground keeps its shapes.
      const amb = 1.05 * mood.ambientIntensity * Math.max(power, 0.17 * mood.night) * (0.55 + 0.45 * day);
      uniforms.uAmbientSky.value.setRGB(...mood.ambientSky).multiplyScalar(amb * 0.5);
      uniforms.uAmbientGround.value.setRGB(...mood.ambientGround).multiplyScalar(amb * 0.5);
      uniforms.uNight.value = mood.night;
      density = mood.hazeDensity;
      dirty = true;
      applyView();
    },
    setView(altitude, reach, mistScale, mist) {
      view = { altitude, reach, mistScale, mist };
      applyView();
    },
    update(renderer) {
      if (!dirty) return;
      dirty = false;
      runPass(renderer, mat, lut);
    },
    dispose() {
      lut.dispose();
      mat.dispose();
    },
  };
}
