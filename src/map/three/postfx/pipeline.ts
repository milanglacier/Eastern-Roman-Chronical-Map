/**
 * The render pipeline (every pass explicit, no EffectComposer):
 *
 *   scene ─► sceneRT (HDR, MSAA, depth) ─► clouds ─► combine (HDR)
 *              ├─► bloom: prefilter ─► dual-Kawase chain
 *              ├─► sun shafts (when the sun is near the frame)
 *              └─► composite: focus, bloom, shafts, tone curve, era grade ─► canvas
 */
import {
  AdditiveBlending,
  Color,
  DepthTexture,
  HalfFloatType,
  LinearFilter,
  NoBlending,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  DepthStencilFormat,
  UnsignedInt248Type,
  Vector2,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type PerspectiveCamera,
  type Texture,
} from 'three';
import type { Mood } from '../../../lib/mood';
import type { Clouds } from '../sky/clouds';
import { FullScreenQuad } from './fullscreenQuad';
import type { QualitySettings } from './quality';
import {
  BLOOM_DOWN_FRAG,
  BLOOM_PREFILTER_FRAG,
  BLOOM_UP_FRAG,
  COMBINE_FRAG,
  COMPOSITE_FRAG,
  FULLSCREEN_VERT,
  SHAFTS_FRAG,
} from './shaders';

export interface PipelineParams {
  /** Focus blur per unit of log distance from the focus (0 = everything sharp). */
  dof: number;
  /** View distance in focus. */
  focus: number;
  grain: number;
  vignette: number;
  /** 0..1 fade to `fadeColor`. */
  fade: number;
  fadeColor: Color;
}

/** What to draw this frame besides the scene itself. */
export interface FrameExtras {
  clouds: Clouds | null;
  /** Direction to the sun and how strongly it throws shafts. */
  sunDir: Vector3;
  shafts: number;
}

export interface Pipeline {
  readonly params: PipelineParams;
  readonly settings: QualitySettings;
  setSize(width: number, height: number, pixelRatio: number): void;
  setMood(mood: Mood): void;
  /** Compile everything a scene may draw, shown yet or not, without holding up the frame. */
  precompile(view: Scene, camera: PerspectiveCamera): Promise<void>;
  setQuality(settings: QualitySettings): void;
  render(scene: Scene, camera: PerspectiveCamera, extras: FrameExtras): void;
  dispose(): void;
}

function rt(w: number, h: number): WebGLRenderTarget {
  return new WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type: HalfFloatType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
  });
}

function shader(fragmentShader: string, uniforms: Record<string, { value: unknown }>, defines: Record<string, string> = {}): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    uniforms,
    defines,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });
}

export function createPipeline(renderer: WebGLRenderer, initial: QualitySettings): Pipeline {
  let settings = initial;
  let width = 1;
  let height = 1;
  let pixelRatio = 1;
  let bloomAmount = 0.3;

  const params: PipelineParams = {
    dof: 0,
    focus: 50,
    grain: 0.016,
    vignette: 0.34,
    fade: 0,
    fadeColor: new Color(0x0b0b10),
  };

  let sceneRT: WebGLRenderTarget | null = null;
  let hdrRT: WebGLRenderTarget | null = null;
  let shaftRT: WebGLRenderTarget | null = null;
  let bloomMips: WebGLRenderTarget[] = [];
  const quad = new FullScreenQuad();

  const combineMat = shader(COMBINE_FRAG, { tScene: { value: null }, tClouds: { value: null }, uClouds: { value: 0 } });
  const prefilterMat = shader(BLOOM_PREFILTER_FRAG, {
    tColor: { value: null },
    uTexel: { value: new Vector2() },
    uThreshold: { value: 1.05 },
    uKnee: { value: 0.7 },
  });
  const downMat = shader(BLOOM_DOWN_FRAG, { tColor: { value: null }, uTexel: { value: new Vector2() } });
  const upMat = shader(BLOOM_UP_FRAG, { tColor: { value: null }, uTexel: { value: new Vector2() } });
  upMat.blending = AdditiveBlending;
  const shaftMat = shader(SHAFTS_FRAG, { tColor: { value: null }, uSun: { value: new Vector2() }, uStrength: { value: 1 } });

  const u = {
    tScene: { value: null as Texture | null },
    tDepth: { value: null as Texture | null },
    tBloom: { value: null as Texture | null },
    tShafts: { value: null as Texture | null },
    uTexel: { value: new Vector2() },
    uNearFar: { value: new Vector2(0.1, 1000) },
    uFocus: { value: 50 },
    uDof: { value: 0 },
    uDofMaxPx: { value: 7 },
    uBloom: { value: 0.3 },
    uShafts: { value: 0 },
    uExposure: { value: 1 },
    uSaturation: { value: 1 },
    uContrast: { value: 1 },
    uShadowTint: { value: new Color(0.5, 0.5, 0.5) },
    uHighlightTint: { value: new Color(0.5, 0.5, 0.5) },
    uSplit: { value: 0 },
    uGrain: { value: 0.02 },
    uVignette: { value: 0.4 },
    uFade: { value: 0 },
    uFadeColor: { value: new Color() },
    uSeed: { value: 0 },
  };
  let compositeMat = makeComposite();
  function makeComposite(): ShaderMaterial {
    const defines: Record<string, string> = {};
    if (settings.dof) defines.USE_DOF = '';
    return shader(COMPOSITE_FRAG, u as Record<string, { value: unknown }>, defines);
  }

  function disposeTargets(): void {
    sceneRT?.depthTexture?.dispose();
    sceneRT?.dispose();
    hdrRT?.dispose();
    shaftRT?.dispose();
    for (const m of bloomMips) m.dispose();
    sceneRT = hdrRT = shaftRT = null;
    bloomMips = [];
  }

  function buildTargets(): void {
    disposeTargets();
    const w = Math.max(1, Math.round(width * pixelRatio));
    const h = Math.max(1, Math.round(height * pixelRatio));
    sceneRT = new WebGLRenderTarget(w, h, { type: HalfFloatType, format: RGBAFormat, samples: settings.msaa, depthBuffer: true, stencilBuffer: true });
    sceneRT.depthTexture = new DepthTexture(w, h, UnsignedInt248Type);
    sceneRT.depthTexture.format = DepthStencilFormat;
    hdrRT = rt(w, h);
    shaftRT = rt(w >> 2, h >> 2);
    let bw = Math.max(1, w >> 1);
    let bh = Math.max(1, h >> 1);
    for (let i = 0; i < settings.bloomLevels && Math.min(bw, bh) > 4; i++) {
      bloomMips.push(rt(bw, bh));
      bw = Math.max(1, bw >> 1);
      bh = Math.max(1, bh >> 1);
    }
  }

  function pass(material: ShaderMaterial, target: WebGLRenderTarget | null): void {
    quad.material = material;
    renderer.setRenderTarget(target);
    quad.render(renderer);
  }

  const sun = new Vector3();
  const fwd = new Vector3();
  let frame = 0;

  return {
    params,
    get settings() {
      return settings;
    },
    setSize(w, h, pr) {
      if (w === width && h === height && pr === pixelRatio && sceneRT) return;
      width = w;
      height = h;
      pixelRatio = pr;
      buildTargets();
    },
    setMood(mood) {
      u.uExposure.value = mood.exposure * 1.3;
      u.uSaturation.value = 0.42 + 0.6 * mood.saturation;
      u.uContrast.value = mood.contrast * 1.07;
      u.uShadowTint.value.setRGB(...mood.shadowTint);
      u.uHighlightTint.value.setRGB(...mood.highlightTint);
      u.uSplit.value = mood.split;
      bloomAmount = mood.bloom;
    },
    async precompile(view, camera) {
      // Programs depend on the target they draw into.
      if (!sceneRT) buildTargets();
      const before = renderer.getRenderTarget();
      renderer.setRenderTarget(sceneRT);
      const done = renderer.compileAsync(view, camera);
      renderer.setRenderTarget(before);
      await done;
    },
    setQuality(next) {
      settings = next;
      compositeMat.dispose();
      compositeMat = makeComposite();
      buildTargets();
    },
    render(scene, camera, extras) {
      if (!sceneRT) buildTargets();
      const src = sceneRT!;
      const hdr = hdrRT!;
      renderer.setRenderTarget(src);
      renderer.clear();
      renderer.render(scene, camera);

      const clouds = extras.clouds && settings.clouds ? extras.clouds.render(renderer, camera, src.depthTexture!, src.width, src.height) : null;
      combineMat.uniforms.tScene.value = src.texture;
      combineMat.uniforms.tClouds.value = clouds;
      combineMat.uniforms.uClouds.value = clouds ? 1 : 0;
      pass(combineMat, hdr);

      // Bloom.
      if (bloomMips.length) {
        prefilterMat.uniforms.tColor.value = hdr.texture;
        prefilterMat.uniforms.uTexel.value.set(1 / hdr.width, 1 / hdr.height);
        pass(prefilterMat, bloomMips[0]);
        for (let i = 1; i < bloomMips.length; i++) {
          downMat.uniforms.tColor.value = bloomMips[i - 1].texture;
          downMat.uniforms.uTexel.value.set(1 / bloomMips[i - 1].width, 1 / bloomMips[i - 1].height);
          pass(downMat, bloomMips[i]);
        }
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        for (let i = bloomMips.length - 1; i > 0; i--) {
          upMat.uniforms.tColor.value = bloomMips[i].texture;
          upMat.uniforms.uTexel.value.set(1 / bloomMips[i].width, 1 / bloomMips[i].height);
          pass(upMat, bloomMips[i - 1]);
        }
        renderer.autoClear = autoClear;
      }

      // Sun shafts, while the sun is in front of the camera and near the frame.
      camera.getWorldDirection(fwd);
      const ahead = fwd.dot(extras.sunDir);
      let shafts = 0;
      if (extras.shafts > 0 && ahead > 0.15) {
        sun.copy(camera.position).addScaledVector(extras.sunDir, camera.far * 0.5).project(camera);
        const off = Math.max(Math.abs(sun.x), Math.abs(sun.y));
        shafts = extras.shafts * Math.max(0, 1 - Math.max(0, off - 0.9) / 0.9);
        if (shafts > 0.01) {
          shaftMat.uniforms.tColor.value = bloomMips[1]?.texture ?? hdr.texture;
          shaftMat.uniforms.uSun.value.set(sun.x * 0.5 + 0.5, sun.y * 0.5 + 0.5);
          pass(shaftMat, shaftRT);
        }
      }

      frame = (frame + 1) % 97;
      u.tScene.value = hdr.texture;
      u.tDepth.value = src.depthTexture;
      u.tBloom.value = bloomMips[0]?.texture ?? null;
      u.tShafts.value = shaftRT!.texture;
      u.uShafts.value = shafts > 0.01 ? shafts : 0;
      u.uTexel.value.set(1 / src.width, 1 / src.height);
      u.uNearFar.value.set(camera.near, camera.far);
      u.uFocus.value = params.focus;
      u.uDof.value = params.dof;
      u.uDofMaxPx.value = 5.5 * pixelRatio;
      u.uGrain.value = params.grain;
      u.uVignette.value = params.vignette;
      u.uFade.value = params.fade;
      u.uFadeColor.value.copy(params.fadeColor);
      u.uSeed.value = frame * 1.37;
      u.uBloom.value = bloomMips.length ? (0.1 + bloomAmount * 0.42) / Math.max(1, bloomMips.length - 1) : 0;
      pass(compositeMat, null);
    },
    dispose() {
      disposeTargets();
      quad.dispose();
      for (const m of [combineMat, prefilterMat, downMat, upMat, shaftMat, compositeMat]) m.dispose();
    },
  };
}
