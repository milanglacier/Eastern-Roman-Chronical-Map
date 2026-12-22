/**
 * GLSL shared by the world's shaders: hashing and noise, the curved-earth
 * bend, the sky/atmosphere lookups and cloud shadows. Everything that is lit
 * uses the same few functions, so land, sea, cities and trees sit in one air.
 */

export const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
}
const mat2 ROT = mat2(0.8, 0.6, -0.6, 0.8);
float fbm(vec2 p, int oct) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < oct; i++) {
    s += a * vnoise(p);
    p = ROT * p * 2.03 + 11.7;
    a *= 0.5;
  }
  return s;
}
`;

/** `fbm` from a texture: one lookup for six layers, and it fades out by itself in the distance. */
export const TEX_NOISE_GLSL = /* glsl */ `
uniform sampler2D uNoise;
float tfbm(vec2 p) { return texture(uNoise, p * 0.125).r; }
vec2 tfbm2(vec2 p) { return texture(uNoise, p * 0.125).rg; }
`;

/** The curved earth: rendered height drops with ground distance from the camera. */
export const CURVE_GLSL = /* glsl */ `
uniform vec2 uCurveCenter;
uniform float uCurveRadius;
float curveDrop(vec2 xz) {
  vec2 d = xz - uCurveCenter;
  return dot(d, d) / (2.0 * uCurveRadius);
}
`;

/** Sky lookups (sky/atmosphere.ts bakes uSkyLut each time the light changes). */
export const SKY_GLSL = /* glsl */ `
uniform sampler2D uSkyLut;   // lower half: from the camera's altitude; upper half: from the ground
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uAmbientSky;
uniform vec3 uAmbientGround;
uniform float uHorizonDip;   // how far the rendered horizon lies below eye level
uniform vec4 uHaze;          // x: 1/visibility, y: 1/mist height, z: mist amount
uniform vec4 uWorldRect;     // map width, depth, edge-cloud start and end
uniform float uNight;
uniform float uTime;
vec3 skyTable(float above, vec2 horizontal, float half_) {
  float v = 0.5 + 0.5 * sign(above) * sqrt(min(1.0, abs(above) / 1.5707963));
  vec2 f = normalize(horizontal + vec2(1e-6));
  vec2 s = normalize(uSunDir.xz + vec2(1e-6));
  float az = acos(clamp(dot(f, s), -1.0, 1.0)) / 3.14159265;
  return texture(uSkyLut, vec2(0.5 / 192.0 + az * (1.0 - 1.0 / 192.0), clamp(v, 0.5 / 128.0, 1.0 - 0.5 / 128.0) * 0.5 + half_)).rgb;
}
/** Sky seen by the camera. */
vec3 skyRadiance(vec3 d) { return skyTable(asin(clamp(d.y, -1.0, 1.0)) + uHorizonDip, d.xz, 0.0); }
/** Sky over a point on the ground (reflections, ambient). */
vec3 skyFromGround(vec3 d) { return skyTable(max(0.01, asin(clamp(d.y, -1.0, 1.0))), d.xz, 0.5); }
/** What distance fades into: the bright air just over the horizon. */
vec3 hazeRadiance(vec3 dir) {
  vec3 c = skyTable(0.045, dir.xz, 0.0);
  // Toward a low sun the real air blinds; keep the land under it readable.
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return c / (1.0 + max(l - 0.45, 0.0) * 1.5);
}
vec3 airTransmittance(float dist, float camY, float flatY) {
  float k = uHaze.y;
  float dy = abs(flatY - camY) * k;
  float mist = uHaze.z * uHaze.x * dist * exp(-max(min(flatY, camY), 0.0) * k) * (dy > 1e-3 ? (1.0 - exp(-dy)) / dy : 1.0);
  float tau = pow(dist * uHaze.x, 1.45) + mist;
  return exp(-tau * vec3(0.74, 0.94, 1.2));
}
/** Aerial perspective from the camera to a rendered point whose unbent height is flatY. */
vec3 applyAir(vec3 color, vec3 cam, vec3 p, float flatY) {
  vec3 v = p - cam;
  float dist = length(v);
  vec3 T = airTransmittance(dist, cam.y, flatY);
  return color * T + hazeRadiance(v) * (1.0 - T);
}
`;

/** Cloud coverage (sky/clouds.ts) and the shadow it throws. */
export const CLOUD_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uCloudMap;   // tileable: R big shapes, G breakup
uniform vec4 uCloudParams;     // x: 1/tile size, y: coverage, z: shadow strength, w: deck height
uniform vec2 uCloudDrift;
uniform vec2 uWorldOrigin;
float cloudEdge(vec2 xz) {
  // Thick cloud gathers beyond the known world.
  vec2 q = xz - uWorldOrigin;
  vec2 o = max(-q, q - uWorldRect.xy);
  return smoothstep(uWorldRect.z, uWorldRect.w, max(o.x, o.y));
}
float cloudCover(vec2 xz) {
  vec2 p = (xz + uCloudDrift) * uCloudParams.x;
  float big = texture(uCloudMap, p).r;
  float mid = texture(uCloudMap, p * 3.7 + 0.37).g;
  float c = big * 0.72 + mid * 0.28;
  // Thick at the edge of the world, but still broken into banks and billows.
  float cover = uCloudParams.y + cloudEdge(xz) * 0.42;
  return smoothstep(1.0 - cover, 1.0 - cover + 0.34, c);
}
float cloudShadow(vec3 p) {
  vec2 at = p.xz + uSunDir.xz / max(uSunDir.y, 0.12) * (uCloudParams.w - p.y);
  return 1.0 - uCloudParams.z * cloudCover(at);
}
`;
