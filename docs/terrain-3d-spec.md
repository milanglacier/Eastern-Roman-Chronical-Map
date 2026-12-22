# 3D world: pipeline and world model

The map is a real-time Three.js scene (WebGL2). A few small baked fields go to the
GPU, which draws the land from them, finer and finer around the camera. A physical
sky lights it. Everything seen is computed: there are no photographs or painted
textures. The look is defined in `docs/art-direction.md`.

## World model (single source of truth)

- **Ground plane.** Plate carrée at `4 world units / degree`: lon −12..60 → X 0..288
  (east +), lat 59..24 → Z 0..140 (south +), Y up. Constants and converters:
  `src/map/three/geo.ts`. `src/lib/hex.ts` stays the canonical bbox.
- **UV space.** Every world field shares one UV space over that rect, **north = V 0**,
  `flipY = false`.
- **Vertical scale.** `reliefY()` (`src/lib/relief.ts`): metres → world units, the sea at
  exactly 0, high ground exaggerated more than plains. One function, with a GLSL twin,
  feeds the mesh, the camera's ground and the marker projection.
- **Curved earth** (`curvature.ts`). Rendered positions drop by `d² / 2R` with ground
  distance from a bend centre under the camera; `R` follows the altitude
  (`droneCurveRadius`), so there is a true horizon at every height. The TypeScript
  twins (`bendY`, `rayHitBentGround`, `occludedByHorizon`) serve picking, marker
  projection and horizon occlusion. The uniforms are shared by the map and the city;
  only the active camera rig writes them.
- **Depth.** An ordinary 24-bit buffer with stencil. `droneRig.ts` keeps near and far
  tight around the horizon.

## Offline bake (deterministic, offline, committed outputs)

`npm run world:build` runs both bakes. They are pure transforms of committed inputs,
with all noise seeded via `src/lib/prng.ts`.

**`scripts/build-world.mjs`** → `public/terrain/` (about 75 s; `--draft` is quicker and
packs larger files):

| File | Contents |
|---|---|
| `height.bin` | 5760×2800 (80 px/°), companded metres as predictor residuals, deflated |
| `surface.webp` | R distance to the shore, G distance to the nearest river bank, B drainage |
| `climate.png` | R aridity, G sand seas / lava fields, B woodland |
| `world.json` | sizes, bbox, encodings; zod-validated at load |

It conforms the DEM to the coastline, opens the straits, fills modern reservoirs,
routes water over the whole land to find drainage and river courses, and derives the
climate from latitude, height, rain shadow and the regions in
`scripts/assets/terrain-config.json`. `scripts/assets/world-preview.png` is for
eyeballing and is not shipped.

**`scripts/build-city.mjs`** (`npm run city:build`, about 2 s) → `public/city/<id>/`:
`ground.bin` (heights and shore distance, the same codec) and `ground.json` (bboxes,
coast lines), from `scripts/assets/city/<id>.json` and the committed z13 DEM crop.

**Heights are never read back through a canvas.** Browsers that guard against
fingerprinting (Brave, and others in their strict modes) add noise to `getImageData`;
one wrong bit in a height is a spike in the ground. So heights ship as deflated bytes
and are decoded exactly (`src/lib/planes.ts`, `src/lib/heightCodec.ts`).

`npm run world:fetch-dem` (network, only if the bbox or zoom changes) rebuilds the
committed DEM mosaic.

## Runtime modules (`src/map/three/`)

**Host**
- **`MapCanvas.tsx`** owns the renderer, the post pipeline, the loop, the era mood and
  the quality tiers, and veils the switch between map and city. Its DEV handle is
  `globalThis.__ercmDebug`: `setYear`, `setDrone`, `journeyAt(u)`, `playJourney`,
  `cityView(name)` (async), `mode()`, `freezeTime`, `setTier`, `frames`, `world`.
- **`worldScene.ts`** assembles the world and exposes `project()` for the DOM overlays,
  `playJourney()` (14 s, from wherever the camera is), `setTour()`, `prepareCity()` and
  `setMode()`. The page opens on the whole Empire; nothing flies until asked.

**Camera**
- **`droneRig.ts`**: the free-look drone (mouse, touch, keys, guided paths through
  `dronePathPose`).
- **`aerialTour.ts`**: the tour flown while the timeline plays on the map.
  - Each snapshot is framed on its territory (area centroid pulled a quarter of the way
    toward Constantinople, RMS radius → height and pitch), Gaussian-smoothed along
    playback time, with a slow yaw drift. The pose is a pure function of the
    fractional year.
  - The playback clock (`src/lib/playback.ts`) gives each era `2.5 s + years / 20`
    (about 119 s for all of history), eased by a monotone cubic.
  - A critically damped follower picks the drone up from where it is and coasts it to
    rest on pause. Any input or guided flight hands the camera back until play is
    pressed again. The city view never tours; reduced motion turns it off.

**Land** (`earth/`)
- **`fields.ts`**: loads the baked fields; keeps heights and coast on the CPU for the
  drone's clearance and the markers.
- **`synth.ts`**: the terrain synthesizer. It draws height, normals, colour, forest, sun
  shadow and sky occlusion into cached maps: once for the whole world, and again for
  four nested tiles that follow the camera, each about 3× finer. Below the DEM's
  resolution the relief is erosion noise running down the slope it sits on. Frames
  only sample these caches; the shadow maps are redrawn when the sun moves.
- **`quadtree.ts`** + **`ground.ts`**: CDLOD patches with morphing, and the ground
  shader: the cached land, the sea (four wave trains, sky reflection, sun glitter,
  shallows, surf), rivers, and the empire's frontier. Open sea skips all land work.
- **`flora.ts`**: trees, placed in the vertex shader from the woodland map in three rings
  around the camera. Nothing is stored per tree.

**Life** (`life/`)
- **`towns.ts`** lays out every city in `cities.json` from its own terrain (walls,
  streets, harbour, churches, the landmark named in the data), deterministic per id;
  **`parts.ts`** holds the building shapes; **`ships.ts`** sails the dated lanes in
  `src/data/sea-lanes.json`.

**Sky** (`sky/`)
- **`atmosphere.ts`**: Rayleigh, Mie and ozone scattering, ray-marched into one table that
  the dome, the haze, the sea and the clouds all read. **`dome.ts`** adds sun, moon,
  stars and cirrus. **`clouds.ts`**: a ray-marched cloud layer at reduced resolution,
  accumulated over frames; its coverage map also casts the cloud shadows.

**The city** (`city/`)
- **`cityView.ts`** is a second scene under the same sky, one unit = 2.8 km (10× the
  map). It is built when the camera first comes near, a few milliseconds a frame
  (`pace.ts`), and entered behind the veil.
- **`terrain.ts`** (hills, shore, and a canvas plan of streets, forums and harbours for
  the year), **`houses.ts`** (some tens of thousands of lots, instanced; the year and
  the city's density decide in the shader which stand), **`mason.ts`** (mesh builder
  and the masonry shader), **`landmarks.ts`**, **`walls.ts`**, **`cityShips.ts`**,
  **`sunShadow.ts`** (one shadow map, redrawn only when something changed).
- Structures and their dated stages come from `src/data/cities/constantinople.json`;
  each variant's mesh is built when first needed and rises or sinks as the year passes.
  `src/lib/cityTimeline.ts` resolves the year, `src/lib/cityFrame.ts` the projection.

**Shared GPU code** (`gpu/`): `glsl.ts` (bend, noise, sky and cloud-shadow lookups),
`noiseTextures.ts` (tileable noise, waves, cloud coverage, drawn once at start). In
per-frame shaders use `tfbm()` (one texture lookup) instead of `fbm()`.

**Overlays and post**
- **`territory.ts`**: snapshot polygon → signed distance field, crossfaded over 900 ms;
  rasterized in a worker (`territoryWorker.ts`, `src/lib/territoryRaster.ts`).
- **`projection.ts`**: `projectLonLat` for the DOM markers, the compass heading and the
  DOM → scene events.
- **`postfx/`**: HDR MSAA target → clouds → bloom, sun shafts → tone curve, era grade.
- **`perf.ts`**: `?perf` shows an overlay (GPU, tier, render size, frame and GPU times,
  stalls); `?perf=bench` runs the fixed benchmark. `npm run perf` runs it in Chrome.

**Quality tiers** (`postfx/quality.ts`): `?quality=ultra|high|medium|low`. The tier is
picked from the device and the GPU name, and a frame-time probe steps it down when
frames stay slow. Tiers differ in pixel ratio, MSAA, cache resolution, cloud steps and
the amount of trees; `low` has no volumetric clouds.

**Era moods.** `src/data/moods.json` (zod `MoodKeySchema`) holds keyframes for the key
light, sky, haze, exposure, grade, bloom, clouds and night; `src/lib/mood.ts`
interpolates them by year in linear colour.

## Regression tests

- `world-assets.test.ts`: straits open and sailable from the Atlantic to the Sea of Azov,
  land anchors, shore field against heights, every sea lane on open water.
- `earth.test.ts`: terrain patches tile the map exactly; town layouts.
- `city-plan.test.ts`: the city's data, its ground, and the wall paths.
- `worldlib.test.ts`: height codec, distance transform, PRNG.
- `territory.test.ts`, `relief.test.ts`, `curvature.test.ts`, `drone.test.ts`,
  `aerial-tour.test.ts`, `three-geo.test.ts`, `mood.test.ts`, `postfx.test.ts`,
  `perf.test.ts`, `playback.test.ts`, `data.test.ts` (including Rule #1),
  `components.test.tsx`.
- `hex.test.ts` stays byte-identical.

The WebGL scene is not jsdom-testable. Verify it through the dev server and
`__ercmDebug` screenshots.
