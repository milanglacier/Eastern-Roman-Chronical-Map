# East Roman Chronicle Map — Project Conventions

## Rule #1: Naming the Empire

**Never call the empire "Byzantium" / "Byzantine Empire" / "拜占庭".** In all UI copy,
data content (both English and Chinese), code identifiers, and documentation, the state
is the **Eastern Roman Empire (东罗马帝国)**, or simply **Rome / the Empire (罗马 / 帝国)**.

- The *artistic style* may be described as "byzantine art style" in design notes only.
- The *city* founded in 330 is Constantinople (君士坦丁堡); its pre-330 name Byzantion
  may appear only in historical context about the city itself.
- Tests assert that data files never use the forbidden names for the state.

## Project Shape

- Vite + React + TypeScript static site. Three.js renders the world in `src/map/three/`
  as a **living 3D world**: land, sea, sky, clouds, trees and towns drawn by code from a
  few baked fields, bent over a curved horizon, flown with a free-look drone camera and
  lit by the era moods, with Constantinople as a detailed city scene of its own. No
  photographs or image assets; ask before adding any external dataset. React renders the UI
  (timeline, event panel, header) and the DOM marker overlays (events, cities); zustand
  is the shared store. Look and rules: `docs/art-direction.md`; pipeline:
  `docs/terrain-3d-spec.md`.
- Colour rule: the scene uses natural colours; imperial purple-gold is only for the UI,
  the empire's frontier and emblems.
- All historical content (events, territory snapshots, cities) lives in JSON assets under
  `src/data/` validated by zod schemas in `src/data/schema.ts` — never hardcode content
  in components.
- Bilingual: every user-facing string is `{en, zh}` in data, or in the i18n dictionary
  (`src/i18n/`) for UI chrome.
- `public/terrain/*` is baked — edit `scripts/assets/terrain-config.json` (straits,
  rivers, climate regions) or `scripts/build-world.mjs` and rerun
  `npm run world:build` instead of editing outputs by hand. The bake is deterministic
  and fully offline (DEM mosaic is committed); see `docs/terrain-3d-spec.md`.

## README

The README is written for visitors, not developers. When updating it, describe the
**experience**: what it feels like to explore the map, fly over the Empire, and follow
its history. Leave out technical details (rendering pipeline, bake steps, file layout,
shaders). Also skip exact, literal accounts of what is on screen, such as panel
positions, marker styles, or which button does what. Technical documentation belongs in
`docs/`.

## Commands

- `npm run dev` — dev server
- `npm test` — vitest (data validation + unit + component tests)
- `npm run build` — static build
- `npm run world:build` — rebake the world fields (height/surface/climate) and the city
  ground
- `npm run city:build` — rebake only the city ground (`public/city/<id>/`) from
  `scripts/assets/city/<id>.json` and the committed z13 DEM crop
- `npm run world:fetch-dem` — re-download the DEM mosaic (only if bbox/zoom changes)
- `npm run perf` — the in-page benchmark (`?perf=bench`) in Chrome, printed as a table;
  `?perf` on any URL shows the performance overlay. Plan and status:
  `.plans/active/render-performance/`
