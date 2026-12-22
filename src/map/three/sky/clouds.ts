/**
 * Volumetric clouds: a slab of air over the curved ground, ray-marched at a
 * reduced resolution and accumulated over frames. Coverage comes from the
 * same map that casts the clouds' shadows on land and sea, so every cloud
 * stands over its own shadow; a small 3D noise carves the billows.
 *
 * Rays are straight in the rendered (bent) world; the slab follows the bend,
 * so its shells are paraboloids and meet the ray in closed form.
 */
import {
  HalfFloatType,
  LinearFilter,
  Matrix4,
  NearestFilter,
  RGBAFormat,
  RepeatWrapping,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
  WebGL3DRenderTarget,
  WebGLRenderTarget,
  type IUniform,
  type PerspectiveCamera,
  type Texture,
  type WebGLRenderer,
} from 'three';
import { curvatureUniforms } from '../curvature';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL } from '../gpu/glsl';
import { passMaterial, runPass } from '../gpu/pass';


const N3 = 64;

/** 64³ tile: R = billows (inverted Worley fbm), G = fine billows. */
export function createBillowNoise(renderer: WebGLRenderer): WebGL3DRenderTarget {
  const rt = new WebGL3DRenderTarget(N3, N3, N3, {
    type: UnsignedByteType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    wrapS: RepeatWrapping,
    wrapT: RepeatWrapping,
    depthBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.wrapR = RepeatWrapping;
  const z = { value: 0 };
  const m = passMaterial(
    /* glsl */ `
uniform float uZ;
layout(location = 0) out vec4 o;
vec3 h3(vec3 p, float per) {
  p = mod(p, per);
  p = fract(p * vec3(0.1031, 0.1030, 0.0973) + 0.071);
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float worley(vec3 p, float per) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  float d = 9.0;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 r = g + h3(i + g, per) - f;
    d = min(d, dot(r, r));
  }
  return 1.0 - sqrt(min(d, 1.0));
}
void main() {
  vec3 p = vec3(vUv, uZ);
  float a = worley(p * 4.0, 4.0) * 0.6 + worley(p * 8.0, 8.0) * 0.27 + worley(p * 16.0, 16.0) * 0.13;
  float b = worley(p * 8.0 + 3.0, 8.0) * 0.55 + worley(p * 16.0, 16.0) * 0.3 + worley(p * 28.0, 28.0) * 0.15;
  o = vec4(a, b, 0.0, 1.0);
}`,
    { uZ: z },
  );
  for (let k = 0; k < N3; k++) {
    z.value = (k + 0.5) / N3;
    runPass(renderer, m, rt as unknown as WebGLRenderTarget, undefined, k);
  }
  m.dispose();
  return rt;
}

const RAYS_GLSL = /* glsl */ `
uniform vec3 uCam;
uniform mat4 uInvViewProj;
uniform vec2 uNearFar;
vec3 rayDir(vec2 uv) {
  vec4 p = uInvViewProj * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  return normalize(p.xyz / p.w - uCam);
}
float sceneDistance(float z, vec3 dir, vec3 fwd) {
  float ndc = z * 2.0 - 1.0;
  float vz = 2.0 * uNearFar.x * uNearFar.y / (uNearFar.y + uNearFar.x - ndc * (uNearFar.y - uNearFar.x));
  return z >= 0.99999 ? 1e6 : vz / max(dot(dir, fwd), 1e-4);
}
`;

const MARCH_FRAG = /* glsl */ `
${CURVE_GLSL}
${NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
${RAYS_GLSL}
uniform sampler2D tDepth;
uniform sampler3D uBillow;
uniform vec3 uForward;
uniform float uFrame;
uniform vec4 uSlab;       // base, top, billow size, density
uniform vec2 uFade;       // near fade start/end around the camera
layout(location = 0) out vec4 outCloud;   // premultiplied light, transmittance
layout(location = 1) out vec4 outWhere;   // distance the cloud sits at

/** Parameters t where the ray meets the shell y = h of the curved world. */
vec2 shell(vec3 o, vec3 d, float h) {
  float k = 1.0 / (2.0 * uCurveRadius);
  vec2 q = o.xz - uCurveCenter;
  float a = k * dot(d.xz, d.xz);
  float b = d.y + 2.0 * k * dot(q, d.xz);
  float c = o.y - h + k * dot(q, q);
  if (a < 1e-9) { float t = -c / (abs(b) < 1e-7 ? 1e-7 : b); return vec2(t, 1e9); }
  float D = b * b - 4.0 * a * c;
  if (D < 0.0) return vec2(1e9, -1e9);
  float s = sqrt(D);
  return vec2((-b - s) / (2.0 * a), (-b + s) / (2.0 * a));
}

float density(vec3 p, float lod, float away, out float h) {
  // p: unbent
  h = (p.y - uSlab.x) / (uSlab.y - uSlab.x);
  if (h <= 0.0 || h >= 1.0) return 0.0;
  float cover = cloudCover(p.xz);
  if (cover <= 0.003) return 0.0;
  // Flat base, a crown as high as the cloud is thick.
  float crown = 0.18 + 0.82 * cover;
  float body = cover * smoothstep(0.0, 0.09, h) * (1.0 - smoothstep(crown * 0.35, crown, h));
  if (body <= 0.0) return 0.0;
  vec3 q = vec3(p.xz + uCloudDrift * 1.3, p.y * 1.25).xzy / uSlab.z;
  // Billows smaller than a pixel settle to their average.
  float n = mix(texture(uBillow, q).r, 0.56, away * 0.6);
  float d = body - (1.0 - n) * mix(0.70, 0.46, h);
  if (d <= 0.0) return 0.0;
  // Edges fray into small billows, and those into wisps close by.
  float f = mix(texture(uBillow, q * 3.3 + 0.21).g, 0.52, away);
  d -= (1.0 - f) * 0.30 * (1.0 - smoothstep(0.0, 0.55, d));
  if (lod < 1.0 && d > 0.0) {
    float w = texture(uBillow, q * 11.0 + 0.57).g;
    d -= (1.0 - w) * 0.14 * (1.0 - lod) * (1.0 - smoothstep(0.0, 0.4, d));
  }
  return max(d, 0.0) * uSlab.w;
}

float hg(float mu, float g) { return 0.0796 * (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5); }

void main() {
  vec3 dir = rayDir(vUv);
  float solid = sceneDistance(texture(tDepth, vUv).r, dir, uForward);
  vec3 o = uCam;
  float camH = o.y + curveDrop(o.xz);
  vec2 base = shell(o, dir, uSlab.x);
  vec2 top = shell(o, dir, uSlab.y);
  float t0;
  float t1;
  if (camH > uSlab.y) {
    if (top.y < top.x || top.y < 0.0) { outCloud = vec4(0.0, 0.0, 0.0, 1.0); outWhere = vec4(0.0); return; }
    t0 = max(top.x, 0.0);
    t1 = base.x > 0.0 && base.x < 1e8 ? base.x : top.y;
  } else if (camH < uSlab.x) {
    t0 = base.y;
    t1 = top.y;
    if (t0 <= 0.0) { outCloud = vec4(0.0, 0.0, 0.0, 1.0); outWhere = vec4(0.0); return; }
  } else {
    t0 = 0.0;
    t1 = base.x > 0.0 && base.x < 1e8 ? base.x : top.y;
  }
  float reach = 3.2 / uHaze.x;
  t1 = min(min(t1, solid), t0 + reach);
  if (t1 <= t0) { outCloud = vec4(0.0, 0.0, 0.0, 1.0); outWhere = vec4(0.0); return; }

  float mu = dot(dir, uSunDir);
  float phase = mix(hg(mu, -0.18), hg(mu, 0.72), 0.55) + 0.05;
  vec3 light = vec3(0.0);
  float T = 1.0;
  float where_ = 0.0;
  float wsum = 0.0;
  float span = t1 - t0;
  float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy + uFrame * 5.588238, vec2(0.06711056, 0.00583715))));
  float thick = uSlab.y - uSlab.x;
  // Even steps through a thin crossing, growing steps along a grazing one.
  float grow = clamp(span / (thick * 6.0), 1.0, 2.6);
  float prev = 0.0;
  float ls = thick * 0.16;
  // Looking straight through a thin layer needs few steps, skimming along it many.
  int steps = int(clamp(span / thick * 11.0, 10.0, float(STEPS)));
  for (int i = 0; i < steps; i++) {
    float u = (float(i) + 1.0) / float(steps);
    float x = span * pow(u, grow);
    float dt = x - prev;
    float t = t0 + prev + dt * jit;
    prev = x;
    vec3 b = o + dir * t;
    vec3 p = vec3(b.x, b.y + curveDrop(b.xz), b.z);
    float lod = smoothstep(6.0, 26.0, t / uSlab.z * 0.5);
    float h;
    float away = smoothstep(14.0, 42.0, t / uSlab.z);
    float d = density(p, lod, away, h);
    if (d <= 0.0) continue;
    d *= smoothstep(uFade.x, uFade.y, t);
    // Toward the sun: a few growing steps are enough to shade the billows.
    float od = 0.0;
    float s = ls * (0.5 + jit * 0.5);
    for (int k = 0; k < 4; k++) {
      float hh;
      od += density(p + uSunDir * s, 1.0, 1.0, hh) * ls * (1.0 + float(k));
      s += ls * (1.4 + float(k));
    }
    // Light scattered many times inside keeps thick cloud from going black.
    float beer = exp(-od) * 0.72 + exp(-od * 0.24) * 0.28;
    float powder = 1.0 - exp(-d * thick * 0.9) * 0.55;
    vec3 sun = uSunColor * beer * powder * phase * 7.0;
    vec3 sky = mix(uAmbientGround * 0.55 + uAmbientSky * 0.32, uAmbientSky * 1.05, h);
    float a = 1.0 - exp(-d * dt);
    light += T * a * (sun + sky);
    where_ += t * T * a;
    wsum += T * a;
    T *= 1.0 - a;
    if (T < 0.012) { T = 0.0; break; }
  }
  float at = wsum > 0.0 ? where_ / wsum : t0;
  // The cloud stands in the same air as the land below it.
  vec3 airT = airTransmittance(at, uCam.y, (uSlab.x + uSlab.y) * 0.5);
  light = light * airT + hazeRadiance(dir) * (1.0 - airT) * (1.0 - T);
  outCloud = vec4(light, T);
  outWhere = vec4(at, 0.0, 0.0, 1.0);
}
`;

const RESOLVE_FRAG = /* glsl */ `
${RAYS_GLSL}
uniform sampler2D tNow;
uniform sampler2D tWhere;
uniform sampler2D tPast;
uniform mat4 uPrevViewProj;
uniform vec3 uCurveNow;    // centre x, z, radius
uniform vec3 uCurvePrev;
uniform float uKeep;
layout(location = 0) out vec4 o;
float drop(vec2 xz, vec3 c) { vec2 d = xz - c.xy; return dot(d, d) / (2.0 * c.z); }
void main() {
  vec4 now = texture(tNow, vUv);
  vec2 px = 1.0 / vec2(textureSize(tNow, 0));
  vec4 lo = now;
  vec4 hi = now;
  vec4 mean = now;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    if (x == 0 && y == 0) continue;
    vec4 s = texture(tNow, vUv + vec2(float(x), float(y)) * px);
    lo = min(lo, s);
    hi = max(hi, s);
    mean += s;
  }
  mean /= 9.0;
  float t = texture(tWhere, vUv).r;
  vec3 p = uCam + rayDir(vUv) * max(t, 0.1);
  p.y += drop(p.xz, uCurveNow) - drop(p.xz, uCurvePrev);
  vec4 q = uPrevViewProj * vec4(p, 1.0);
  vec2 uv = q.xy / q.w * 0.5 + 0.5;
  bool inside = q.w > 0.0 && all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)));
  vec4 past = clamp(texture(tPast, uv), mix(mean, lo, 1.25), mix(mean, hi, 1.25));
  o = inside ? mix(mix(now, mean, 0.35), past, uKeep) : mean;
}
`;

export interface CloudSettings {
  /** Fraction of the render resolution. */
  scale: number;
  steps: number;
}

export interface Clouds {
  /** Ray-march into a texture: rgb = light, a = transmittance. */
  render(renderer: WebGLRenderer, camera: PerspectiveCamera, depth: Texture, width: number, height: number): Texture;
  setQuality(s: CloudSettings): void;
  uniforms: { uSlab: { value: Vector4 }; uFade: { value: Vector2 } };
  /** Forget the past (after a cut). */
  reset(): void;
  dispose(): void;
}

export function createClouds(shared: Record<string, IUniform>, billow: Texture, slab: Vector4, initial: CloudSettings): Clouds {
  let settings = initial;
  let now: WebGLRenderTarget | null = null;
  let past: WebGLRenderTarget | null = null;
  let next: WebGLRenderTarget | null = null;
  let w = 0;
  let h = 0;
  let frame = 0;
  let fresh = true;
  const prevViewProj = new Matrix4();
  const viewProj = new Matrix4();
  const inv = new Matrix4();
  const curveNow = new Vector3();
  const curvePrev = new Vector3();
  const camPos = new Vector3();
  const forward = new Vector3();
  const nearFar = new Vector2();
  const rays = { uCam: { value: camPos }, uInvViewProj: { value: inv }, uNearFar: { value: nearFar } };
  const own = { uSlab: { value: slab }, uFade: { value: new Vector2(0.05, 0.6) } };
  const depthU = { value: null as Texture | null };
  const frameU = { value: 0 };
  const makeMarch = () =>
    passMaterial(
      MARCH_FRAG,
      { ...shared, ...rays, ...own, tDepth: depthU, uBillow: { value: billow }, uForward: { value: forward }, uFrame: frameU },
      { STEPS: settings.steps },
    );
  let march = makeMarch();
  const resolveU = {
    tNow: { value: null as Texture | null },
    tWhere: { value: null as Texture | null },
    tPast: { value: null as Texture | null },
    uPrevViewProj: { value: prevViewProj },
    uCurveNow: { value: curveNow },
    uCurvePrev: { value: curvePrev },
    uKeep: { value: 0.88 },
  };
  const resolve = passMaterial(RESOLVE_FRAG, { ...rays, ...resolveU });

  const free = () => {
    now?.dispose();
    past?.dispose();
    next?.dispose();
    now = past = next = null;
  };
  const alloc = (cw: number, ch: number) => {
    free();
    const make = (count: number) =>
      new WebGLRenderTarget(cw, ch, { type: HalfFloatType, count, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false });
    now = make(2);
    now.textures[1].minFilter = NearestFilter;
    now.textures[1].magFilter = NearestFilter;
    past = make(1);
    next = make(1);
    w = cw;
    h = ch;
    fresh = true;
  };

  return {
    uniforms: own,
    setQuality(s) {
      if (s.steps !== settings.steps) {
        settings = s;
        march.dispose();
        march = makeMarch();
      }
      settings = s;
    },
    reset() {
      fresh = true;
    },
    render(renderer, camera, depth, width, height) {
      const cw = Math.max(8, Math.round(width * settings.scale));
      const ch = Math.max(8, Math.round(height * settings.scale));
      if (cw !== w || ch !== h || !now) alloc(cw, ch);
      viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      inv.copy(viewProj).invert();
      camPos.copy(camera.position);
      camera.getWorldDirection(forward);
      nearFar.set(camera.near, camera.far);
      const c = curvatureUniforms.uCurveCenter.value;
      curveNow.set(c.x, c.y, curvatureUniforms.uCurveRadius.value);
      depthU.value = depth;
      frame = (frame + 1) % 64;
      frameU.value = frame;
      runPass(renderer, march, now!);
      if (fresh) {
        prevViewProj.copy(viewProj);
        curvePrev.copy(curveNow);
      }
      resolveU.uKeep.value = fresh ? 0 : 0.88;
      fresh = false;
      resolveU.tNow.value = now!.textures[0];
      resolveU.tWhere.value = now!.textures[1];
      resolveU.tPast.value = past!.texture;
      runPass(renderer, resolve, next!);
      [past, next] = [next, past];
      prevViewProj.copy(viewProj);
      curvePrev.copy(curveNow);
      return past!.texture;
    },
    dispose() {
      free();
      march.dispose();
      resolve.dispose();
    },
  };
}
