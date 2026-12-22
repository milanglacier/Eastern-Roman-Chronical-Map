/** Tileable noise drawn once on the GPU at startup: sea waves and the cloud map. */
import { HalfFloatType, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping, UnsignedByteType, WebGLRenderTarget, type WebGLRenderer } from 'three';
import { passMaterial, runPass } from './pass';

function tile(renderer: WebGLRenderer, size: number, frag: string, half: boolean): WebGLRenderTarget {
  const rt = new WebGLRenderTarget(size, size, {
    type: half ? HalfFloatType : UnsignedByteType,
    depthBuffer: false,
    minFilter: LinearMipmapLinearFilter,
    magFilter: LinearFilter,
    generateMipmaps: true,
    wrapS: RepeatWrapping,
    wrapT: RepeatWrapping,
  });
  rt.texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const m = passMaterial(frag, {});
  runPass(renderer, m, rt);
  m.dispose();
  return rt;
}

/** RG = surface slope, B = height, A = slope² (what mipmapping hides, for glitter). */
export function createWaveTexture(renderer: WebGLRenderer): WebGLRenderTarget {
  return tile(
    renderer,
    512,
    /* glsl */ `
layout(location = 0) out vec4 o;
float h1(float n) { return fract(sin(n * 127.1) * 43758.5453); }
void main() {
  vec2 slope = vec2(0.0);
  float height = 0.0;
  for (int i = 0; i < 90; i++) {
    float fi = float(i);
    float k = 2.0 + pow(h1(fi + 0.3), 1.7) * 38.0;
    float dir = 0.6 + (h1(fi + 7.7) - 0.5) * 3.4 * (0.35 + 0.65 * h1(fi + 3.1));
    vec2 q = floor(vec2(cos(dir), sin(dir)) * k + 0.5);
    if (dot(q, q) < 1.0) continue;
    float len = length(q);
    float amp = 0.055 / pow(len, 1.45);
    float ph = 6.2831853 * (dot(q, vUv) + h1(fi + 11.3));
    // Sharpened crests.
    float s = sin(ph);
    height += amp * (exp(s) - 1.27);
    slope += amp * exp(s) * cos(ph) * q * 6.2831853;
  }
  slope *= 0.30;
  o = vec4(slope, height * 6.0, dot(slope, slope));
}`,
    true,
  );
}

const TILE_NOISE = /* glsl */ `
vec2 g2(vec2 p, float per) {
  p = mod(p, per);
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  float a = fract((p3.x + p3.y) * p3.z) * 6.2831853;
  return vec2(cos(a), sin(a));
}
float perlin(vec2 p, float per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(dot(g2(i, per), f), dot(g2(i + vec2(1.0, 0.0), per), f - vec2(1.0, 0.0)), u.x),
             mix(dot(g2(i + vec2(0.0, 1.0), per), f - vec2(0.0, 1.0)), dot(g2(i + vec2(1.0, 1.0), per), f - vec2(1.0, 1.0)), u.x), u.y);
}
float worley(vec2 p, float per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float d = 9.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 o = vec2(float(x), float(y));
    vec2 h = 0.5 + 0.42 * g2(i + o, per);
    vec2 r = o + h - f;
    d = min(d, dot(r, r));
  }
  return sqrt(d);
}
`;

/** R = weather systems, G = billowing breakup, B = wisps, A = big billows. */
export function createCloudMap(renderer: WebGLRenderer): WebGLRenderTarget {
  return tile(
    renderer,
    1024,
    /* glsl */ `
layout(location = 0) out vec4 o;
${TILE_NOISE}
void main() {
  vec2 p = vUv;
  vec2 w = vec2(perlin(p * 5.0, 5.0), perlin(p * 5.0 + 2.0, 5.0)) * 0.09;
  float a = 0.0;
  float amp = 0.62;
  float per = 4.0;
  for (int i = 0; i < 6; i++) {
    a += amp * perlin((p + w) * per + float(i) * 3.0, per);
    per *= 2.0;
    amp *= 0.52;
  }
  float b = 0.0;
  amp = 0.55;
  per = 9.0;
  for (int i = 0; i < 5; i++) {
    b += amp * (1.0 - worley((p + w * 0.4) * per, per));
    per *= 2.0;
    amp *= 0.5;
  }
  float c = 0.0;
  amp = 0.5;
  per = 24.0;
  for (int i = 0; i < 5; i++) {
    c += amp * perlin(p * per + 5.0, per);
    per *= 2.0;
    amp *= 0.55;
  }
  o = vec4(clamp(0.5 + a * 0.95, 0.0, 1.0), clamp(b * 0.95, 0.0, 1.0), clamp(0.5 + c, 0.0, 1.0), clamp(1.0 - worley(p * 7.0 + w * 6.0, 7.0), 0.0, 1.0));
}`,
    false,
  );
}

/** R, G = two independent layered noises (as `fbm`), for shaders that need many of them: see TEX_NOISE_GLSL. */
export function createNoiseTexture(renderer: WebGLRenderer): WebGLRenderTarget {
  return tile(
    renderer,
    512,
    /* glsl */ `
layout(location = 0) out vec4 o;
float h(vec2 p, float per, float seed) {
  p = mod(p, per) + seed;
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vn(vec2 p, float per, float seed) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(h(i, per, seed), h(i + vec2(1.0, 0.0), per, seed), f.x), mix(h(i + vec2(0.0, 1.0), per, seed), h(i + vec2(1.0, 1.0), per, seed), f.x), f.y);
}
float layers(float seed) {
  float s = 0.0;
  float a = 0.5;
  float per = 8.0;
  for (int i = 0; i < 6; i++) {
    s += a * vn(vUv * per + float(i) * 0.37, per, seed + float(i) * 19.0);
    a *= 0.5;
    per *= 2.0;
  }
  return s;
}
void main() { o = vec4(layers(3.0), layers(211.0), 0.0, 1.0); }`,
    false,
  );
}
