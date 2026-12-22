/**
 * One sun shadow map for the city: an orthographic depth render around what
 * the camera looks at. It works in the unbent city, so the curved horizon
 * never distorts a shadow, and is redrawn only when the view, the light or
 * the buildings have moved on.
 */
import { DepthTexture, LessEqualCompare, LinearFilter, Matrix4, OrthographicCamera, RedFormat, Scene, UnsignedByteType, UnsignedIntType, Vector3, Vector4, WebGLRenderTarget, type WebGLRenderer } from 'three';

export const SUN_SHADOW_GLSL = /* glsl */ `
uniform highp sampler2DShadow uSunMap;
uniform mat4 uSunMat;
uniform vec4 uSunInfo;   // texel in uv, normal offset, softness, unused
float sunShadow(vec3 p, vec3 n) {
  vec3 q = (uSunMat * vec4(p + n * uSunInfo.y, 1.0)).xyz;
  vec2 b = abs(q.xy - 0.5) * 2.0;
  float edge = max(b.x, b.y);
  if (edge >= 1.0 || q.z >= 1.0) return 1.0;
  float a = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853;
  mat2 r = mat2(cos(a), sin(a), -sin(a), cos(a)) * (uSunInfo.x * uSunInfo.z);
  float s = texture(uSunMap, q)
    + texture(uSunMap, vec3(q.xy + r * vec2(0.9, 0.3), q.z))
    + texture(uSunMap, vec3(q.xy + r * vec2(-0.4, 0.95), q.z))
    + texture(uSunMap, vec3(q.xy + r * vec2(-0.85, -0.5), q.z))
    + texture(uSunMap, vec3(q.xy + r * vec2(0.45, -0.9), q.z));
  return mix(s * 0.2, 1.0, smoothstep(0.86, 1.0, edge));
}
`;

export interface SunShadow {
  casters: Scene;
  uniforms: {
    uSunMap: { value: DepthTexture };
    uSunMat: { value: Matrix4 };
    uSunInfo: { value: Vector4 };
  };
  /** Cover `extent` units around a ground point. Returns true when redrawn. */
  update(renderer: WebGLRenderer, x: number, z: number, extent: number, sun: Vector3, changed: boolean): boolean;
  dispose(): void;
}

export function createSunShadow(size: number): SunShadow {
  const depth = new DepthTexture(size, size, UnsignedIntType);
  depth.compareFunction = LessEqualCompare;
  depth.minFilter = LinearFilter;
  depth.magFilter = LinearFilter;
  const target = new WebGLRenderTarget(size, size, { format: RedFormat, type: UnsignedByteType, generateMipmaps: false, depthTexture: depth });
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const casters = new Scene();
  casters.matrixWorldAutoUpdate = true;
  const uniforms = { uSunMap: { value: depth }, uSunMat: { value: new Matrix4() }, uSunInfo: { value: new Vector4(1 / size, 0.001, 1.6, 0) } };
  const toUv = new Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  const last = { x: Infinity, z: Infinity, extent: 0, sun: new Vector3() };
  return {
    casters,
    uniforms,
    update(renderer, x, z, extent, sun, changed) {
      const moved = Math.hypot(x - last.x, z - last.z) > last.extent * 0.12;
      const zoomed = extent > last.extent * 1.12 || extent < last.extent * 0.7;
      if (!changed && !moved && !zoomed && sun.distanceToSquared(last.sun) < 1e-6) return false;
      last.x = x;
      last.z = z;
      last.extent = extent;
      last.sun.copy(sun);
      const dir = sun.clone();
      dir.y = Math.max(dir.y, 0.14);
      dir.normalize();
      const reach = extent * 1.6 + 0.4;
      // Snap to whole texels so edges do not crawl as the camera flies.
      camera.position.set(x, 0, z).addScaledVector(dir, reach);
      camera.lookAt(x, 0, z);
      camera.updateMatrixWorld();
      const step = (extent * 2) / size;
      const local = new Vector3(0, 0, 0).applyMatrix4(camera.matrixWorldInverse.copy(camera.matrixWorld).invert());
      const ox = local.x - Math.round(local.x / step) * step;
      const oy = local.y - Math.round(local.y / step) * step;
      camera.left = -extent + ox;
      camera.right = extent + ox;
      camera.top = extent + oy;
      camera.bottom = -extent + oy;
      camera.near = 0;
      camera.far = reach * 2;
      camera.updateProjectionMatrix();
      uniforms.uSunMat.value.multiplyMatrices(toUv, camera.projectionMatrix).multiply(camera.matrixWorldInverse);
      uniforms.uSunInfo.value.y = step * 1.7;
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(casters, camera);
      renderer.setRenderTarget(null);
      return true;
    },
    dispose() {
      target.dispose();
      depth.dispose();
    },
  };
}
