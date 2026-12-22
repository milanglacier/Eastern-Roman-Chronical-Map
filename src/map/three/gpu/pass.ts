/** One-off and per-frame full-screen shader passes into render targets (or regions of them). */
import { GLSL3, NoBlending, ShaderMaterial, WebGLRenderer, WebGLRenderTarget, type IUniform } from 'three';
import { FullScreenQuad } from '../postfx/fullscreenQuad';

const VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export function passMaterial(
  fragmentShader: string,
  uniforms: Record<string, IUniform>,
  defines: Record<string, string | number> = {},
): ShaderMaterial {
  return new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERT,
    fragmentShader: `precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp sampler3D;\nin vec2 vUv;\n${fragmentShader}`,
    uniforms,
    defines,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });
}

const quad = new FullScreenQuad();

/** Draw `material` over a target, or over a pixel region of it. Restores the previous target. */
export function runPass(
  renderer: WebGLRenderer,
  material: ShaderMaterial,
  target: WebGLRenderTarget | null,
  region?: { x: number; y: number; w: number; h: number },
  layer = 0,
): void {
  const prev = renderer.getRenderTarget();
  const autoClear = renderer.autoClear;
  renderer.autoClear = false;
  if (target) {
    if (region) {
      target.viewport.set(region.x, region.y, region.w, region.h);
      target.scissor.set(region.x, region.y, region.w, region.h);
      target.scissorTest = true;
    } else {
      target.viewport.set(0, 0, target.width, target.height);
      target.scissorTest = false;
    }
  }
  renderer.setRenderTarget(target, layer);
  quad.material = material;
  quad.render(renderer);
  renderer.setRenderTarget(prev);
  renderer.autoClear = autoClear;
}

/** Have a pass's shader compiled in the background, for a material first needed later on. */
export function warmPass(renderer: WebGLRenderer, material: ShaderMaterial, target: WebGLRenderTarget): void {
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  quad.material = material;
  quad.warm(renderer);
  renderer.setRenderTarget(prev);
}
