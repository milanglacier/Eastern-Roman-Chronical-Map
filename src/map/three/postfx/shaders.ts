/**
 * GLSL for the post chain (see pipeline.ts for the order). Every pass works in
 * linear HDR; only the final one tone-maps, grades and encodes for the canvas.
 */

export const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** Lay the clouds over the scene, with sun shafts where light passes them. */
export const COMBINE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tClouds;
uniform float uClouds;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tScene, vUv).rgb;
  if (uClouds > 0.0) {
    vec4 k = texture2D(tClouds, vUv);
    c = c * k.a + k.rgb;
  }
  gl_FragColor = vec4(min(c, vec3(400.0)), 1.0);
}
`;

/** Bloom prefilter: soft-knee threshold + Karis-weighted 2x2 box (no fireflies). */
export const BLOOM_PREFILTER_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uTexel;
uniform float uThreshold;
uniform float uKnee;
varying vec2 vUv;
vec4 tap(vec2 o) {
  vec3 c = min(texture2D(tColor, vUv + uTexel * o).rgb, vec3(60.0));
  float w = 1.0 / (1.0 + max(c.r, max(c.g, c.b)));
  return vec4(c * w, w);
}
void main() {
  vec4 s = tap(vec2(-0.5, -0.5)) + tap(vec2(0.5, -0.5)) + tap(vec2(-0.5, 0.5)) + tap(vec2(0.5, 0.5));
  vec3 c = s.rgb / s.a;
  float br = max(c.r, max(c.g, c.b));
  float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  soft = soft * soft / (4.0 * uKnee + 1e-5);
  float contrib = max(soft, br - uThreshold) / max(br, 1e-5);
  gl_FragColor = vec4(c * contrib, 1.0);
}
`;

/** Dual-Kawase downsample. */
export const BLOOM_DOWN_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 hp = uTexel * 0.5;
  vec3 sum = texture2D(tColor, vUv).rgb * 4.0;
  sum += texture2D(tColor, vUv - hp).rgb;
  sum += texture2D(tColor, vUv + hp).rgb;
  sum += texture2D(tColor, vUv + vec2(hp.x, -hp.y)).rgb;
  sum += texture2D(tColor, vUv - vec2(hp.x, -hp.y)).rgb;
  gl_FragColor = vec4(sum / 8.0, 1.0);
}
`;

/** Dual-Kawase upsample (added onto the next larger mip). */
export const BLOOM_UP_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 hp = uTexel * 0.5;
  vec3 sum = texture2D(tColor, vUv + vec2(-hp.x * 2.0, 0.0)).rgb;
  sum += texture2D(tColor, vUv + vec2(-hp.x, hp.y)).rgb * 2.0;
  sum += texture2D(tColor, vUv + vec2(0.0, hp.y * 2.0)).rgb;
  sum += texture2D(tColor, vUv + vec2(hp.x, hp.y)).rgb * 2.0;
  sum += texture2D(tColor, vUv + vec2(hp.x * 2.0, 0.0)).rgb;
  sum += texture2D(tColor, vUv + vec2(hp.x, -hp.y)).rgb * 2.0;
  sum += texture2D(tColor, vUv + vec2(0.0, -hp.y * 2.0)).rgb;
  sum += texture2D(tColor, vUv + vec2(-hp.x, -hp.y)).rgb * 2.0;
  gl_FragColor = vec4(sum / 12.0, 1.0);
}
`;

/** Shafts of light: the bright sky around the sun, smeared away from it. */
export const SHAFTS_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uSun;
uniform float uStrength;
varying vec2 vUv;
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec2 d = (uSun - vUv) / 26.0;
  vec2 uv = vUv + d * hash12(gl_FragCoord.xy);
  vec3 acc = vec3(0.0);
  float w = 1.0;
  float sum = 0.0;
  for (int i = 0; i < 26; i++) {
    vec3 c = texture2D(tColor, uv).rgb;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    acc += c / max(l, 1e-3) * clamp(l - 1.8, 0.0, 2.2) * w;
    sum += w;
    w *= 0.955;
    uv += d;
  }
  gl_FragColor = vec4(acc / sum * uStrength * 0.5, 1.0);
}
`;

/** Final pass → canvas: focus, bloom, shafts, film tone curve, era grade, vignette, grain. */
export const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tDepth;
uniform sampler2D tBloom;
uniform sampler2D tShafts;
uniform vec2 uTexel;
uniform vec2 uNearFar;
uniform float uFocus;
uniform float uDof;
uniform float uDofMaxPx;
uniform float uBloom;
uniform float uShafts;
uniform float uExposure;
uniform float uSaturation;
uniform float uContrast;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uSplit;
uniform float uGrain;
uniform float uVignette;
uniform float uFade;
uniform vec3 uFadeColor;
uniform float uSeed;
varying vec2 vUv;

float viewZ(vec2 uv) {
  float ndc = texture2D(tDepth, uv).r * 2.0 - 1.0;
  return 2.0 * uNearFar.x * uNearFar.y / (uNearFar.y + uNearFar.x - ndc * (uNearFar.y - uNearFar.x));
}

// AgX (Troy Sobotka), polynomial fit by Benjamin Wrensch: film-like highlights
// that keep their hue instead of burning to yellow or cyan.
vec3 agxCurve(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 v) {
  const mat3 inM = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                        0.0784335999999992, 0.878468636469772, 0.0784336,
                        0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 outM = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                         -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                         -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  v = inM * max(v, vec3(1e-6));
  v = clamp((log2(v) + 12.47393) / (4.026069 + 12.47393), 0.0, 1.0);
  v = agxCurve(v);
  // A richer print: deeper blacks, fuller colour.
  float l = dot(v, vec3(0.2126, 0.7152, 0.0722));
  v = pow(max(v, 0.0), vec3(1.24));
  l = dot(v, vec3(0.2126, 0.7152, 0.0722));
  v = l + 1.34 * (v - l);
  v = outM * v;
  return clamp(v, 0.0, 1.0); // display-encoded (≈ 2.2)
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

const vec2 DISC[16] = vec2[](
  vec2(0.0, 1.0), vec2(0.38, 0.92), vec2(0.71, 0.71), vec2(0.92, 0.38), vec2(1.0, 0.0), vec2(0.92, -0.38), vec2(0.71, -0.71), vec2(0.38, -0.92),
  vec2(0.0, -0.55), vec2(-0.21, -0.5), vec2(-0.39, -0.39), vec2(-0.5, -0.21), vec2(-0.55, 0.0), vec2(-0.5, 0.21), vec2(-0.39, 0.39), vec2(-0.21, 0.5)
);

void main() {
  vec3 col = texture2D(tScene, vUv).rgb;

  #ifdef USE_DOF
    if (uDof > 0.0) {
      float w = viewZ(vUv);
      float coc = clamp(abs(log((w + 0.002) / (uFocus + 0.002))) * uDof - 0.10, 0.0, 1.0);
      if (coc > 0.01) {
        vec3 acc = col;
        float r = coc * uDofMaxPx;
        float a = hash12(gl_FragCoord.xy) * 6.283;
        mat2 m = mat2(cos(a), sin(a), -sin(a), cos(a));
        for (int i = 0; i < 16; i++) {
          vec2 o = m * DISC[i];
          acc += texture2D(tScene, vUv + o * r * uTexel).rgb;
        }
        col = mix(col, acc / 17.0, smoothstep(0.0, 0.25, coc));
      }
    }
  #endif

  col += texture2D(tBloom, vUv).rgb * uBloom;
  if (uShafts > 0.0) col += texture2D(tShafts, vUv).rgb * uShafts;

  vec3 c = agx(col * uExposure);

  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, uSaturation);
  c = clamp((c - 0.45) * uContrast + 0.45, 0.0, 1.0);
  luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  // Split tone shifts hue only (tints normalized to unit luminance).
  vec3 sh = uShadowTint / max(dot(uShadowTint, vec3(0.2126, 0.7152, 0.0722)), 1e-3);
  vec3 hi = uHighlightTint / max(dot(uHighlightTint, vec3(0.2126, 0.7152, 0.0722)), 1e-3);
  vec3 tint = mix(sh, hi, smoothstep(0.08, 0.8, luma));
  c = mix(c, c * tint, uSplit * 0.26);

  vec2 q = vUv - 0.5;
  float vig = smoothstep(0.32, 0.98, length(q * vec2(1.18, 1.0)));
  c *= 1.0 - vig * uVignette;

  c += (hash12(gl_FragCoord.xy + uSeed) - 0.5) * uGrain; // dithers gradients too
  c = mix(clamp(c, 0.0, 1.0), uFadeColor, uFade);
  gl_FragColor = vec4(c, 1.0);
}
`;
