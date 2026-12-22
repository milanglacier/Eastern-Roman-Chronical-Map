import { useEffect, useRef } from 'react';
import { LinearSRGBColorSpace, NoToneMapping, WebGLRenderer } from 'three';
import { moods } from '../data';
import { sampleMood, type Mood } from '../lib/mood';
import { useAppStore } from '../state/store';
import { loadWorldFields } from './three/earth/fields';
import { createWorldView, type ViewMode } from './three/worldScene';
import {
  ENTER_CITY_EVENT,
  JOURNEY_EVENT,
  LEAVE_CITY_EVENT,
  NORTH_UP_EVENT,
  setCameraHeading,
  setProjector,
} from './three/projection';
import { createPipeline } from './three/postfx/pipeline';
import {
  QUALITY_PRESETS,
  createFrameProbe,
  initialTier,
  nextLowerTier,
  type QualityTier,
} from './three/postfx/quality';
import { createPerfMonitor, perfModeFromUrl, type PerfMonitor } from './three/perf';

/** The graphics card behind a context (empty when the browser hides it). */
function gpuName(renderer: WebGLRenderer): string {
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
}

/**
 * Three.js host. Owns the renderer, the post pipeline, the loop and the era
 * mood; the world view (worldScene.ts) owns everything in the scene. React
 * only owns the container div.
 */
export function MapCanvas() {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    (async () => {
      const fields = await loadWorldFields();
      if (disposed) {
        fields.dispose();
        return;
      }

      let renderer: WebGLRenderer;
      try {
        // No canvas MSAA: the pipeline renders into its own MSAA target.
        renderer = new WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
      } catch (err) {
        console.warn('WebGL unavailable, map disabled:', err);
        fields.dispose();
        return;
      }
      const tierInfo = initialTier(gpuName(renderer));
      let tier: QualityTier = tierInfo.tier;
      const pixelRatioFor = (t: QualityTier) => Math.min(window.devicePixelRatio || 1, QUALITY_PRESETS[t].maxPixelRatio);
      renderer.setPixelRatio(pixelRatioFor(tier));
      renderer.outputColorSpace = LinearSRGBColorSpace; // the composite pass encodes
      renderer.toneMapping = NoToneMapping;
      renderer.info.autoReset = false;
      host.appendChild(renderer.domElement);

      const pipeline = createPipeline(renderer, QUALITY_PRESETS[tier]);
      const bumpView = useAppStore.getState().bumpView;

      // The switch between the map and a city view passes through a veil of
      // painted cloud: it thickens while zooming in (or out), the scenes swap
      // behind it, and it thins while the zoom carries on.
      const veil = document.createElement('div');
      veil.className = 'city-veil';
      veil.setAttribute('aria-hidden', 'true');
      host.appendChild(veil);
      let switching = false;
      const switchTo = async (next: ViewMode) => {
        if (switching || world.mode === next) return;
        switching = true;
        const inward = next === 'city';
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        const [s0, s1, s2] = inward ? [1, 1.18, 1.42] : [1.42, 1.18, 1];
        try {
          await veil.animate(
            [
              { opacity: 0, transform: `scale(${s0})` },
              { opacity: 1, transform: `scale(${s1})` },
            ],
            { duration: reduce ? 120 : 480, easing: 'cubic-bezier(0.5, 0, 0.9, 0.6)', fill: 'forwards' },
          ).finished;
          if (inward) await world.prepareCity();
          world.setMode(next);
          useAppStore.getState().setCityView(world.mode === 'city' ? 'constantinople' : null);
          await veil.animate(
            [
              { opacity: 1, transform: `scale(${s1})` },
              { opacity: 0, transform: `scale(${s2})` },
            ],
            { duration: reduce ? 160 : 900, easing: 'cubic-bezier(0.2, 0.5, 0.4, 1)', fill: 'forwards' },
          ).finished;
        } finally {
          switching = false;
        }
      };

      const world = createWorldView(
        renderer.domElement,
        fields,
        {
          renderer,
          quality: QUALITY_PRESETS[tier],
          onModeRequest: (next) => void switchTo(next),
          precompile: pipeline.precompile,
        },
      );

      // Era mood + territory follow the year.
      let mood: Mood = sampleMood(moods, useAppStore.getState().year);
      let moodYear = useAppStore.getState().year;
      const applyYear = (year: number) => {
        moodYear = year;
        mood = sampleMood(moods, year);
        world.setMood(mood);
        pipeline.setMood(mood);
        world.setYear(year);
      };
      applyYear(moodYear);
      // Towns, trees and ships are first drawn when the camera comes down to them.
      void pipeline.precompile(world.scene, world.rig.camera);
      // Playing the timeline flies the aerial tour over the map (not with
      // reduced motion; the city view never tours).
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      let playing = false;
      const applyPlaying = (next: boolean) => {
        if (next === playing) return;
        playing = next;
        world.setTour(next && !reduceMotion);
      };
      applyPlaying(useAppStore.getState().isPlaying);
      const unsubscribe = useAppStore.subscribe((s) => {
        if (s.year !== moodYear) applyYear(s.year);
        applyPlaying(s.isPlaying);
      });

      const resize = () => {
        const w = host.clientWidth || 1;
        const h = host.clientHeight || 1;
        renderer.setSize(w, h);
        pipeline.setSize(w, h, renderer.getPixelRatio());
        world.resize(w, h);
      };
      const observer = new ResizeObserver(resize);
      observer.observe(host);
      resize();

      setProjector((lon, lat) => world.project(lon, lat, host.clientWidth || 1, host.clientHeight || 1));
      const onNorthUp = () => void world.rig.flyTo({ heading: 0 }, 0.9);
      window.addEventListener(NORTH_UP_EVENT, onNorthUp);
      const onJourney = async () => {
        if (world.mode === 'city') await switchTo('world');
        void world.playJourney();
      };
      window.addEventListener(JOURNEY_EVENT, onJourney);
      const onEnterCity = () => void switchTo('city');
      const onLeaveCity = () => void switchTo('world');
      window.addEventListener(ENTER_CITY_EVENT, onEnterCity);
      window.addEventListener(LEAVE_CITY_EVENT, onLeaveCity);

      const setTier = (next: QualityTier) => {
        tier = next;
        renderer.setPixelRatio(pixelRatioFor(next));
        pipeline.setQuality(QUALITY_PRESETS[next]);
        world.setQuality(QUALITY_PRESETS[next]);
        resize();
      };
      const probe = createFrameProbe();

      // ?perf / ?perf=bench: diagnostics overlay and benchmark (three/perf.ts).
      const perfMode = perfModeFromUrl();
      const perf: PerfMonitor | null =
        perfMode === 'off'
          ? null
          : createPerfMonitor(
              {
                renderer,
                container: host,
                world,
                tier: () => tier,
                msaa: () => pipeline.settings.msaa,
                year: () => useAppStore.getState().year,
                setYear: (y) => useAppStore.getState().setYear(y),
                pause: () => useAppStore.getState().pause(),
                enterCity: async (name) => {
                  await world.prepareCity();
                  if (world.setCityView(name)) useAppStore.getState().setCityView('constantinople');
                },
                leaveCity: () => {
                  world.setMode('world');
                  useAppStore.getState().setCityView(null);
                },
              },
              perfMode,
            );

      let frozenTime: number | null = null;
      let frames = 0;
      let lastTimeMs = 0;
      let lastCam = '';
      renderer.setAnimationLoop((timeMs: number) => {
        const frameMs = lastTimeMs ? timeMs - lastTimeMs : 16;
        const delta = Math.min(0.1, frameMs / 1000);
        lastTimeMs = timeMs;
        const t = frozenTime ?? timeMs / 1000;
        const cpuStart = performance.now();
        world.update(delta, t);
        const cam = world.rig.camera;
        const canvas = renderer.domElement; // a resized view moves the markers too
        const camKey = `${cam.position.x.toFixed(4)},${cam.position.y.toFixed(4)},${cam.position.z.toFixed(4)},${cam.quaternion.w.toFixed(5)},${cam.quaternion.y.toFixed(5)},${canvas.width}x${canvas.height}`;
        if (camKey !== lastCam) {
          lastCam = camKey;
          setCameraHeading(world.rig.pose.heading);
          bumpView();
        }
        pipeline.params.focus = world.rig.distance;
        pipeline.params.dof = world.dof;
        renderer.info.reset();
        perf?.gpuBegin();
        pipeline.render(world.scene, cam, world.extras);
        perf?.gpuEnd();
        perf?.frame(frameMs, performance.now() - cpuStart);
        frames++;
        // The benchmark holds the tier still so its numbers compare.
        if (!tierInfo.forced && perfMode !== 'bench' && !perf?.benchRunning && probe.push(frameMs)) {
          const lower = nextLowerTier(tier);
          if (lower) {
            console.info(`render pipeline: stepping quality ${tier} → ${lower}`);
            setTier(lower);
          }
        }
      });

      if (import.meta.env.DEV) {
        // Dev-console / screenshot handle. Assigned after the disposed check
        // so a StrictMode-destroyed first mount never wins the race.
        (globalThis as Record<string, unknown>).__ercmDebug = {
          renderer,
          pipeline,
          world,
          rig: world.rig,
          get mood() {
            return mood;
          },
          get tier() {
            return tier;
          },
          get frames() {
            return frames;
          },
          setTier,
          setYear: (y: number) => useAppStore.getState().setYear(y),
          setDrone: (p: Record<string, number>) => world.setView(p),
          journeyAt: (u: number) => world.journeyAt(u),
          cityView: async (name: string) => {
            await world.prepareCity();
            const ok = world.setCityView(name);
            if (ok) useAppStore.getState().setCityView('constantinople');
            return ok;
          },
          mode: () => world.mode,
          playJourney: () => world.playJourney(),
          freezeTime: (t: number | null) => {
            frozenTime = t;
          },
        };
      }

      cleanup = () => {
        setProjector(null);
        window.removeEventListener(NORTH_UP_EVENT, onNorthUp);
        window.removeEventListener(JOURNEY_EVENT, onJourney);
        window.removeEventListener(ENTER_CITY_EVENT, onEnterCity);
        window.removeEventListener(LEAVE_CITY_EVENT, onLeaveCity);
        veil.remove();
        useAppStore.getState().setCityView(null);
        unsubscribe();
        observer.disconnect();
        renderer.setAnimationLoop(null);
        perf?.dispose();
        world.dispose();
        pipeline.dispose();
        fields.dispose();
        renderer.dispose();
      };
    })();

    return () => {
      disposed = true;
      cleanup?.();
      cleanup = null;
      host.replaceChildren();
    };
  }, []);

  return <div ref={hostRef} className="map-canvas" data-testid="map-canvas" />;
}
