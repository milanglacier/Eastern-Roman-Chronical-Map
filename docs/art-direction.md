# Art direction: the living world

The map is a **real-looking 3D world you can fly through**, from the curve of the
earth down to the streets of Constantinople, lit by the hour and the weather of its
century. It is a world, not a map with effects on it. Test every visual decision
against this question:

> Would someone stop the timeline just to look at this frame?

## Hard rules

1. **Free-look camera, never an overview-map camera.** The drone camera
   (`src/map/three/droneRig.ts`) looks anywhere: 360° around, from straight down to
   up at the sky, flying low among the mountains. An orbit camera around a ground
   target reads as a map whatever the styling (see *History* below).
2. **Everything is drawn by code, from map data.** No photographs, no photo textures,
   no generated images. The repo holds only measured fields (heights, coastline) and
   dated plans; colour, light, water, clouds, trees and buildings are computed. Ask
   before adding any external dataset.
3. **Detail at every height.** Coming closer must always show something new: ranges,
   then ridges, then gullies and forests, then trees, roofs, walls and ships.
   Nothing may blur, pop or shimmer on the way.
4. **Things stand up.** Mountains are exaggerated (`src/lib/relief.ts`), and towns,
   trees and ships are larger than life, so the world reads from the air.
5. **One light.** Sky, haze, sea, clouds, land and buildings all take their light from
   the same sun and the same air. The era moods (`src/data/moods.json`) set it, from
   dawn in 330 to night in 1453.
6. **Natural colours in the scene.** Imperial purple-gold is reserved for the empire
   and the UI. Use it only for:
   - the UI chrome
   - the empire's frontier line and the glow along its inner edge
   - emblems: city names and event roundels

   Never recolour the sky, sea or land purple. Both attempts were rejected: a
   pastel lilac scene "looked like neon, gouache", and a deep purple scene "looked
   dead, lifeless".
7. **True to the year.** Towns, landmarks, walls, ships and sea lanes appear only when
   they stood or sailed. The dates live in `src/data/`.
8. **Rule #1.** The state is the Eastern Roman Empire / Rome, never "Byzantine".

## What each layer should feel like

- **Air.** Clear overhead, warm and hazy toward the horizon. Distance fades into the
  colour of the sky behind it. A low sun may dazzle, but the land under it stays
  readable.
- **Land.** Dry gold in the south, deep green in the north and on wet slopes, bare
  rock where it is steep, snow above a snowline that falls with latitude. Valleys
  are carved by water, never by random noise.
- **The Empire's lands** keep their full colour; the world outside is slightly greyer
  and cooler. The frontier is a thin line of gold.
- **Sea.** Deep blue offshore, turquoise in the shallows, white only where it breaks on
  the shore. Moving swell and a glitter path under the sun.
- **Clouds** stand over their own shadows, and open up over whatever the camera frames.
- **Towns on the map** are small and dense, and each has its own shape: walls, a
  harbour, a church, and the landmark it was known for.
- **Constantinople** is a place of its own, entered through a veil of cloud. Terracotta
  roofs, lime-washed walls, lead domes, banded brick and stone. By night it is lit by
  lamps.

## UI palette

| Role | Value |
|---|---|
| Imperial purple (scrims, buttons, panels) | `rgba(28, 11, 40, …)` |
| Gilt | `--gilt`, `--gilt-bright` in `src/styles/theme.css` |
| Event panel leaf | `--parchment` |
| Legend terrain swatches | sampled from the rendered world at noon (`src/ui/Legend.tsx`) |

## History (why the rules exist)

Screenshots of every earlier look are in `docs/screenshots/archive/`; the plans are in
`.plans/completed/`.

1. **Satellite + miniature city** (v1 branch): built on a satellite photograph. It
   read as realistic and game-like, but the detail stopped where the photo did.
2. **Painted diorama: a failed try, removed from the code.** Gouache brush strokes under
   an orbit camera. The author: "it now has the painted art style, but still as a
   map".
3. **Clockwork / Game-of-Thrones titles: rejected, removed from the code.** A
   carved-stone model in a dark hall, seen with an orbit camera: "still a 2.5D
   god-like view".
4. **Living chronicle map: replaced, removed from the code.** Parchment, ink hachures and
   watercolour, with Constantinople as a floor mosaic and pop-up cards. The free-look
   camera, the era moods, the timeline and the aerial tour came from this round and
   are kept. The look itself was judged "not stunning": flat washes left little to
   discover up close.
5. **The living world** (current): asked for as 3D "with a lot of details, with stunning
   visuals", rewritten from scratch.
