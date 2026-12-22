/**
 * The face of the earth: one surface for land, sea, lakes and rivers, drawn by
 * the LOD quadtree and lit per pixel from the synthesizer's caches. Because
 * the shoreline is a distance field inside this one shader, coasts are smooth
 * and exact from orbit down to the beach.
 *
 * The empire is light laid on the land: a fine gold frontier with an
 * imperial-purple glow falling off inside it, over land that keeps its own
 * colours. Beyond the frontier the land is a little greyer.
 */
import {
  BufferAttribute,
  Color,
  DynamicDrawUsage,
  Frustum,
  GLSL3,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix4,
  Mesh,
  ShaderMaterial,
  type IUniform,
  type PerspectiveCamera,
  type Texture,
} from 'three';
import { curvatureUniforms } from '../curvature';
import { GROUND_H, GROUND_W } from '../geo';
import { CLOUD_SHADOW_GLSL, CURVE_GLSL, NOISE_GLSL, SKY_GLSL, TEX_NOISE_GLSL } from '../gpu/glsl';
import { CLIP_LEVELS, type TerrainSynth } from './synth';
import { LOD_RANGE, patchInFrustum, selectPatches } from './quadtree';

const GRID = 48;
const MAX_PATCHES = 640;

/** Sampling the synthesizer's caches: macro map under up to four detail tiles. */
export const GROUND_GLSL = /* glsl */ `
uniform sampler2D uMacroGeo;
uniform sampler2D uClipGeo;
uniform vec4 uClip[${CLIP_LEVELS}];
const vec2 WORLD = vec2(${GROUND_W.toFixed(1)}, ${GROUND_H.toFixed(1)});
vec2 mirrorXz(vec2 p) {
  p.x = p.x > WORLD.x ? 2.0 * WORLD.x - p.x : p.x;
  p.y = p.y < 0.0 ? -p.y : (p.y > WORLD.y ? 2.0 * WORLD.y - p.y : p.y);
  return clamp(p, vec2(0.0), WORLD);
}
/** Mirroring flips which way slopes face. */
vec2 mirrorSign(vec2 p) { return vec2(p.x > WORLD.x ? -1.0 : 1.0, p.y < 0.0 || p.y > WORLD.y ? -1.0 : 1.0); }
vec3 clipUv(int k, vec2 xz) {
  vec4 c = uClip[k];
  vec2 t = (xz - c.xy) * c.z;
  vec2 b = abs(t - 0.5) * 2.0;
  float w = c.w * (1.0 - smoothstep(0.84, 0.97, max(b.x, b.y)));
  vec2 e = vec2(0.75) / (vec2(textureSize(uClipGeo, 0)) * 0.5);
  vec2 o = vec2(k == 1 || k == 3 ? 0.5 : 0.0, k > 1 ? 0.5 : 0.0);
  return vec3(o + clamp(t, e, 1.0 - e) * 0.5, w);
}
float clipTexel(int k) { return 1.0 / (uClip[k].z * float(textureSize(uClipGeo, 0).x) * 0.5); }
/** Height, for vertices: 'cell' is the spacing of the vertices around it. */
float groundHeight(vec2 xz, float cell) {
  vec2 uv = mirrorXz(xz) / WORLD;
  float lod = max(0.0, log2(cell * float(textureSize(uMacroGeo, 0).x) / WORLD.x));
  vec4 g = textureLod(uMacroGeo, uv, lod);
  float y = (g.r + g.a) * step(0.0, xz.x);
  for (int k = 0; k < ${CLIP_LEVELS}; k++) {
    vec3 c = clipUv(k, xz);
    if (c.z <= 0.0) continue;
    float w = c.z * (1.0 - smoothstep(3.0, 9.0, cell / clipTexel(k)));
    if (w <= 0.0) continue;
    vec4 t = textureLod(uClipGeo, c.xy, 0.0);
    y = mix(y, t.r + t.a, w);
  }
  return y;
}
`;

/** Shared by both view-dependent lookups of the frontier. */
export const TERRITORY_GLSL = /* glsl */ `
uniform sampler2D uTerritoryA;
uniform sampler2D uTerritoryB;
uniform float uTerritoryMix;
/** Signed distance to the frontier in world units (+ = inside the empire). */
float territory(sampler2D t, vec2 uv) { return (texture(t, uv).r * 255.0 - 128.0) / 127.0 * 4.0; }
`;

/** Sea, lakes and rivers. Needs NOISE, SKY and CLOUD_SHADOW, and `uWaves`. */
export const WATER_GLSL = /* glsl */ `
float ggx(float nh, float a) {
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159 * d * d);
}

/** Sea, lake or river surface. depthM = metres of water, open = 0 river … 1 open sea. */
vec3 waterColor(vec2 xz, vec3 v, float dist, float px, float shore, float depthM, float open, float light, vec3 up) {
  // Three trains of waves; each fades out below a few pixels and becomes glitter.
  vec2 s = vec2(0.0);
  float lost = 0.0006;
  float t = uTime;
  float tile = 0.11;
  vec2 q = xz;
  for (int k = 0; k < 4; k++) {
    float fade = 1.0 - smoothstep(0.004, 0.035, px / tile);
    vec2 w = vec2(0.0);
    if (fade > 0.0) {
      float lod = log2(max(px / tile * 512.0, 1.0));
      vec4 a = textureLod(uWaves, q / tile + t * vec2(0.013, 0.008) * (1.0 + float(k) * 0.4), lod);
      vec4 b = textureLod(uWaves, (ROT * q) / (tile * 1.37) - t * vec2(0.009, 0.012), lod);
      w = a.xy + b.xy * ROT;
    }
    float gain = (k == 0 ? 0.42 : k == 1 ? 0.40 : k == 2 ? 0.20 : 0.07) * mix(0.35, 1.0, open);
    s += w * gain * fade;
    lost += (1.0 - fade) * 0.011 * gain;
    tile *= 3.7;
    q = ROT * q;
  }
  // Wind: some water is ruffled, some lies calm; the sun's path shows it.
  float wind = texture(uCloudMap, xz * vec2(0.031, 0.052) + uTime * 0.0006).r * 0.6 + texture(uCloudMap, xz * vec2(0.13, 0.21) - uTime * 0.001).g * 0.4;
  float calm = smoothstep(0.25, 0.75, wind);
  lost *= mix(0.6, 1.35, calm);
  s *= mix(0.55, 1.15, calm);
  vec3 n = normalize(up + vec3(-s.x, 0.0, -s.y));
  float nv = max(dot(n, v), 0.02);
  float rough = clamp(sqrt(lost * 2.0), 0.045, 0.34);

  // Body: light swallowed by depth, sand showing through in the shallows.
  float shoal = exp(-depthM / 9.0);
  float shelf = exp(-depthM / 75.0);
  vec3 deep = vec3(0.0035, 0.021, 0.052);
  vec3 mid = vec3(0.006, 0.066, 0.108);
  vec3 near_ = vec3(0.036, 0.200, 0.205);
  vec3 body = mix(deep, mid, shelf);
  body = mix(body, near_, shoal * 0.86);
  body = mix(body, vec3(0.32, 0.33, 0.22), exp(-depthM / 2.2) * 0.5);
  body = mix(vec3(0.020, 0.060, 0.058), body, open);
  body *= 0.8 + 0.4 * wind;
  vec3 sunIn = uSunColor * max(uSunDir.y, 0.05) * light;
  vec3 col = body * (sunIn * 0.62 + uAmbientSky * 1.15);
  // Light glowing through the wave faces.
  col += body * uSunColor * light * 0.22 * pow(max(dot(-v, uSunDir) * 0.5 + 0.5, 0.0), 3.0);

  // Seen along its surface a rough sea shows wave faces, not mirrors: the
  // reflection never reaches the horizon's full glare.
  float f = 0.02 + 0.98 * pow(1.0 - nv, 5.0) / (1.0 + rough * 16.0);
  vec3 r = reflect(-v, n);
  float e = max(dot(r, up), 0.05 + rough * 0.9);
  vec3 rl = normalize(vec3(r.x, e, r.z));
  vec3 sky = skyFromGround(rl);
  col = mix(col, sky, clamp(f, 0.0, 1.0));

  vec3 h = normalize(v + uSunDir);
  float nh = max(dot(n, h), 0.0);
  float vh = max(dot(v, h), 0.0);
  float fs = 0.02 + 0.98 * pow(1.0 - vh, 5.0);
  float spec = ggx(nh, max(rough * rough, 0.0035)) * fs / (4.0 * max(nv, 0.12));
  col += uSunColor * min(spec, 36.0) * light * max(uSunDir.y, 0.12) * 0.9;

  // Surf: swells break on the shore; from afar it is a thin bright line.
  float d = -shore;
  if (d < 3.2 && open > 0.5) {
    float nse = fbm(xz * 34.0 + uTime * 0.05, 4);
    float phase = d * 7.0 + nse * 2.6 + uTime * 0.42;
    float crest = pow(0.5 + 0.5 * sin(phase * 3.14159), 9.0);
    float lace = smoothstep(0.42, 0.75, fbm(xz * 330.0 - uTime * 0.12, 3) + crest * 0.3);
    float fine = 1.0 - smoothstep(0.004, 0.016, px);
    float line = 1.0 - smoothstep(0.0, 0.13, d + (nse - 0.5) * 0.16);
    float surf_ = mix(0.24 * (1.0 - smoothstep(0.0, 0.36, d)), max(line * 0.85, crest * lace * (1.0 - smoothstep(0.12, 0.85, d)) * 0.75), fine);
    col = mix(col, vec3(0.78, 0.82, 0.84) * (sunIn * 0.34 + uAmbientSky * 0.8), clamp(surf_, 0.0, 1.0));
  }
  return col;
}
`;

const VERT = /* glsl */ `
precision highp float;
in vec4 iPatch; // x, z, size
${CURVE_GLSL}
${GROUND_GLSL}
uniform vec3 uCam;
out vec3 vWorld;  // unbent
out vec3 vBent;
void main() {
  float cellN = float(${GRID});
  vec2 grid = position.xz * cellN;
  vec2 xz = iPatch.xy + position.xz * iPatch.z;
  float dist = sqrt(dot(xz - uCam.xz, xz - uCam.xz) + uCam.y * uCam.y);
  float morph = smoothstep(0.62, 0.94, dist / (iPatch.z * ${LOD_RANGE.toFixed(2)}));
  xz -= fract(grid * 0.5) * 2.0 * (iPatch.z / cellN) * morph;
  float cell = dist / (${LOD_RANGE.toFixed(2)} * cellN) * 1.4;
  float y = groundHeight(xz, cell);
  vWorld = vec3(xz.x, y, xz.y);
  vBent = vec3(xz.x, y - curveDrop(xz), xz.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(vBent, 1.0);
}
`;

const FRAG = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 vWorld;
in vec3 vBent;
layout(location = 0) out vec4 outColor;
uniform vec3 uCam;
uniform float uPixel;   // world units per pixel at distance 1
uniform sampler2D uMacroColor;
uniform sampler2D uMacroWater;
uniform sampler2D uMacroShadow;
uniform sampler2D uMacroAo;
uniform sampler2D uClipColor;
uniform sampler2D uClipWater;
uniform sampler2D uClipShadow;
uniform sampler2D uDepthTex;
uniform sampler2D uWaves;
${CURVE_GLSL}
${NOISE_GLSL}
${TEX_NOISE_GLSL}
${SKY_GLSL}
${CLOUD_SHADOW_GLSL}
${GROUND_GLSL}
${TERRITORY_GLSL}
uniform float uFrontier;
uniform vec3 uPurple;
uniform vec3 uGold;
uniform vec4 uTowns[24];  // x, z, radius, brightness

${WATER_GLSL}
void main() {
  vec2 xz = vWorld.xz;
  vec3 toCam = uCam - vBent;
  float dist = length(toCam);
  vec3 v = toCam / dist;
  float px = dist * uPixel;

  // ---- caches: the macro map, then finer tiles over it ----
  vec2 muvX = dFdx(xz) / WORLD;
  vec2 muvY = dFdy(xz) / WORLD;
  vec2 muv = mirrorXz(xz) / WORLD;
  vec4 geo = vec4(0.0);
  vec4 col4 = vec4(0.0);
  vec4 wat = vec4(0.0);
  float shadow = 1.0;
  float left = 1.0;
  // Finest first: once a tile covers the pixel, the rest are never read.
  for (int k = ${CLIP_LEVELS - 1}; k >= 0; k--) {
    vec3 c = clipUv(k, xz);
    if (c.z <= 0.0) continue;
    float w = c.z * (1.0 - smoothstep(1.3, 3.2, px / clipTexel(k)));
    if (w <= 0.004) continue;
    float part = left * w;
    geo += textureLod(uClipGeo, c.xy, 0.0) * part;
    col4 += textureLod(uClipColor, c.xy, 0.0) * part;
    wat += textureLod(uClipWater, c.xy, 0.0) * part;
    shadow = min(shadow, mix(1.0, textureLod(uClipShadow, c.xy, 0.0).r, w));
    left -= part;
    if (left < 0.004) break;
  }
  if (left >= 0.004) {
    vec4 g = textureGrad(uMacroGeo, muv, muvX, muvY);
    g.yz *= mirrorSign(xz);
    geo += g * left;
    col4 += textureGrad(uMacroColor, muv, muvX, muvY) * left;
    wat += textureGrad(uMacroWater, muv, muvX, muvY) * left;
  } else {
    float k = 1.0 / (1.0 - left);
    geo *= k; col4 *= k; wat *= k;
  }
  shadow = min(shadow, textureGrad(uMacroShadow, muv, muvX, muvY).r);
  float ao = textureGrad(uMacroAo, muv, muvX, muvY).r;
  vec3 n = normalize(vec3(geo.y, sqrt(max(0.0, 1.0 - geo.y * geo.y - geo.z * geo.z)), geo.z));
  // The curved ground tilts away from the camera.
  vec3 up = normalize(vec3((xz - uCurveCenter) / uCurveRadius, 1.0).xzy);
  vec3 albedo = col4.rgb * col4.rgb;
  float forest = col4.a;
  float shore = xz.x < 0.0 ? -16.0 : (wat.r - 0.5) * 32.0;
  float river = (0.75 - wat.g) * 21.0;

  float light = shadow * cloudShadow(vWorld);
  float aw = max(fwidth(shore) * 0.8, 0.004);
  bool openSea = shore < -aw && !(uNight > 0.02);

  vec3 land = vec3(0.0);
  if (!openSea) {
  // ---- land ----
  float nl = max(dot(n, uSunDir), 0.0);
  float grain = 0.0;
  if (px < 0.0028) {
    // Tilth and scree under the finest tile's resolution.
    float f = 1.0 - smoothstep(0.0008, 0.0028, px);
    grain = (tfbm(xz * 620.0) - 0.5) * f;
    albedo *= 1.0 + grain * 0.7;
    n = normalize(n + vec3(vnoise(xz * 900.0) - 0.5, 0.0, vnoise(xz * 900.0 + 50.0) - 0.5) * 0.35 * f);
    nl = max(dot(n, uSunDir), 0.0);
  }
  float in_ = 0.0;
  float edge = 0.0;
  float ring = 0.0;
  {
    // The frontier wanders a little, as frontiers do.
    vec2 tuv = xz / WORLD;
    float a = territory(uTerritoryA, tuv);
    float b = territory(uTerritoryB, tuv);
    if (min(abs(a), abs(b)) < max(1.6, px * 40.0)) {
      vec2 w = (tfbm2(xz * 1.6) - 0.5) * 0.55;
      a = territory(uTerritoryA, tuv + w / WORLD);
      b = territory(uTerritoryB, tuv + w / WORLD);
    }
    float lw = max(px * 1.35, 0.012);
    in_ = mix(smoothstep(-lw, lw, a), smoothstep(-lw, lw, b), uTerritoryMix);
    edge = mix(1.0 - smoothstep(lw * 0.7, lw * 1.7, abs(a)), 1.0 - smoothstep(lw * 0.7, lw * 1.7, abs(b)), uTerritoryMix);
    float ga = a > 0.0 ? exp(-a / max(0.42, px * 13.0)) : exp(a / max(0.06, px * 3.5)) * 0.6;
    float gb = b > 0.0 ? exp(-b / max(0.42, px * 13.0)) : exp(b / max(0.06, px * 3.5)) * 0.6;
    ring = mix(ga, gb, uTerritoryMix);
    float inRect = step(0.0, min(min(xz.x, xz.y), min(WORLD.x - xz.x, WORLD.y - xz.y)));
    in_ *= inRect; edge *= inRect; ring *= inRect;
  }
  float lumA = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
  vec3 outside = mix(vec3(lumA), albedo, 0.62) * vec3(0.86, 0.89, 0.94);
  vec3 inside = mix(vec3(lumA), albedo, 1.12) * mix(vec3(1.0), vec3(1.10, 0.95, 1.16), 0.55);
  albedo = mix(outside, inside, mix(1.0, in_, uFrontier));
  albedo = mix(albedo, albedo * uPurple * 3.2, ring * 0.62 * uFrontier);

  vec3 amb = mix(uAmbientGround, uAmbientSky, 0.5 + 0.5 * n.y) * (0.25 + 0.75 * ao);
  float back = pow(max(dot(-v, uSunDir), 0.0), 4.0) * forest * 0.35; // light through leaves
  land = albedo * (uSunColor * light * (nl + back) + amb);
  // Bounce from sunlit ground into the shade.
  land += albedo * albedo * uSunColor * uSunDir.y * 0.14 * (1.0 - n.y) * light;
  land = mix(land, uGold * mix(1.25, 0.8, uNight), edge * 0.92 * uFrontier);
  land += uPurple * ring * 0.10 * uFrontier;
  }

  // ---- water ----
  float isLand = smoothstep(-aw, aw, shore);
  float texW = WORLD.x / 5760.0;
  // Streams narrower than the field's pixels still run unbroken.
  float widen = max(min(px / texW * 0.55, 0.9), 0.42);
  float rw = max(fwidth(river) * 0.7, 0.03);
  float isRiver = (1.0 - smoothstep(-rw, rw, river - widen)) * isLand;
  vec3 col = land;
  if (isLand < 0.999) {
    float dm = texture(uDepthTex, muv).r;
    float metres = xz.x < 0.0 ? 3500.0 : min(max(dm * dm * 4000.0, 48.0), 1.2 + shore * shore * 14.0);
    vec3 sea = waterColor(xz, v, dist, px, shore, metres, 1.0, light, up);
    // Wet sand where the surf has been.
    col = mix(sea, col, isLand);
  }
  if (isRiver > 0.001) {
    vec3 rv = waterColor(xz, v, dist, px, -9.0, clamp(-river, 0.0, 3.0) * 12.0 + 5.0, 0.0, mix(light, 1.0, 0.25), up);
    col = mix(col, rv, isRiver * mix(1.0, 0.72, smoothstep(0.03, 0.12, px)));
  }

  // Lamps of the towns by night, spilling onto the ground around them.
  if (uNight > 0.02) {
    vec3 glow = vec3(0.0);
    for (int i = 0; i < 24; i++) {
      vec4 tw = uTowns[i];
      if (tw.w <= 0.0) continue;
      vec2 dv = xz - tw.xy;
      float r2 = dot(dv, dv) / (tw.z * tw.z);
      if (r2 > 14.0) continue;
      // From afar a town is a scatter of sparks; close by its own windows light the streets.
      float far_ = smoothstep(0.0012, 0.006, px);
      float spark = smoothstep(0.50, 0.78, vnoise(xz * 60.0 + tw.x)) * exp(-r2 * 1.5) * 3.2 * far_;
      glow += vec3(1.0, 0.56, 0.22) * tw.w * (exp(-r2 * 2.6) * mix(0.10, 0.22, far_) * mix(0.12, 1.0, isLand) + spark * isLand);
    }
    col += glow * uNight * uNight * 0.6;
  }

  vec3 airT = airTransmittance(dist, uCam.y, vWorld.y);
  col = col * airT + hazeRadiance(-v) * (1.0 - airT);

  // The edge of the known world is lost in cloud.
  float rim = min(min(xz.x + 6.0, xz.y), min(WORLD.x - xz.x, WORLD.y - xz.y));
  float lost = rim < 16.0 ? cloudEdge(xz + (tfbm2(xz * 0.09) - 0.5) * 16.0) : 0.0;
  if (lost > 0.0) {
    float puff = tfbm(xz * 0.22 + uTime * 0.004);
    vec3 bank = (uSunColor * max(uSunDir.y, 0.1) * 0.30 + uAmbientSky * 0.62) * (0.62 + 0.62 * puff);
    bank = bank * airT + hazeRadiance(-v) * (1.0 - airT);
    col = mix(col, bank, smoothstep(0.12, 0.85, lost + (puff - 0.5) * 0.5));
  }
  outColor = vec4(col, 1.0);
}
`;

export interface GroundUniforms {
  uTerritoryA: { value: Texture };
  uTerritoryB: { value: Texture };
  uTerritoryMix: { value: number };
}

export interface Ground {
  mesh: Mesh;
  territory: GroundUniforms;
  /** Choose the patches for this camera. `horizon` = how far ground is visible. */
  update(camera: PerspectiveCamera, horizon: number, viewportHeight: number): void;
  readonly patches: number;
  /** Night lamps: up to 24 towns (x, z, radius, brightness). */
  setTowns(towns: ReadonlyArray<{ x: number; z: number; radius: number; light: number }>): void;
  dispose(): void;
}

export const IMPERIAL_PURPLE = 0x6a2fb0;
export const FRONTIER_GOLD = 0xffc861;

export function createGround(
  synth: TerrainSynth,
  shared: Record<string, IUniform>,
  blankTerritory: Texture,
): Ground {
  const geometry = new InstancedBufferGeometry();
  const verts = new Float32Array((GRID + 1) * (GRID + 1) * 3);
  for (let j = 0, o = 0; j <= GRID; j++) {
    for (let i = 0; i <= GRID; i++) {
      verts[o++] = i / GRID;
      verts[o++] = 0;
      verts[o++] = j / GRID;
    }
  }
  const index: number[] = [];
  for (let j = 0; j < GRID; j++) {
    for (let i = 0; i < GRID; i++) {
      const a = j * (GRID + 1) + i;
      const c = a + GRID + 1;
      // Alternate the diagonal so slopes have no grain.
      if ((i + j) % 2) index.push(a, c, a + 1, a + 1, c, c + 1);
      else index.push(a, c, c + 1, a, c + 1, a + 1);
    }
  }
  geometry.setAttribute('position', new BufferAttribute(verts, 3));
  geometry.setIndex(index);
  const patches = new InstancedBufferAttribute(new Float32Array(MAX_PATCHES * 4), 4);
  patches.setUsage(DynamicDrawUsage);
  geometry.setAttribute('iPatch', patches);
  geometry.instanceCount = 0;

  const towns = { value: Array.from({ length: 24 }, () => [0, 0, 1, 0]).flat() };
  const territory: GroundUniforms = {
    uTerritoryA: { value: blankTerritory },
    uTerritoryB: { value: blankTerritory },
    uTerritoryMix: { value: 0 },
  };
  const own = {
    uCam: { value: { x: 0, y: 0, z: 0 } },
    uPixel: { value: 0.001 },
    uFrontier: { value: 1 },
    uPurple: { value: new Color(IMPERIAL_PURPLE) },
    uGold: { value: new Color(FRONTIER_GOLD) },
    uTowns: { value: new Float32Array(towns.value) },
  };
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { ...shared, ...(synth.uniforms as unknown as Record<string, IUniform>), ...territory, ...own },
  });
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;

  const frustum = new Frustum();
  const m = new Matrix4();
  let count = 0;
  return {
    mesh,
    territory,
    get patches() {
      return count;
    },
    update(camera, horizon, viewportHeight) {
      const p = camera.position;
      own.uCam.value = { x: p.x, y: p.y, z: p.z };
      own.uPixel.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, viewportHeight);
      frustum.setFromProjectionMatrix(m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const c = curvatureUniforms.uCurveCenter.value;
      const visible = patchInFrustum(frustum, { cx: c.x, cz: c.y, radius: curvatureUniforms.uCurveRadius.value }, 2.4);
      count = 0;
      const data = patches.array as Float32Array;
      selectPatches(p, horizon, visible, (x, z, size) => {
        if (count >= MAX_PATCHES) return;
        data[count * 4] = x;
        data[count * 4 + 1] = z;
        data[count * 4 + 2] = size;
        count++;
      });
      geometry.instanceCount = count;
      patches.clearUpdateRanges();
      patches.addUpdateRange(0, count * 4);
      patches.needsUpdate = true;
    },
    setTowns(list) {
      const a = own.uTowns.value;
      a.fill(0);
      list.slice(0, 24).forEach((t, i) => a.set([t.x, t.z, t.radius, t.light], i * 4));
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
