/**
 * The city view: Constantinople in 3D, entered by flying down close to the
 * city on the map and left by climbing high above it (worldScene.ts decides
 * when; MapCanvas veils the switch). Its hills and shores come from the
 * committed terrain, its walls, churches, forums and harbours from the dated
 * plan in src/data/cities/, and it stands under the same sky as the map.
 *
 * Units are the city frame's: about 2.8 km each, the plan's centre at the
 * origin, the sea at y = 0.
 */
import { Group, Mesh, Scene, Vector2, Vector3, Vector4, type IUniform, type Texture, type WebGLRenderer } from 'three';
import type { CityPlan, CityStructure } from '../../../data/schema';
import { createCityFrame } from '../../../lib/cityFrame';
import { resolveCity } from '../../../lib/cityTimeline';
import type { Mood } from '../../../lib/mood';
import { bendY, curvatureUniforms, occludedByHorizon } from '../curvature';
import { createDroneRig, lookVector, type DronePose, type DroneRig } from '../droneRig';
import { createPacer } from '../pace';
import type { FrameExtras } from '../postfx/pipeline';
import type { QualitySettings } from '../postfx/quality';
import { createAir } from '../sky/atmosphere';
import { createClouds } from '../sky/clouds';
import { createSkyDome } from '../sky/dome';
import { createCityShips } from './cityShips';
import { createHouses, layLots } from './houses';
import { aqueduct, boom, buildLandmark, type Pt, type Site } from './landmarks';
import { Mason, structureMaterials } from './mason';
import { createSunShadow } from './sunShadow';
import { createCityTerrain, loadCityGround } from './terrain';
import { buildWall } from './walls';

/** Leave the city when the camera climbs above this; arrive at this height. */
export const CITY_EXIT_ALTITUDE = 2.1;
export const CITY_ARRIVAL_ALTITUDE = 1.05;
const CITY_MAX_Y = 2.4;
/** Seconds for a building to rise or go. */
const BUILD_SECONDS = 1.4;

/** Named views for screenshots and debugging (city units, around the plan's centre). */
export const CITY_VIEWS: Record<string, DronePose> = {
  'marmara-north': { x: -0.3, y: 0.95, z: 2.1, yaw: 0, pitch: -0.52 },
  'city-centre': { x: 0.62, y: 0.26, z: 0.86, yaw: -0.75, pitch: -0.36 },
  'land-walls': { x: -2.02, y: 0.11, z: 0.55, yaw: 0.55, pitch: -0.22 },
  'asia-skyline': { x: 1.35, y: 0.12, z: 0.1, yaw: -1.5, pitch: -0.1 },
  'golden-horn': { x: 0.42, y: 0.2, z: -0.62, yaw: -2.35, pitch: -0.24 },
  'hagia-sophia': { x: 0.36, y: 0.085, z: 0.42, yaw: -0.62, pitch: -0.2 },
};

/** Shared sky textures drawn once by the world view. */
export interface SkyKit {
  waves: Texture;
  cloudMap: Texture;
  billow: Texture;
  noise: Texture;
}

export interface CityView {
  scene: Scene;
  rig: DroneRig;
  readonly extras: FrameExtras;
  readonly altitude: number;
  readonly stats: { lots: number };
  setMood(mood: Mood): void;
  /** Build what stands in `year` over several frames, so the map keeps moving meanwhile. */
  prepare(year: number): Promise<void>;
  setYear(year: number): void;
  setQuality(settings: QualitySettings): void;
  update(deltaSeconds: number, timeSeconds: number): void;
  resize(width: number, height: number): void;
  /** Lon/lat → CSS px; only points on the city's plan are visible. */
  project(lon: number, lat: number, width: number, height: number): { x: number; y: number; visible: boolean };
  /** Place the camera arriving from the map: looking at `target` with this heading and pitch. */
  arrive(target: { lon: number; lat: number } | null, yaw: number, pitch: number): void;
  /** Where the camera looks (lon/lat) and how, to leave toward the map. */
  departure(): { lon: number; lat: number; yaw: number; pitch: number };
  setView(name: string): boolean;
  setDrone(pose: Partial<DronePose>): void;
  dispose(): void;
}

interface Built {
  s: CityStructure;
  variant: string;
  group: Group;
  casters: Group;
  rise: { value: number };
  target: number;
}

export async function createCityView(
  canvas: HTMLElement,
  renderer: WebGLRenderer,
  plan: CityPlan,
  kit: SkyKit,
  options: { quality: QualitySettings; onViewChange: () => void },
): Promise<CityView> {
  const frame = createCityFrame(plan.page.bbox, plan.page.magnification);
  const ground = await loadCityGround(plan.id, frame);
  const pace = createPacer();
  const unit = frame.units(1);
  const scene = new Scene();

  const { rect } = ground;
  const air = createAir({ kmPerUnit: 1.3, edgeMist: [-1.1, 0.9], rect: [rect.x, rect.z, rect.w, rect.d] });
  const sun = createSunShadow(options.quality.shadowMapSize);
  const cloudParams = { value: new Vector4(1 / 21, 0.2, 0.45, 0.8) };
  const cloudDrift = { value: new Vector2(3.1, 1.7) };
  const cam = { value: new Vector3() };
  const pixel = { value: 0.001 };
  const shared: Record<string, IUniform> = {
    ...(air.uniforms as unknown as Record<string, IUniform>),
    ...(sun.uniforms as unknown as Record<string, IUniform>),
    uCloudMap: { value: kit.cloudMap },
    uCloudParams: cloudParams,
    uCloudDrift: cloudDrift,
    uWaves: { value: kit.waves },
    uNoise: { value: kit.noise },
    uCam: cam,
    uPixel: pixel,
    uMetres: { value: frame.metresPerUnit },
  };
  await pace.rest();
  const terrain = createCityTerrain(plan, frame, ground, shared);
  scene.add(terrain.group);
  sun.casters.add(terrain.casters);

  await pace.rest();
  const lots = await layLots(plan, frame, ground, pace);
  await pace.rest();
  const houses = createHouses(lots, frame, shared, { uYear: terrain.uniforms.uYear, uDensity: terrain.uniforms.uDensity });
  scene.add(houses.group);
  sun.casters.add(houses.casters);
  await pace.rest();
  const ships = createCityShips(plan, frame, ground, shared);
  scene.add(ships.group);
  sun.casters.add(ships.casters);
  await pace.rest();
  const dome = createSkyDome(shared);
  scene.add(dome.mesh);
  const clouds = createClouds(shared, kit.billow, new Vector4(0.62, 0.98, 0.9, 16), options.quality.clouds ?? { scale: 0.3, steps: 20 });

  // ---- walls and monuments: one mesh per dated variant, built when first needed ----
  const site: Site = { unit, y: (x, z) => ground.yAt(x, z), toPage: (lon, lat) => frame.toPage(lon, lat) };
  const harbours = plan.features.filter((f) => f.kind === 'harbour' && f.ring).map((f) => f.ring!.map((p) => frame.toPage(p[0], p[1])));
  const inRing = (p: Pt, ring: Pt[]) => {
    let hit = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      if (ring[i].z > p.z !== ring[j].z > p.z && p.x < ((ring[j].x - ring[i].x) * (p.z - ring[i].z)) / (ring[j].z - ring[i].z) + ring[i].x) hit = !hit;
    }
    return hit;
  };
  const breachGate = plan.structures.find((s) => s.stages.some((g) => g.variant === 'breached') && s.position);
  const walls = {
    coast: ground.meta.coast.map((l) => l.map((p) => frame.toPage(p[0], p[1]))),
    open: (p: Pt) => harbours.some((r) => inRing(p, r)),
    breach: breachGate?.position ? frame.toPage(...breachGate.position) : null,
  };
  const built = new Map<string, Built>();
  const raise = (s: CityStructure, variant: string): Built | null => {
    const key = `${s.id}:${variant}`;
    const known = built.get(key);
    if (known) return known;
    const mason = new Mason(unit);
    if (s.kind === 'aqueduct' && s.path) aqueduct(mason, site, s.path.map((p) => frame.toPage(p[0], p[1])), 1.35);
    else if (s.kind === 'chain' && s.path) boom(mason, site, frame.toPage(...s.path[0]), frame.toPage(...s.path[s.path.length - 1]));
    else if (!buildWall(mason, site, s, variant, walls)) buildLandmark(mason, site, s, variant);
    if (mason.empty) return null;
    const geometry = mason.build();
    const mats = structureMaterials(shared);
    mats.tall.value = 70 * unit;
    const mesh = new Mesh(geometry, mats.material);
    const shadow = new Mesh(geometry, mats.cast);
    mesh.frustumCulled = shadow.frustumCulled = false;
    const group = new Group();
    group.add(mesh);
    const casters = new Group();
    casters.add(shadow);
    scene.add(group);
    sun.casters.add(casters);
    const b: Built = { s, variant, group, casters, rise: mats.rise, target: 0 };
    built.set(key, b);
    return b;
  };

  const margin = 0.3;
  const rig = createDroneRig(canvas, options.onViewChange, {
    groundY: (x, z) => ground.yAt(x, z),
    bounds: { minX: -frame.width / 2 - margin, maxX: frame.width / 2 + margin, minZ: -frame.depth / 2 - margin, maxZ: frame.depth / 2 + margin },
    maxY: CITY_MAX_Y,
    minClear: 0.022,
    speedFloor: 0.08,
    curveRadius: (altitude) => 70 + altitude * 26,
    peaks: 0.25,
    idle: true,
  });
  rig.setDrone(CITY_VIEWS['marmara-north']);

  const probe = new Vector3();
  const viewSpace = new Vector3();
  let viewportHeight = 900;
  let changed = true;
  let settled = false;

  /** Where the centre of the view meets the ground (city units). */
  const lookTarget = () => {
    const d = rig.drone;
    const [lx, , lz] = lookVector(d.yaw, d.pitch);
    const reach = Math.min(rig.distance, rig.altitude * 8 + 1.2);
    return { x: d.x + lx * reach, z: d.z + lz * reach };
  };
  const clampToPlan = (x: number, z: number) => ({
    x: Math.min(frame.width / 2 - margin, Math.max(-frame.width / 2 + margin, x)),
    z: Math.min(frame.depth / 2 - margin, Math.max(-frame.depth / 2 + margin, z)),
  });

  const extras: FrameExtras = { clouds, sunDir: air.uniforms.uSunDir.value, shafts: 0.6 };
  const view: CityView = {
    scene,
    rig,
    extras,
    get altitude() {
      return rig.altitude;
    },
    get stats() {
      return { lots: lots.length };
    },
    setMood(mood) {
      air.setMood(mood);
      dome.setClouds(mood.clouds);
      cloudParams.value.y = 0.16 + mood.clouds * 0.16;
      extras.shafts = (0.35 + 0.5 * mood.bloom) * (1 - mood.night * 0.7);
      changed = true;
    },
    async prepare(year) {
      for (const { structure, stage } of resolveCity(plan, year).structures) {
        if (pace.due) await pace.rest();
        raise(structure, stage.variant);
      }
    },
    setYear(year) {
      const state = resolveCity(plan, year);
      terrain.setState(state);
      ships.setState(state);
      for (const b of built.values()) b.target = 0;
      for (const { structure, stage } of state.structures) {
        const b = raise(structure, stage.variant);
        if (!b) continue;
        b.target = 1;
        if (!settled) b.rise.value = 1;
      }
      settled = true;
      changed = true;
    },
    setQuality(next) {
      if (next.clouds) clouds.setQuality(next.clouds);
    },
    resize(width, height) {
      viewportHeight = height * renderer.getPixelRatio();
      rig.resize(width, height);
    },
    update(dt, t) {
      rig.update(dt);
      air.uniforms.uTime.value = t;
      cloudDrift.value.set(3.1 + t * 0.006, 1.7 + t * 0.002);
      let building = false;
      for (const b of built.values()) {
        if (b.rise.value !== b.target) {
          const step = dt / BUILD_SECONDS;
          b.rise.value = b.target > b.rise.value ? Math.min(1, b.rise.value + step) : Math.max(0, b.rise.value - step);
          building = true;
        }
        b.group.visible = b.casters.visible = b.rise.value > 0;
      }
      const alt = rig.altitude;
      cam.value.copy(rig.camera.position);
      pixel.value = (2 * Math.tan((rig.camera.fov * Math.PI) / 360)) / viewportHeight;
      air.setView(rig.drone.y, 9.5 + alt * 6, 0.16, 0.45 / (1 + alt * 3));
      air.update(renderer);
      const before = terrain.uniforms.uDensity.value as number;
      terrain.update(rig.camera, viewportHeight, dt);
      if (Math.abs((terrain.uniforms.uDensity.value as number) - before) > 1e-4) building = true;
      const at = lookTarget();
      const pull = Math.min(1, (alt * 2.6 + 0.35) / Math.max(1e-3, Math.hypot(at.x - rig.drone.x, at.z - rig.drone.z)));
      const cx = rig.drone.x + (at.x - rig.drone.x) * pull;
      const cz = rig.drone.z + (at.z - rig.drone.z) * pull;
      sun.update(renderer, cx, cz, Math.min(3.2, 0.42 + alt * 1.9), air.uniforms.uSunDir.value, changed || building);
      changed = false;
      houses.update(rig.camera);
      dome.update(rig.camera, Math.min(1, alt * 0.12));
    },
    project(lon, lat, width, height) {
      const p = frame.toPage(lon, lat);
      if (Math.abs(p.x) > frame.width / 2 || Math.abs(p.z) > frame.depth / 2) return { x: 0, y: 0, visible: false };
      const camera = rig.camera;
      const y = bendY(p.x, ground.yAt(p.x, p.z), p.z);
      viewSpace.set(p.x, y, p.z).applyMatrix4(camera.matrixWorldInverse);
      if (viewSpace.z > -camera.near) return { x: 0, y: 0, visible: false };
      const c = curvatureUniforms.uCurveCenter.value;
      if (occludedByHorizon(camera.position, { x: p.x, y, z: p.z }, c.x, c.y, curvatureUniforms.uCurveRadius.value)) return { x: 0, y: 0, visible: false };
      probe.set(p.x, y, p.z).project(camera);
      return {
        x: ((probe.x + 1) / 2) * width,
        y: ((1 - probe.y) / 2) * height,
        visible: Math.abs(probe.x) <= 1.05 && Math.abs(probe.y) <= 1.05,
      };
    },
    arrive(target, yaw, pitch) {
      const p = target ? frame.toPage(target.lon, target.lat) : { x: 0.1, z: 0.25 };
      const t = clampToPlan(p.x, p.z);
      const down = Math.min(1.2, Math.max(0.38, -pitch));
      const back = CITY_ARRIVAL_ALTITUDE / Math.tan(down);
      rig.setDrone({ x: t.x - Math.sin(yaw) * back, y: CITY_ARRIVAL_ALTITUDE, z: t.z + Math.cos(yaw) * back, yaw, pitch: -down });
      clouds.reset();
    },
    departure() {
      const t = lookTarget();
      const { lon, lat } = frame.fromPage(t.x, t.z);
      return { lon, lat, yaw: rig.drone.yaw, pitch: rig.drone.pitch };
    },
    setView(name) {
      const v = CITY_VIEWS[name];
      if (!v) return false;
      rig.setDrone(v);
      clouds.reset();
      return true;
    },
    setDrone(pose) {
      rig.setDrone(pose);
      clouds.reset();
    },
    dispose() {
      rig.dispose();
      for (const b of built.values()) b.group.traverse((o) => o instanceof Mesh && o.geometry.dispose());
      houses.dispose();
      ships.dispose();
      terrain.dispose();
      ground.dispose();
      dome.dispose();
      clouds.dispose();
      sun.dispose();
      air.dispose();
    },
  };
  return view;
}
