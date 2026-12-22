/**
 * The terrain synthesizer: draws the land from the baked fields, on the GPU.
 *
 *   fields ─► height (R32F) ─► geometry (height + normal) + colour (+ forest)
 *                          └─► sun shadow, sky occlusion
 *
 * It runs once for the whole world (the macro maps), and again for four nested
 * detail tiles that follow the camera, each about 3× finer than the last. The
 * height is one continuous function of position whose finest octaves are cut at
 * the texel size, so the tiles always agree with the map around them. Every
 * frame then only samples these caches.
 *
 * The relief below the DEM's resolution is erosion noise: gullies that run
 * down the slope they sit on, octave on octave, dunes in the sand seas, and a
 * gentle roll on the plains.
 */
import {
  ClampToEdgeWrapping,
  FloatType,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  NearestFilter,
  RGBAFormat,
  RedFormat,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type Texture,
  type WebGLRenderer,
} from 'three';
import { RELIEF_CONSTANTS } from '../../../lib/relief';
import { GROUND_H, GROUND_W } from '../geo';
import { NOISE_GLSL } from '../gpu/glsl';
import { passMaterial, runPass, warmPass } from '../gpu/pass';
import type { WorldFields } from './fields';

export const CLIP_LEVELS = 4;
/** World units per texel at a 1024 px tile. */
const CLIP_TEXEL = [0.0264, 0.0088, 0.003, 0.0011];

const FIELDS_GLSL = /* glsl */ `
uniform sampler2D uHeightTex;
uniform sampler2D uSurfaceTex;
uniform sampler2D uClimateTex;
uniform vec2 uFieldSize;
const vec2 WORLD = vec2(${GROUND_W.toFixed(1)}, ${GROUND_H.toFixed(1)});
/** Beyond the map the land mirrors (and hides under cloud); the west is open ocean. */
vec2 mirrorXz(vec2 p) {
  p.x = p.x > WORLD.x ? 2.0 * WORLD.x - p.x : p.x;
  p.y = p.y < 0.0 ? -p.y : (p.y > WORLD.y ? 2.0 * WORLD.y - p.y : p.y);
  return clamp(p, vec2(0.0), WORLD);
}
/** Cubic B-spline over bilinear taps: smooth slopes, no DEM facets. */
float fieldY(vec2 xz) {
  vec2 t = mirrorXz(xz) / WORLD * uFieldSize - 0.5;
  vec2 i = floor(t);
  vec2 f = t - i;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 w2 = 1.0 - w0 - w1 - w3;
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 a = (i - 0.5 + w1 / g0) / uFieldSize;
  vec2 b = (i + 1.5 + w3 / g1) / uFieldSize;
  a += 0.0;
  return g0.y * (g0.x * textureLod(uHeightTex, vec2(a.x, a.y), 0.0).r + g1.x * textureLod(uHeightTex, vec2(b.x, a.y), 0.0).r)
       + g1.y * (g0.x * textureLod(uHeightTex, vec2(a.x, b.y), 0.0).r + g1.x * textureLod(uHeightTex, vec2(b.x, b.y), 0.0).r);
}
`;

const MAX_SITES = 32;
/** Towns: 1 at the centre, 0 outside. Their ground is levelled, cleared and trodden. */
const TOWNS_GLSL = /* glsl */ `
uniform vec4 uSites[${MAX_SITES}]; // x, z, radius, seed
float townAt(vec2 xz) {
  float t = 0.0;
  for (int i = 0; i < ${MAX_SITES}; i++) {
    vec4 s = uSites[i];
    if (s.z <= 0.0) break;
    vec2 d = xz - s.xy;
    if (abs(d.x) > s.z * 1.6 || abs(d.y) > s.z * 1.6) continue;
    float r = length(d) / s.z + (vnoise(xz * 9.0 + s.w) - 0.5) * 0.3;
    t = max(t, 1.0 - smoothstep(0.7, 1.12, r));
  }
  return t;
}
`;

const HEIGHT_FRAG = /* glsl */ `
${NOISE_GLSL}
${FIELDS_GLSL}
${TOWNS_GLSL}
uniform vec4 uRegion; // xy origin, zw extent (world units)
uniform float uTexel;
layout(location = 0) out vec4 outY;

/** Stripes along 'wave' in soft cells: returns value and its gradient. */
vec3 gullies(vec2 p, vec2 wave) {
  vec2 ip = floor(p);
  vec2 fp = fract(p);
  vec3 acc = vec3(0.0);
  float wt = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j));
      vec2 h = hash22(ip + o);
      vec2 pp = fp - o - h;
      float w = exp(-dot(pp, pp) * 2.4);
      wt += w;
      float ph = dot(pp, wave) * 6.2831853 + h.x * 1.6;
      acc += vec3(cos(ph), -sin(ph) * wave) * w;
    }
  }
  acc /= max(wt, 1e-4);
  // Water cuts smooth hollows and leaves sharp ridges between them.
  float sharp = 1.0 - 2.0 * abs(acc.x);
  return mix(acc, vec3(sharp, -2.0 * sign(acc.x) * acc.yz), 0.62);
}

void main() {
  vec2 xz = uRegion.xy + vUv * uRegion.zw;
  vec2 mxz = mirrorXz(xz);
  float y = fieldY(xz);
  const float E = 0.045;
  vec2 g = vec2(fieldY(xz + vec2(E, 0.0)) - fieldY(xz - vec2(E, 0.0)), fieldY(xz + vec2(0.0, E)) - fieldY(xz - vec2(0.0, E))) / (2.0 * E);
  float slope = length(g);
  vec3 surf = texture(uSurfaceTex, mxz / WORLD).rgb;
  vec3 clim = texture(uClimateTex, mxz / WORLD).rgb;
  float coast = (surf.r * 255.0 - 128.0) / 8.0;
  float river = (200.0 - surf.g * 255.0) / 12.0;

  // Erosion: each octave carves down the slope the octaves before it left.
  float town = townAt(xz);
  float rugged = smoothstep(0.035, 0.42, slope) * smoothstep(0.0, 0.1, y) * (1.0 - town * 0.8);
  float lambda = 0.23;
  vec2 grad = g;
  float add = 0.0;
  for (int k = 0; k < 8; k++) {
    float keep = smoothstep(2.0, 4.0, lambda / uTexel);
    if (keep <= 0.0) break;
    float gl = length(grad);
    vec2 wave = vec2(-grad.y, grad.x) / max(gl, 1e-3) * smoothstep(0.0, 0.16, gl);
    vec3 e = gullies(xz / lambda + float(k) * 7.31, wave);
    float amp = lambda * (k < 2 ? 0.2 : k == 2 ? 0.16 : 0.125) * rugged * (0.4 + 0.6 * min(1.0, gl)) * keep;
    add += (e.x - 0.15) * amp;
    grad += e.yz * amp / lambda * 6.2831853 * 0.55;
    lambda *= 0.5;
  }
  y += add;
  // Crags: broken rock on the steepest ground.
  float craggy = smoothstep(0.35, 0.95, slope) * smoothstep(0.02, 0.2, y) * (1.0 - town);
  if (craggy > 0.0) {
    float l = 0.052;
    float a = 0.0062;
    vec2 q = xz * mat2(0.94, 0.34, -0.34, 0.94);
    for (int k = 0; k < 6; k++) {
      float keep = smoothstep(2.0, 4.0, l / uTexel);
      if (keep <= 0.0) break;
      float n = 1.0 - abs(2.0 * vnoise(q / l) - 1.0);
      y += (n * n - 0.35) * a * craggy * keep;
      l *= 0.47;
      a *= 0.5;
      q = ROT * q + 3.1;
    }
  }

  // Dunes: long crests across the wind, with a steep lee side.
  float sand = smoothstep(0.55, 0.9, clim.g) * (1.0 - smoothstep(0.12, 0.4, slope));
  if (sand > 0.0) {
    vec2 q = mat2(0.86, 0.5, -0.5, 0.86) * xz;
    q += 0.12 * vec2(vnoise(xz * 5.1), vnoise(xz * 4.3 + 9.0));
    float dune = 0.0;
    float a = 0.017;
    float l = 0.17;
    for (int k = 0; k < 4; k++) {
      float keep = smoothstep(2.2, 4.5, l / uTexel);
      float n = vnoise(vec2(q.x / l, q.y / (l * 3.2)) + float(k) * 13.7);
      float crest = 1.0 - abs(2.0 * n - 1.0);
      dune += a * crest * crest * keep;
      a *= 0.36;
      l *= 0.42;
      q = mat2(0.96, 0.28, -0.28, 0.96) * q;
    }
    y += dune * sand * (0.55 + 0.9 * vnoise(xz * 0.9));
  }
  // A gentle roll on the plains.
  float roll = (fbm(xz * 9.0, 5) - 0.5) * 0.014 * smoothstep(0.0, 0.06, y) * (1.0 - rugged) * (1.0 - town * 0.7);
  y += roll;

  // Rivers lie in a shallow bed; the land meets the sea on a low shore.
  y -= min(y * 0.6, 0.011 * exp(-max(river, 0.0) * max(river, 0.0) * 0.8));
  float crinkle = (fbm(xz * 24.0, 4) - 0.5) * 1.1 + (fbm(xz * 130.0, 3) - 0.5) * 0.3;
  float shore = coast + crinkle * smoothstep(6.0, 1.0, abs(coast));
  float landness = smoothstep(-0.05, 1.5, shore);
  y = max(y, 0.0) * landness + 0.0035 * smoothstep(-0.05, 0.35, shore);
  y *= step(0.0, xz.x);
  // Shoreline distance travels with the height so land and water agree to the texel.
  outY = vec4(y, xz.x < 0.0 ? -16.0 : shore, river, 0.0);
}
`;

const SURFACE_FRAG = /* glsl */ `
${NOISE_GLSL}
${FIELDS_GLSL}
${TOWNS_GLSL}
uniform sampler2D uHeightPass;
uniform vec4 uRegion;
uniform float uTexel;
layout(location = 0) out vec4 outGeo;    // Y coarse, normal x, normal z, Y fine
layout(location = 1) out vec4 outColor;  // sqrt albedo, forest
layout(location = 2) out vec4 outWater;  // shore distance, river distance (encoded), drainage, sand

const float LOW = ${RELIEF_CONSTANTS.LOW.toFixed(3)};
const float HIGH = ${RELIEF_CONSTANTS.HIGH.toFixed(3)};
const float RAMP = ${RELIEF_CONSTANTS.RAMP_M.toFixed(1)};
float metresOf(float y) {
  float s = max(y, 0.0) * ${RELIEF_CONSTANTS.METERS_PER_WORLD_UNIT.toFixed(1)};
  float b = LOW * RAMP - s;
  return (-b + sqrt(b * b + 4.0 * HIGH * s * RAMP)) / (2.0 * HIGH);
}

/** Old field strips: jittered cells, each with its own crop. */
vec3 fieldCell(vec2 p) {
  vec2 ip = floor(p);
  vec2 fp = fract(p);
  float best = 9.0;
  float second = 9.0;
  vec2 id = vec2(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j));
      vec2 h = hash22(ip + o);
      vec2 d = abs(o + h * 0.8 - fp);
      float m = max(d.x, d.y * 1.4);
      if (m < best) { second = best; best = m; id = ip + o; } else second = min(second, m);
    }
  }
  return vec3(hash22(id * 1.7), second - best);
}

vec3 landColor(vec2 xz, float y, vec3 n, float cavity, vec3 surf, vec4 aux, out float forest) {
  vec2 mxz = mirrorXz(xz);
  float lat = 59.0 - mxz.y / 4.0;
  float nL = fbm(xz * 0.55 + 3.0, 4);
  float nM = fbm(xz * 3.1 + 17.0, 5);
  float nS = fbm(xz * 23.0 + 5.0, 4);
  float nT = uTexel < 0.03 ? mix(0.5, fbm(xz * 120.0, 4), smoothstep(0.03, 0.01, uTexel)) : 0.5;
  float nU = uTexel < 0.004 ? fbm(xz * 640.0, 4) : 0.5;
  // On cliffs, look at the rock face-on: noise laid flat would smear down it.
  float face = smoothstep(0.12, 0.34, 1.0 - n.y);
  if (face > 0.0) {
    float side = smoothstep(0.35, 0.65, abs(n.z) / (abs(n.x) + abs(n.z) + 1e-4));
    vec2 fx = vec2(xz.y, y);
    vec2 fz = vec2(xz.x, y);
    nS = mix(nS, mix(fbm(fx * 23.0, 4), fbm(fz * 23.0, 4), side), face);
    nT = mix(nT, mix(fbm(fx * 90.0 + 7.0, 4), fbm(fz * 90.0 + 7.0, 4), side), face * step(uTexel, 0.03));
    if (uTexel < 0.004) nU = mix(nU, mix(fbm(fx * 420.0, 4), fbm(fz * 420.0, 4), side), face);
  }
  vec2 warp = (vec2(vnoise(xz * 1.7), vnoise(xz * 1.7 + 40.0)) - 0.5) * 1.3;
  vec3 clim = texture(uClimateTex, mirrorXz(xz + warp) / WORLD).rgb;
  float m = metresOf(y);
  float steep = 1.0 - n.y;
  float flow = surf.b;
  float river = aux.b;
  float sand = smoothstep(0.52, 0.8, clim.g + (nS - 0.5) * 0.12);
  float lava = 1.0 - smoothstep(0.18, 0.4, clim.g + (nS - 0.5) * 0.3 + (nM - 0.5) * 0.25);

  float a = clim.r + (nM - 0.5) * 0.3 + (nL - 0.5) * 0.16 + (nS - 0.5) * 0.1;
  a -= smoothstep(350.0, 1900.0, m) * 0.34 * (1.0 - smoothstep(0.8, 1.0, clim.r) * 0.7);
  // Slopes that face the noon sun parch first.
  a += clamp(n.z, -0.6, 0.6) * 0.16;
  // Watered ground: river flats and valley floors.
  float flats = 1.0 - smoothstep(0.012, 0.09, steep);
  float reach = mix(3.2, 8.0, smoothstep(0.55, 0.85, clim.r));
  float watered = (1.0 - smoothstep(reach * 0.35, reach, river + (nS - 0.5) * reach * 0.8)) * flats * smoothstep(-0.2, 0.1, river + 0.6);
  a -= watered * mix(0.22, 0.72, smoothstep(0.55, 0.85, clim.r));
  a -= flow * 0.12;
  a = clamp(a, 0.0, 1.0);

  // Ground cover from wet to dry.
  vec3 lush = mix(vec3(0.080, 0.110, 0.034), vec3(0.128, 0.138, 0.052), nS);
  vec3 dry = mix(vec3(0.270, 0.212, 0.104), vec3(0.176, 0.158, 0.070), smoothstep(0.3, 0.7, nM));
  vec3 stepC = mix(vec3(0.318, 0.246, 0.142), vec3(0.232, 0.186, 0.112), smoothstep(0.3, 0.7, nS * 0.6 + nM * 0.4));
  vec3 gravel = mix(vec3(0.440, 0.300, 0.170), vec3(0.545, 0.420, 0.275), smoothstep(0.3, 0.7, nL + (nM - 0.5) * 0.6));
  gravel = mix(gravel, vec3(0.410, 0.235, 0.125), smoothstep(0.52, 0.75, fbm(xz * 0.31 + 71.0, 4)) * 0.75);
  vec3 col = mix(lush, dry, smoothstep(0.16, 0.42, a));
  col = mix(col, stepC, smoothstep(0.42, 0.6, a));
  col = mix(col, gravel, smoothstep(0.6, 0.84, a));

  // Scrub: dark bushes speckle dry ground, thicker in the hollows.
  float scrub = smoothstep(0.54, 0.66, nT * 0.55 + nS * 0.5 + (nM - 0.5) * 0.35 + cavity * 0.35 + (nU - 0.5) * 0.25);
  scrub *= smoothstep(0.16, 0.34, a) * (1.0 - smoothstep(0.66, 0.9, a));
  col = mix(col, vec3(0.070, 0.078, 0.034), scrub * 0.72);
  // Bare earth shows through where nothing grows.
  float bare = smoothstep(0.55, 0.75, nL * 0.4 + nS * 0.35 + (1.0 - nT) * 0.3) * smoothstep(0.3, 0.6, a);
  col = mix(col, vec3(0.330, 0.232, 0.150), bare * 0.4);

  // Fields on the workable plains: a patchwork close by, a mottle from afar.
  float arable = flats * (1.0 - smoothstep(0.45, 0.68, a)) * (1.0 - smoothstep(700.0, 1500.0, m)) * smoothstep(0.34, 0.6, vnoise(xz * 1.1 + 9.0) + nM * 0.3);
  if (arable > 0.01) {
    vec2 q = ROT * xz * mix(26.0, 34.0, vnoise(floor(xz * 1.5)));
    vec3 cell = fieldCell(q);
    float fine = smoothstep(0.03, 0.012, uTexel);
    vec3 crop = cell.x < 0.34 ? vec3(0.340, 0.250, 0.085) : cell.x < 0.62 ? vec3(0.112, 0.135, 0.048) : cell.x < 0.82 ? vec3(0.225, 0.195, 0.070) : vec3(0.165, 0.110, 0.062);
    crop *= 0.82 + 0.36 * cell.y;
    crop *= mix(1.0, smoothstep(0.0, 0.09, cell.z) * 0.35 + 0.65, fine);
    col = mix(col, crop, arable * mix(0.4, 0.68, fine));
  }

  // Wet valley floors are darker and greener; desert wadis run pale.
  float wadi = smoothstep(0.32, 0.75, flow) * smoothstep(0.62, 0.85, a);
  col = mix(col, vec3(0.560, 0.450, 0.300), wadi * 0.42);
  col *= 1.0 - 0.22 * smoothstep(0.3, 0.8, flow) * (1.0 - smoothstep(0.6, 0.85, a));

  // Woodland, broken into stands, up to the tree line.
  float treeline = 2350.0 - (lat - 38.0) * 62.0;
  float w = clim.b * 1.12 + (nM - 0.5) * 0.95 + (nS - 0.5) * 0.55 + (nT - 0.5) * 0.25;
  w += smoothstep(0.03, 0.2, steep) * 0.2 * (1.0 - smoothstep(0.5, 0.75, clim.r));
  w -= n.z * 0.28;
  // Rain falls on high ground: a belt of mountain forest even in dry lands.
  float belt = smoothstep(550.0, 1050.0, m) * (1.0 - smoothstep(treeline - 500.0, treeline, m));
  w += belt * 0.4 * smoothstep(0.02, 0.14, steep) * (1.0 - smoothstep(0.78, 0.97, clim.r));
  forest = smoothstep(0.44, 0.66, w);
  forest *= 1.0 - smoothstep(treeline - 350.0, treeline + 200.0, m + (nS - 0.5) * 700.0);
  forest *= 1.0 - smoothstep(0.42, 0.66, steep + (nS - 0.5) * 0.2);
  forest *= 1.0 - max(sand, lava) * 0.95;
  forest *= smoothstep(0.35, 1.6, aux.g) * (1.0 - watered * 0.7);
  float conifer = clamp(smoothstep(650.0, 1500.0, m) + smoothstep(52.0, 58.0, lat) * 0.6, 0.0, 1.0);
  float maquis = smoothstep(0.25, 0.5, clim.r) * (1.0 - conifer);
  vec3 wood = mix(vec3(0.036, 0.062, 0.016), vec3(0.016, 0.035, 0.017), conifer);
  wood = mix(wood, vec3(0.074, 0.082, 0.032), maquis);
  wood *= 0.62 + 0.62 * nS + 0.75 * (nT - 0.5) + 0.3 * (nM - 0.5);

  // Bare rock on steep and high ground, in strata.
  float high = smoothstep(treeline - 200.0, treeline + 900.0, m);
  float rock = smoothstep(0.34, 0.60, steep + (nS - 0.5) * 0.3 + (nT - 0.5) * 0.2 - cavity * 0.25 + high * 0.14);
  rock = max(rock, high * 0.4 * smoothstep(0.35, 0.65, nS));
  vec3 lime = mix(vec3(0.190, 0.172, 0.150), vec3(0.092, 0.086, 0.082), smoothstep(0.3, 0.7, nS));
  vec3 redRock = mix(vec3(0.300, 0.180, 0.108), vec3(0.190, 0.124, 0.084), smoothstep(0.3, 0.7, nM));
  vec3 rockC = mix(lime, redRock, smoothstep(0.5, 0.9, clim.r) * 0.85);
  float strata = fbm(vec2(y * 70.0 + nM * 4.0, nS * 2.0), 3) * 0.6 + vnoise(vec2(y * 260.0 + nS * 5.0, nT * 3.0)) * 0.4;
  rockC *= 0.55 + 0.72 * strata + 0.3 * (nU - 0.5) + 0.28 * (nT - 0.5);
  vec3 meadow = mix(vec3(0.150, 0.155, 0.058), vec3(0.215, 0.180, 0.090), nS);
  col = mix(col, meadow, smoothstep(treeline - 500.0, treeline + 100.0, m) * (1.0 - smoothstep(0.5, 0.8, clim.r)));
  col = mix(col, wood, forest * 0.93);
  col = mix(col, rockC, rock * (1.0 - forest * 0.55));

  // Sand seas and old lava.
  vec3 dune = mix(vec3(0.650, 0.415, 0.195), vec3(0.720, 0.520, 0.295), smoothstep(0.3, 0.7, nL + n.x * 0.35));
  col = mix(col, dune * (0.9 + 0.2 * nS), sand * (1.0 - smoothstep(0.35, 0.6, steep) * 0.6));
  col = mix(col, vec3(0.062, 0.054, 0.050) * (0.7 + 0.8 * nS), lava * 0.9);

  // Snow settles above its line, on what is not too steep to hold it.
  float snowline = mix(3400.0, 1000.0, smoothstep(33.0, 65.0, lat)) + (clim.r - 0.4) * 500.0;
  float snow = smoothstep(snowline - 220.0, snowline + 320.0, m + (nM - 0.5) * 900.0 + (nS - 0.5) * 500.0 - n.z * 350.0);
  snow *= 1.0 - smoothstep(0.40, 0.66, steep - cavity * 0.6 + (nT - 0.5) * 0.25 + (nS - 0.5) * 0.15);
  col = mix(col, vec3(0.740, 0.790, 0.860), snow);
  forest *= 1.0 - snow;

  // Beaches.
  float beach = (1.0 - smoothstep(0.22, 0.62, aux.g + (nS - 0.5) * 0.7)) * (1.0 - smoothstep(0.1, 0.25, steep));
  col = mix(col, vec3(0.520, 0.430, 0.290), beach * 0.7);
  forest *= 1.0 - beach;

  // Trodden earth and paving under the towns, gardens at their edge.
  float town = townAt(xz);
  vec3 street = mix(vec3(0.330, 0.268, 0.190), vec3(0.250, 0.205, 0.150), nS) * (0.85 + 0.3 * nT);
  col = mix(col, street, town * 0.8);
  forest *= 1.0 - smoothstep(0.05, 0.4, town);

  col *= clamp(1.0 - cavity * 1.05, 0.5, 1.35);
  col *= (0.86 + 0.28 * nT) * (0.88 + 0.24 * nU);
  return col;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 hi = textureSize(uHeightPass, 0) - 1;
  ivec2 lo = ivec2(vUv * vec2(hi + 1));
  vec4 aux = texelFetch(uHeightPass, clamp(lo, ivec2(0), hi), 0);
  #define HY(dx, dy) texelFetch(uHeightPass, clamp(lo + ivec2(dx, dy), ivec2(0), hi), 0).r
  float y = aux.r;
  float l = HY(-1, 0);
  float r = HY(1, 0);
  float u = HY(0, -1);
  float d = HY(0, 1);
  vec3 n = normalize(vec3(l - r, 2.0 * uTexel, u - d));
  float wide = HY(-4, 0) + HY(4, 0) + HY(0, -4) + HY(0, 4);
  // + in hollows, − on ridges.
  float cavity = clamp(((l + r + u + d) * 0.25 - y) / uTexel * 0.55 + (wide * 0.25 - y) / (uTexel * 4.0) * 0.75, -0.45, 0.6);
  vec2 xz = uRegion.xy + vUv * uRegion.zw;
  vec3 surf = texture(uSurfaceTex, mirrorXz(xz) / WORLD).rgb;
  float forest = 0.0;
  vec3 col = landColor(xz, y, n, cavity, surf, aux, forest);
  float coarse = floor(y * 128.0) / 128.0;
  outGeo = vec4(coarse, n.x, n.z, y - coarse);
  outColor = vec4(sqrt(clamp(col, 0.0, 1.0)), forest);
  outWater = vec4(clamp(aux.g / 32.0 + 0.5, 0.0, 1.0), clamp(0.75 - aux.b / 21.0, 0.0, 1.0), surf.b, smoothstep(0.52, 0.8, texture(uClimateTex, mirrorXz(xz) / WORLD).g));
}
`;

/** Soft sun shadow over the macro relief: march toward the light, keep the narrowest gap. */
const SHADOW_FRAG = /* glsl */ `
uniform sampler2D uGeo;
uniform vec3 uSunDir;
uniform vec4 uRegion;
uniform vec4 uTile;    // atlas offset + scale of the tile being shaded
uniform float uStart;  // world units of the first step
uniform float uReach;  // how far to march
uniform float uMaxY;
layout(location = 0) out vec4 outS;
float hAt(vec2 xz, float lod) {
  vec2 uv = (xz - uRegion.xy) / uRegion.zw;
  vec2 e = 0.5 / vec2(textureSize(uGeo, 0)) / uTile.zw;
  vec4 g = textureLod(uGeo, uTile.xy + clamp(uv, e, 1.0 - e) * uTile.zw, lod);
  return g.r + g.a;
}
void main() {
  vec2 xz = uRegion.xy + vUv * uRegion.zw;
  float y0 = hAt(xz, 0.0) + uStart * 0.35;
  vec2 dir = normalize(uSunDir.xz + 1e-6);
  float rise = uSunDir.y / max(length(uSunDir.xz), 1e-3);
  float s = 1.0;
  float t = uStart * (0.7 + 0.6 * fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453));
  for (int i = 0; i < STEPS; i++) {
    float ry = y0 + rise * t;
    if (ry > uMaxY || t > uReach) break;
    vec2 q = xz + dir * t;
    #ifdef LOCAL
      vec2 b = (q - uRegion.xy) / uRegion.zw;
      if (min(b.x, b.y) < 0.0 || max(b.x, b.y) > 1.0) break;
      float h = hAt(q, 0.0);
    #else
      float h = hAt(q, clamp(log2(t / uStart) - 1.5, 0.0, 4.0));
    #endif
    // Penumbra widens with distance: the sun's disc, softened for beauty.
    s = min(s, 0.5 + (ry - h) / (t * 0.085 + uStart * 0.5));
    if (s <= 0.0) break;
    t *= GROW;
    t += uStart * 0.4;
  }
  s = clamp(s, 0.0, 1.0);
  outS = vec4(s * s * (3.0 - 2.0 * s), 0.0, 0.0, 1.0);
}
`;

/** Sky occlusion of the macro relief: how much of the sky dome each point sees. */
const AO_FRAG = /* glsl */ `
uniform sampler2D uGeo;
uniform vec4 uRegion;
layout(location = 0) out vec4 outA;
float hAt(vec2 xz, float lod) {
  vec4 g = textureLod(uGeo, (xz - uRegion.xy) / uRegion.zw, lod);
  return g.r + g.a;
}
void main() {
  vec2 xz = uRegion.xy + vUv * uRegion.zw;
  float y = hAt(xz, 0.0);
  float open = 0.0;
  float jit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  for (int k = 0; k < 10; k++) {
    float a = (float(k) + jit) * 0.62831853;
    vec2 d = vec2(cos(a), sin(a));
    float top = 0.0;
    float t = 0.09;
    for (int i = 0; i < 7; i++) {
      top = max(top, (hAt(xz + d * t, clamp(float(i) * 0.7 - 0.5, 0.0, 4.0)) - y) / t);
      t *= 1.75;
    }
    float s = top / sqrt(1.0 + top * top);
    open += 1.0 - s;
  }
  open /= 10.0;
  outA = vec4(open, 0.0, 0.0, 1.0);
}
`;

export interface TerrainSynth {
  /** Textures and tile placement for the terrain, sea and vegetation shaders. */
  uniforms: {
    uMacroGeo: { value: Texture };
    uMacroColor: { value: Texture };
    uMacroWater: { value: Texture };
    uMacroShadow: { value: Texture };
    uMacroAo: { value: Texture };
    uClipGeo: { value: Texture };
    uClipColor: { value: Texture };
    uClipWater: { value: Texture };
    uClipShadow: { value: Texture };
    /** Per level: origin x/z, 1/extent, weight (0 = not drawn yet). */
    uClip: { value: Vector4[] };
    uDepthTex: { value: Texture };
    uClimate: { value: Texture };
  };
  setSun(dir: Vector3): void;
  /** Per frame: keep the detail tiles under the camera (at most one redraw). */
  update(camera: { x: number; y: number; z: number; altitude: number; yaw: number }): boolean;
  dispose(): void;
}

export function createTerrainSynth(
  renderer: WebGLRenderer,
  fields: WorldFields,
  options: { macroScale: number; tileSize: number; towns: ReadonlyArray<{ x: number; z: number; radius: number; seed: number }> },
): TerrainSynth {
  const maxTex = renderer.capabilities.maxTextureSize;
  const scale = Math.min(options.macroScale, maxTex / fields.width);
  const mw = Math.max(8, Math.round(fields.width * scale));
  const mh = Math.max(8, Math.round(fields.height * scale));
  const T = options.tileSize;
  const pad = 4; // extra rim in the height pass so normals are right at tile edges

  const target = (w: number, h: number, count: number, mips: boolean) => {
    const rt = new WebGLRenderTarget(w, h, {
      count,
      depthBuffer: false,
      type: UnsignedByteType,
      format: RGBAFormat,
      minFilter: mips ? LinearMipmapLinearFilter : LinearFilter,
      magFilter: LinearFilter,
      generateMipmaps: mips,
      wrapS: ClampToEdgeWrapping,
      wrapT: ClampToEdgeWrapping,
    });
    return rt;
  };
  const geoTarget = (w: number, h: number, mips: boolean) => {
    const rt = target(w, h, 3, mips);
    rt.textures[0].type = HalfFloatType;
    if (mips) for (const t of rt.textures) t.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    return rt;
  };
  const heightTarget = (w: number, h: number) =>
    new WebGLRenderTarget(w, h, {
      depthBuffer: false,
      type: FloatType,
      format: RGBAFormat,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      generateMipmaps: false,
    });
  const greyTarget = (w: number, h: number) =>
    new WebGLRenderTarget(w, h, {
      depthBuffer: false,
      type: UnsignedByteType,
      format: RedFormat,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      generateMipmaps: false,
    });

  const fieldUniforms = {
    uHeightTex: { value: fields.heightTex },
    uSurfaceTex: { value: fields.surfaceTex },
    uClimateTex: { value: fields.climateTex },
    uFieldSize: { value: new Vector2(fields.width, fields.height) },
    uSites: { value: Array.from({ length: MAX_SITES }, (_, i) => { const t = options.towns[i]; return t ? new Vector4(t.x, t.z, t.radius, t.seed) : new Vector4(); }) },
  };
  const region = { value: new Vector4(0, 0, GROUND_W, GROUND_H) };
  const texel = { value: GROUND_W / mw };
  const heightMat = passMaterial(HEIGHT_FRAG, { ...fieldUniforms, uRegion: region, uTexel: texel });
  const heightPass = { value: null as Texture | null };
  const surfaceMat = passMaterial(SURFACE_FRAG, { ...fieldUniforms, uHeightPass: heightPass, uRegion: region, uTexel: texel });

  // ---- the whole world, once ----
  const macro = geoTarget(mw, mh, true);
  {
    const h = heightTarget(mw, mh);
    runPass(renderer, heightMat, h);
    heightPass.value = h.texture;
    runPass(renderer, surfaceMat, macro);
    h.dispose();
  }
  const sw = Math.round(mw / 2);
  const sh = Math.round(mh / 2);
  const macroShadow = greyTarget(sw, sh);
  const macroAo = greyTarget(sw, sh);
  const sun = { value: new Vector3(0.4, 0.5, 0.3).normalize() };
  const world = new Vector4(0, 0, GROUND_W, GROUND_H);
  const aoMat = passMaterial(AO_FRAG, { uGeo: { value: macro.textures[0] }, uRegion: { value: world } });
  runPass(renderer, aoMat, macroAo);
  aoMat.dispose();
  const macroShadowMat = passMaterial(
    SHADOW_FRAG,
    {
      uGeo: { value: macro.textures[0] },
      uSunDir: sun,
      uRegion: { value: world },
      uTile: { value: new Vector4(0, 0, 1, 1) },
      uStart: { value: 0.09 },
      uReach: { value: 26 },
      uMaxY: { value: 2.3 },
    },
    { STEPS: 40, GROW: '1.11' },
  );

  // ---- detail tiles around the camera (a 2×2 atlas) ----
  const clipHeight = heightTarget(T + pad * 2, T + pad * 2);
  const clip = geoTarget(T * 2, T * 2, false);
  clip.textures[2].type = HalfFloatType; // a smooth shoreline up close
  const clipShadow = greyTarget(T * 2, T * 2);
  const clipRegion = { value: new Vector4() };
  const clipTile = { value: new Vector4() };
  const clipStart = { value: 0.01 };
  const clipReach = { value: 1 };
  const clipShadowMat = passMaterial(
    SHADOW_FRAG,
    { uGeo: { value: clip.textures[0] }, uSunDir: sun, uRegion: clipRegion, uTile: clipTile, uStart: clipStart, uReach: clipReach, uMaxY: { value: 2.4 } },
    { STEPS: 22, GROW: '1.16', LOCAL: '' },
  );
  const clipUniform = Array.from({ length: CLIP_LEVELS }, () => new Vector4(0, 0, 1, 0));
  const levels = CLIP_TEXEL.map((t, k) => ({
    texel: (t * 1024) / T,
    extent: t * 1024,
    x: Infinity,
    z: Infinity,
    drawn: false,
    shadowStale: false,
    tile: { x: (k % 2) * T, y: Math.floor(k / 2) * T, w: T, h: T },
  }));
  // The surface pass reads the padded height tile: map its UVs past the rim.
  const clipSurfaceMat = passMaterial(
    SURFACE_FRAG.replace('ivec2 lo = ivec2(vUv * vec2(hi + 1));', `ivec2 lo = ivec2(vUv * ${T.toFixed(1)}) + ${pad};`),
    { ...fieldUniforms, uHeightPass: { value: clipHeight.texture }, uRegion: clipRegion, uTexel: texel },
  );

  // The camera starts far too high for the tiles: compile their shaders meanwhile.
  warmPass(renderer, clipSurfaceMat, clip);
  warmPass(renderer, clipShadowMat, clipShadow);

  function drawShadowTile(k: number): void {
    const L = levels[k];
    const e = T * L.texel;
    clipRegion.value.set(L.x, L.z, e, e);
    clipTile.value.set(L.tile.x / (T * 2), L.tile.y / (T * 2), 0.5, 0.5);
    clipStart.value = L.texel * 1.6;
    clipReach.value = e * 0.4;
    runPass(renderer, clipShadowMat, clipShadow, L.tile);
    L.shadowStale = false;
  }

  function drawTile(k: number, x: number, z: number): void {
    const L = levels[k];
    L.x = x;
    L.z = z;
    const e = T * L.texel;
    texel.value = L.texel;
    region.value.set(x - pad * L.texel, z - pad * L.texel, e + 2 * pad * L.texel, e + 2 * pad * L.texel);
    runPass(renderer, heightMat, clipHeight);
    clipRegion.value.set(x, z, e, e);
    runPass(renderer, clipSurfaceMat, clip, L.tile);
    drawShadowTile(k);
    L.drawn = true;
    clipUniform[k].set(x, z, 1 / e, 1);
  }

  let macroShadowStale = true;
  const drawMacroShadow = () => {
    runPass(renderer, macroShadowMat, macroShadow);
    macroShadowStale = false;
  };
  drawMacroShadow();

  const uniforms: TerrainSynth['uniforms'] = {
    uMacroGeo: { value: macro.textures[0] },
    uMacroColor: { value: macro.textures[1] },
    uMacroWater: { value: macro.textures[2] },
    uMacroShadow: { value: macroShadow.texture },
    uMacroAo: { value: macroAo.texture },
    uClipGeo: { value: clip.textures[0] },
    uClipColor: { value: clip.textures[1] },
    uClipWater: { value: clip.textures[2] },
    uClipShadow: { value: clipShadow.texture },
    uClip: { value: clipUniform },
    uDepthTex: { value: fields.depthTex },
    uClimate: { value: fields.climateTex },
  };

  let turn = 0;
  return {
    uniforms,
    setSun(dir) {
      const next = dir.clone().normalize();
      // Keep shadows finite when the light grazes the horizon.
      next.y = Math.max(next.y, 0.09);
      next.normalize();
      if (next.distanceToSquared(sun.value) < 1e-7) return;
      sun.value.copy(next);
      macroShadowStale = true;
      for (const L of levels) L.shadowStale = L.drawn;
    },
    update(camera) {
      const fx = Math.sin(camera.yaw);
      const fz = -Math.cos(camera.yaw);
      for (let k = 0; k < levels.length; k++) {
        const L = levels[k];
        const e = T * L.texel;
        // A tile is worth its memory only while its texels are visible.
        if (camera.altitude > e * 0.8) {
          if (L.drawn) {
            L.drawn = false;
            clipUniform[k].w = 0;
          }
          continue;
        }
        const reach = Math.min(e * 0.3, camera.altitude * 1.6);
        const cx = camera.x + fx * reach;
        const cz = camera.z + fz * reach;
        const off = L.drawn ? Math.max(Math.abs(cx - (L.x + e / 2)), Math.abs(cz - (L.z + e / 2))) : Infinity;
        if (off > e * 0.11) {
          const snap = L.texel;
          drawTile(k, Math.round((cx - e / 2) / snap) * snap, Math.round((cz - e / 2) / snap) * snap);
          return true;
        }
      }
      if (macroShadowStale) {
        drawMacroShadow();
        return true;
      }
      for (let j = 0; j < levels.length; j++) {
        turn = (turn + 1) % levels.length;
        if (levels[turn].drawn && levels[turn].shadowStale) {
          drawShadowTile(turn);
          return true;
        }
      }
      return false;
    },
    dispose() {
      for (const rt of [macro, macroShadow, macroAo, clipHeight, clip, clipShadow]) rt.dispose();
      for (const m of [heightMat, surfaceMat, macroShadowMat, clipShadowMat, clipSurfaceMat]) m.dispose();
    },
  };
}
