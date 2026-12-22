/**
 * The world view: the Roman world as a living landscape under a real sky,
 * flown with the free-look drone. It owns everything in the scene; the host
 * (MapCanvas) owns the renderer, the post pipeline and the loop, and pushes
 * era moods and years in.
 *
 * Flying down close to Constantinople enters its city view (city/cityView.ts),
 * a scene of its own; climbing high above it returns to the map. `scene`,
 * `rig` and `extras` always name the view on screen.
 */
import { Scene, Vector2, Vector3, Vector4, type IUniform, type PerspectiveCamera, type WebGLRenderer } from 'three';
import { cities, cityPlans, seaLanes, snapshots } from '../../data';
import { CITY_EXIT_ALTITUDE, createCityView, type CityView } from './city/cityView';
import { YEAR_MIN } from '../../data/schema';
import type { Mood } from '../../lib/mood';
import { snapshotForYear } from '../../lib/timeline';
import { createEmpireTour, createPoseFollower } from './aerialTour';
import { bendY, curvatureUniforms, occludedByHorizon } from './curvature';
import { createDroneRig, dronePathPose, horizonReach, lookVector, type DronePose, type DroneRig } from './droneRig';
import type { WorldFields } from './earth/fields';
import { createFlora } from './earth/flora';
import { createGround } from './earth/ground';
import { createTerrainSynth } from './earth/synth';
import { groundToLonLat, lonLatToGround } from './geo';
import { createCloudMap, createNoiseTexture, createWaveTexture } from './gpu/noiseTextures';
import type { FrameExtras } from './postfx/pipeline';
import type { QualitySettings } from './postfx/quality';
import { createShips } from './life/ships';
import { createTowns, townSites } from './life/towns';
import { createAir } from './sky/atmosphere';
import { createBillowNoise, createClouds } from './sky/clouds';
import { createSkyDome } from './sky/dome';
import { blankTerritoryTexture, createTerritoryController } from './territory';

export interface ScreenPoint {
  x: number;
  y: number;
  visible: boolean;
}

/** What the host needs from the camera on screen (the map's drone or the city's). */
export type ViewRig = Pick<DroneRig, 'camera' | 'distance' | 'pose' | 'drone' | 'enabled' | 'flyTo' | 'update' | 'resize' | 'dispose'>;

export type ViewMode = 'world' | 'city';

export interface WorldView {
  /** The scene and camera on screen (the map, or the city view). */
  readonly scene: Scene;
  readonly rig: ViewRig;
  readonly mode: ViewMode;
  /** Clouds and sun for the pipeline. */
  readonly extras: FrameExtras;
  /** Focus blur wanted by the view on screen. */
  readonly dof: number;
  /** Build the city view if it is not there yet; false when it cannot be. */
  prepareCity(): Promise<boolean>;
  /** Swap between the map and the city view, placing the camera to continue the flight. */
  setMode(mode: ViewMode): void;
  resize(width: number, height: number): void;
  setMood(mood: Mood): void;
  setYear(year: number): void;
  setQuality(settings: QualitySettings): void;
  /** Per frame: animations, flights and the GPU caches. */
  update(deltaSeconds: number, timeSeconds: number): void;
  /** Lon/lat → CSS px in a viewport of the given size (bent + horizon-occluded). */
  project(lon: number, lat: number, width: number, height: number): ScreenPoint;
  /**
   * The aerial tour while the timeline plays: on, the map camera flies the
   * era's shot; off, it glides to rest. Handing the camera over (any input,
   * a guided flight) stops it until it is switched on again; leaving the
   * city view while it is on picks it back up. Never runs in the city view.
   */
  setTour(on: boolean): void;
  /** The guided flight from where the camera is, over the Aegean, to Constantinople. */
  playJourney(): Promise<boolean>;
  /** Screenshot/debug: pin the journey camera at progress u (0..1). */
  journeyAt(u: number): void;
  /** Screenshot/debug: place the camera (a drone pose). */
  setView(pose: Record<string, number>): void;
  /** Screenshot/debug: enter the city view at a named view. */
  setCityView(name: string): boolean;
  readonly stats: { patches: number; trees: number };
  dispose(): void;
}

const DEG = Math.PI / 180;
/** Fallback centre of Constantinople (the peninsula). */
const CITY_LONLAT: [number, number] = [28.955, 41.018];
/**
 * Enter the city view below this altitude when looking at the city (world
 * units); leaving it puts the map camera back well above, so the two never
 * trade places by themselves.
 */
export const CITY_ENTER_ALTITUDE = 1.5;
const CITY_ENTER_REACH = 0.8;
export const MAP_RETURN_ALTITUDE = 2.6;
/** Seconds after a switch before the next can be asked for. */
const SWITCH_COOLDOWN = 1.2;
/** Start building the city when the camera comes this close to it. */
const CITY_PREPARE_ALTITUDE = 9;
/** Length of the guided flight to Constantinople. */
const FLIGHT_SECONDS = 14;
/** Tour follower stiffness (1/s): a gentle pick-up, then a steady follow. */
const TOUR_OMEGA_START = 0.8;
const TOUR_OMEGA = 2.2;
const TOUR_PICKUP_SECONDS = 3;
/** Cloud deck over the map (world units). */
const CLOUD_BASE = 0.72;
const CLOUD_TOP = 1.6;

/**
 * The guided flight: high over the Aegean → dive over the Dardanelles → skim
 * the Marmara → low toward Constantinople, close enough to enter its city view.
 */
function droneJourney(): DronePose[] {
  const at = (lon: number, lat: number, y: number, yawDeg: number, pitchDeg: number): DronePose => {
    const g = lonLatToGround(lon, lat);
    return { x: g.x, y, z: g.z, yaw: yawDeg * DEG, pitch: pitchDeg * DEG };
  };
  return [
    at(24.6, 35.6, 26, 32, -30),
    at(25.6, 38.9, 9, 42, -16),
    at(26.4, 40.15, 3.4, 52, -8),
    at(27.8, 40.66, 2.3, 60, -5),
    at(27.95, 40.7, 1.9, 62, -10),
    at(28.34, 40.73, 1.3, 66, -25),
  ];
}

export function createWorldView(
  canvas: HTMLElement,
  fields: WorldFields,
  options: {
    renderer: WebGLRenderer;
    quality: QualitySettings;
    onViewChange?: () => void;
    /** The camera wants to enter or leave the city view; the host veils the switch and calls setMode. */
    onModeRequest?: (mode: ViewMode) => void;
    /** Compile a scene's shaders ahead of its first frame. */
    precompile?: (scene: Scene, camera: PerspectiveCamera) => Promise<void>;
  },
): WorldView {
  const { renderer } = options;
  let quality = options.quality;
  const scene = new Scene();

  const air = createAir({ kmPerUnit: 0.95 });
  const waves = createWaveTexture(renderer);
  const cloudMap = createCloudMap(renderer);
  const billow = createBillowNoise(renderer);
  const noise = createNoiseTexture(renderer);
  const cloudParams = { value: new Vector4(1 / 104, 0.35, 0.6, (CLOUD_BASE + CLOUD_TOP) / 2) };
  const cloudDrift = { value: new Vector2(0, 0) };
  const shared: Record<string, IUniform> = {
    ...(air.uniforms as unknown as Record<string, IUniform>),
    uCloudMap: { value: cloudMap.texture },
    uCloudParams: cloudParams,
    uCloudDrift: cloudDrift,
    uWaves: { value: waves.texture },
    uNoise: { value: noise.texture },
  };

  const sites = townSites(cities);
  const synth = createTerrainSynth(renderer, fields, { macroScale: quality.macroScale, tileSize: quality.tileSize, towns: sites });
  const blank = blankTerritoryTexture();
  const ground = createGround(synth, shared, blank);
  scene.add(ground.mesh);
  const life = { value: quality.life };
  const flora = createFlora(synth, shared, life, sites);
  scene.add(flora.mesh);
  const towns = createTowns(cities, sites, fields, synth, shared);
  scene.add(towns.group);
  const ships = createShips(seaLanes, shared);
  scene.add(ships.group);
  const dome = createSkyDome(shared);
  scene.add(dome.mesh);
  const clouds = createClouds(shared, billow.texture, new Vector4(CLOUD_BASE, CLOUD_TOP, 3.1, 6.5), quality.clouds ?? { scale: 0.3, steps: 20 });

  const territoryCtl = createTerritoryController(ground.territory);
  territoryCtl.prewarm();
  let snapYear: number | null = null;

  const cityAt = (() => {
    const c = cities.find((x) => x.id === 'constantinople');
    return c ? lonLatToGround(c.lonlat[0], c.lonlat[1]) : lonLatToGround(...CITY_LONLAT);
  })();

  // Constantinople has a city view of its own, built when first approached.
  // While the map is on screen its year and mood wait here.
  const cityPlan = cityPlans.get('constantinople') ?? null;
  let city: CityView | null = null;
  let cityBuilding: Promise<CityView | null> | null = null;
  let mode: ViewMode = 'world';
  let disposed = false;
  let mood: Mood | null = null;
  let year = YEAR_MIN;
  let size = { width: 1, height: 1 };
  let sinceSwitch = SWITCH_COOLDOWN;
  let switchAsked = false;
  const prepareCity = (): Promise<CityView | null> => {
    if (!cityPlan) return Promise.resolve(null);
    cityBuilding ??= createCityView(
      canvas,
      renderer,
      cityPlan,
      { waves: waves.texture, cloudMap: cloudMap.texture, billow: billow.texture, noise: noise.texture },
      { quality, onViewChange: () => options.onViewChange?.() },
    ).then(
      async (view) => {
        if (!disposed) await view.prepare(year);
        if (disposed) {
          view.dispose();
          return null;
        }
        view.resize(size.width, size.height);
        if (mood) view.setMood(mood);
        view.setYear(year);
        await options.precompile?.(view.scene, view.rig.camera);
        if (disposed) {
          view.dispose();
          return null;
        }
        city = view;
        view.resize(size.width, size.height);
        return view;
      },
      (err: unknown) => {
        console.warn('city view unavailable:', err);
        return null;
      },
    );
    return cityBuilding;
  };

  const groundY = (x: number, z: number) => {
    const { lon, lat } = groundToLonLat(x, z);
    return fields.yAt(lon, lat);
  };
  let viewportHeight = 900;
  const onRigChange = () => options.onViewChange?.();

  // Aerial tour state: `tourWanted` follows playback; `tour` is what the camera does now.
  const empireTour = createEmpireTour();
  const follower = createPoseFollower();
  let tourWanted = false;
  let tour: 'off' | 'flying' | 'coasting' = 'off';
  let tourClock = 0;
  let tourYear: number = YEAR_MIN;
  const startTour = () => {
    tour = 'flying';
    tourClock = 0;
    follower.reset(drone.drone);
  };
  const drone = createDroneRig(canvas, onRigChange, {
    groundY,
    // The user takes the camera: the tour yields until playback is restarted.
    onUserInput: () => {
      tour = 'off';
    },
  });
  // Open on the whole Empire, where the tour begins.
  drone.setDrone(empireTour.poseAt(YEAR_MIN));

  function updateTour(deltaSeconds: number): void {
    if (tour === 'off') return;
    // A guided flight (the journey, north-up) has taken the camera.
    if (drone.flying) {
      tour = 'off';
      return;
    }
    if (tour === 'flying') {
      tourClock += deltaSeconds;
      const k = Math.min(1, tourClock / TOUR_PICKUP_SECONDS);
      const omega = TOUR_OMEGA_START + (TOUR_OMEGA - TOUR_OMEGA_START) * k * k * (3 - 2 * k);
      drone.setDrone(follower.step(empireTour.poseAt(tourYear), deltaSeconds, omega));
    } else {
      if (!follower.coast(deltaSeconds)) tour = 'off';
      drone.setDrone(follower.pose);
    }
  }

  function applyTowns(year: number): void {
    ground.setTowns(
      cities
        .filter((c) => year >= c.from && year <= c.to)
        .map((c) => {
          const g = lonLatToGround(c.lonlat[0], c.lonlat[1]);
          return { x: g.x, z: g.z, radius: c.rank === 1 ? 0.34 : 0.2, light: c.id === 'constantinople' ? 1.5 : c.rank === 1 ? 0.9 : 0.6 };
        }),
    );
  }

  const probe = new Vector3();
  const viewSpace = new Vector3();
  const extras: FrameExtras = { clouds, sunDir: air.uniforms.uSunDir.value, shafts: 0.6 };

  /** Ask to enter the city when flying low toward it, or to leave when climbing out. */
  function considerSwitch(deltaSeconds: number): void {
    sinceSwitch += deltaSeconds;
    if (mode === 'world' && drone.altitude < CITY_PREPARE_ALTITUDE && Math.hypot(drone.drone.x - cityAt.x, drone.drone.z - cityAt.z) < 14) void prepareCity();
    if (switchAsked || sinceSwitch < SWITCH_COOLDOWN) return;
    if (mode === 'world') {
      if (!city || drone.flying || drone.altitude > CITY_ENTER_ALTITUDE) return;
      const d = drone.drone;
      const [lx, , lz] = lookVector(d.yaw, d.pitch);
      const reach = Math.min(drone.distance, drone.altitude * 8 + 0.5);
      const lookAt = Math.hypot(d.x + lx * reach - cityAt.x, d.z + lz * reach - cityAt.z);
      const above = Math.hypot(d.x - cityAt.x, d.z - cityAt.z);
      if (lookAt > CITY_ENTER_REACH && above > CITY_ENTER_REACH * 0.6) return;
    } else if (!city || city.rig.flying || city.altitude < CITY_EXIT_ALTITUDE) {
      return;
    }
    switchAsked = true;
    options.onModeRequest?.(mode === 'world' ? 'city' : 'world');
  }

  const view: WorldView = {
    get scene() {
      return mode === 'city' && city ? city.scene : scene;
    },
    get rig() {
      return mode === 'city' && city ? city.rig : drone;
    },
    get mode() {
      return mode;
    },
    get extras() {
      return mode === 'city' && city ? city.extras : extras;
    },
    get dof() {
      return 0;
    },
    get stats() {
      return { patches: ground.patches, trees: flora.blocks * 256 };
    },
    prepareCity: async () => (await prepareCity()) !== null,
    setMode(next) {
      switchAsked = false;
      sinceSwitch = 0;
      if (next === mode || !city) return;
      if (next === 'city') {
        // Continue the dive: look at the same place, from the city's height.
        const d = drone.drone;
        const [lx, , lz] = lookVector(d.yaw, d.pitch);
        const reach = Math.min(drone.distance, drone.altitude * 8 + 0.5);
        const tx = d.x + lx * reach;
        const tz = d.z + lz * reach;
        // Looking elsewhere (entered by clicking the marker): arrive over the city's heart.
        const near = Math.hypot(tx - cityAt.x, tz - cityAt.z) < 1.2;
        if (mood) city.setMood(mood);
        city.setYear(year);
        mode = 'city';
        drone.enabled = false;
        city.rig.enabled = true;
        city.arrive(near ? groundToLonLat(tx, tz) : null, d.yaw, d.pitch);
        tour = 'off';
      } else {
        // Climb back out over the city on the map, keeping the heading.
        const dep = city.departure();
        const g = lonLatToGround(dep.lon, dep.lat);
        const down = Math.min(1.2, Math.max(0.42, -dep.pitch));
        const back = MAP_RETURN_ALTITUDE / Math.tan(down);
        city.rig.enabled = false;
        drone.enabled = true;
        mode = 'world';
        drone.setDrone({ x: g.x - Math.sin(dep.yaw) * back, y: MAP_RETURN_ALTITUDE, z: g.z + Math.cos(dep.yaw) * back, yaw: dep.yaw, pitch: -down });
        clouds.reset();
        if (tourWanted) startTour();
      }
      options.onViewChange?.();
    },
    resize(width, height) {
      size = { width, height };
      viewportHeight = height * renderer.getPixelRatio();
      city?.resize(width, height);
      drone.resize(width, height);
    },
    setMood(next) {
      mood = next;
      if (mode === 'city') city?.setMood(next);
      air.setMood(next);
      dome.setClouds(next.clouds);
      synth.setSun(air.uniforms.uSunDir.value);
      cloudParams.value.y = 0.24 + next.clouds * 0.3;
      cloudParams.value.z = 0.5 + 0.2 * next.clouds;
      extras.shafts = (0.35 + 0.5 * next.bloom) * (1 - next.night * 0.7);
    },
    setYear(next_) {
      year = next_;
      tourYear = year;
      if (mode === 'city') city?.setYear(year);
      towns.setYear(year);
      ships.setYear(year);
      const next = snapshotForYear(snapshots, year).year;
      if (next === snapYear) return;
      const animate = snapYear !== null;
      snapYear = next;
      territoryCtl.setSnapshot(next, animate);
      applyTowns(year);
    },
    setQuality(next) {
      quality = next;
      life.value = next.life;
      city?.setQuality(next);
      if (next.clouds) clouds.setQuality(next.clouds);
    },
    update(deltaSeconds, timeSeconds) {
      considerSwitch(deltaSeconds);
      if (mode === 'city' && city) {
        city.update(deltaSeconds, timeSeconds);
        return;
      }
      drone.update(deltaSeconds);
      updateTour(deltaSeconds);
      territoryCtl.update(deltaSeconds);
      air.uniforms.uTime.value = timeSeconds;
      cloudDrift.value.set(timeSeconds * 0.035, timeSeconds * 0.012);
      const alt = drone.altitude;
      // The air stays clear over what the camera frames, near or far.
      air.setView(drone.drone.y, alt * 8.5 + 56, 0.3, 1.1 / (1 + alt * 0.5));
      air.update(renderer);
      synth.update({ ...drone.drone, altitude: alt });
      const reach = horizonReach(drone.drone.y, curvatureUniforms.uCurveRadius.value);
      ground.update(drone.camera, reach, viewportHeight);
      flora.update(drone.camera, alt, groundY);
      towns.update(drone.camera, deltaSeconds);
      ships.update(drone.camera, alt, timeSeconds, deltaSeconds);
      dome.update(drone.camera, Math.min(1, Math.max(0, (alt - 7) / 55)));
    },
    project(lon, lat, width, height) {
      if (mode === 'city' && city) return city.project(lon, lat, width, height);
      const g = lonLatToGround(lon, lat);
      const y = bendY(g.x, fields.yAt(lon, lat), g.z);
      const cam = drone.camera;
      viewSpace.set(g.x, y, g.z).applyMatrix4(cam.matrixWorldInverse);
      if (viewSpace.z > -cam.near) return { x: 0, y: 0, visible: false };
      const c = curvatureUniforms.uCurveCenter.value;
      if (occludedByHorizon(cam.position, { x: g.x, y, z: g.z }, c.x, c.y, curvatureUniforms.uCurveRadius.value)) {
        return { x: 0, y: 0, visible: false };
      }
      probe.set(g.x, y, g.z).project(cam);
      return {
        x: ((probe.x + 1) / 2) * width,
        y: ((1 - probe.y) / 2) * height,
        visible: Math.abs(probe.x) <= 1.05 && Math.abs(probe.y) <= 1.05,
      };
    },
    setTour(on) {
      tourWanted = on;
      if (on) {
        if (mode === 'world' && tour !== 'flying') startTour();
      } else if (tour === 'flying') {
        tour = 'coasting';
      }
    },
    playJourney() {
      tour = 'off';
      return drone.playDronePath([drone.drone, ...droneJourney()], FLIGHT_SECONDS);
    },
    journeyAt(u) {
      drone.setDrone(dronePathPose(droneJourney(), Math.min(1, Math.max(0, u))));
    },
    setView(p) {
      if (mode === 'city' && city) {
        city.setDrone(p as Partial<DronePose>);
        return;
      }
      drone.setDrone(p as Partial<DronePose>);
      clouds.reset();
    },
    setCityView(name) {
      if (!city) return false;
      if (mode !== 'city') this.setMode('city');
      return city.setView(name);
    },
    dispose() {
      disposed = true;
      city?.dispose();
      drone.dispose();
      territoryCtl.dispose();
      ground.dispose();
      flora.dispose();
      towns.dispose();
      ships.dispose();
      dome.dispose();
      clouds.dispose();
      synth.dispose();
      air.dispose();
      waves.dispose();
      cloudMap.dispose();
      billow.dispose();
      noise.dispose();
      blank.dispose();
    },
  };
  return view;
}
