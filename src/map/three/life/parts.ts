/**
 * Small building parts for the towns on the map, each in a unit box: X is the
 * long side, Y starts at the ground. A per-vertex `aPart` names the material.
 */
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  SphereGeometry,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const PART = { wall: 0, roof: 1, stone: 2, lead: 3, gold: 4, cloth: 5, wood: 6 } as const;

function tag(g: BufferGeometry, part: number): BufferGeometry {
  const flat = g.index ? g.toNonIndexed() : g;
  flat.deleteAttribute('uv');
  const round = g.type === 'SphereGeometry' || (g.type === 'CylinderGeometry' && (g as CylinderGeometry).parameters.radialSegments > 8);
  if (!round) flat.computeVertexNormals();
  flat.setAttribute('aPart', new BufferAttribute(new Float32Array(flat.getAttribute('position').count).fill(part), 1));
  return flat;
}

export const box = (w: number, h: number, d: number, x = 0, y = 0, z = 0) => new BoxGeometry(w, h, d).translate(x, y + h / 2, z);
export const cyl = (r: number, h: number, seg: number, x = 0, y = 0, z = 0, top = r) => new CylinderGeometry(top, r, h, seg).translate(x, y + h / 2, z);
export const dome = (r: number, seg: number, x: number, y: number, z: number, squash = 1) =>
  new SphereGeometry(r, seg, Math.max(3, seg >> 1), 0, Math.PI * 2, 0, Math.PI / 2).scale(1, squash, 1).translate(x, y, z);

/** A pitched roof along X with small eaves: `w` long, `d` across. */
export function gable(w: number, h: number, d: number, x = 0, y = 0, z = 0): BufferGeometry {
  const a = w / 2;
  const b = d / 2;
  const v = [
    [-a, 0, b], [a, 0, b], [a, h, 0], [-a, 0, b], [a, h, 0], [-a, h, 0],
    [a, 0, -b], [-a, 0, -b], [-a, h, 0], [a, 0, -b], [-a, h, 0], [a, h, 0],
    [-a, 0, -b], [-a, 0, b], [-a, h, 0],
    [a, 0, b], [a, 0, -b], [a, h, 0],
  ].flat();
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(v), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(v.length), 3));
  return g.translate(x, y, z);
}

/** A four-sided roof. */
export const hip = (w: number, h: number, d: number, x = 0, y = 0, z = 0) =>
  new ConeGeometry(Math.SQRT1_2, 1, 4, 1).rotateY(Math.PI / 4).translate(0, 0.5, 0).scale(w, h, d).translate(x, y, z);

const merge = (list: BufferGeometry[]) => {
  const g = mergeGeometries(list);
  for (const p of list) p.dispose();
  return g;
};

/** Low house with a tiled gable. */
export const house = () => merge([tag(box(1, 0.62, 1), PART.wall), tag(gable(1.1, 0.4, 1.16, 0, 0.6), PART.roof)]);

/** Taller house around a corner, hipped. */
export const tenement = () =>
  merge([
    tag(box(1, 0.78, 0.6, 0, 0, -0.2), PART.wall),
    tag(hip(1.1, 0.24, 0.7, 0, 0.77, -0.2), PART.roof),
    tag(box(0.42, 0.55, 0.5, -0.29, 0, 0.25), PART.wall),
    tag(hip(0.5, 0.18, 0.58, -0.29, 0.54, 0.25), PART.roof),
  ]);

/** Domed cross-in-square church, east end at +X. */
export const church = () =>
  merge([
    tag(box(0.94, 0.4, 0.62), PART.wall),
    tag(gable(0.98, 0.16, 0.34, 0, 0.5), PART.roof),
    tag(box(0.94, 0.12, 0.3, 0, 0.4), PART.wall),
    tag(gable(0.34, 0.16, 0.68, 0, 0.5).rotateY(0), PART.roof),
    tag(box(0.3, 0.12, 0.62, 0, 0.4), PART.wall),
    tag(cyl(0.17, 0.42, 10, 0.47, 0, 0), PART.wall),
    tag(dome(0.17, 10, 0.47, 0.42, 0), PART.lead),
    tag(cyl(0.2, 0.22, 12, 0, 0.54, 0), PART.wall),
    tag(dome(0.23, 14, 0, 0.75, 0, 0.92), PART.lead),
    tag(box(0.025, 0.11, 0.025, 0, 0.95, 0), PART.gold),
    tag(box(0.025, 0.02, 0.07, 0, 1.0, 0), PART.gold),
    tag(box(0.2, 0.3, 0.72, -0.52, 0, 0), PART.wall),
    tag(gable(0.24, 0.08, 0.78, -0.52, 0.3), PART.roof),
  ]);

/** One stretch of curtain wall (unit length, unit height) with merlons. */
export const curtain = () =>
  merge([
    tag(box(1.04, 1.5, 1, 0, -0.65), PART.stone),
    ...[-0.4, -0.2, 0, 0.2, 0.4].map((x) => tag(box(0.11, 0.17, 0.42, x, 0.85, 0.29), PART.stone)),
  ]);

/** Square tower with a crown of merlons. */
export const tower = () =>
  merge([
    tag(box(1, 1.5, 1, 0, -0.6), PART.stone),
    tag(box(1.12, 0.05, 1.12, 0, 0.86), PART.stone),
    ...[-0.42, 0, 0.42].flatMap((a) => [-0.42, 0, 0.42].filter((b) => Math.abs(a) + Math.abs(b) > 0.1).map((b) => tag(box(0.22, 0.12, 0.22, a, 0.9, b), PART.stone))),
  ]);

/** The lighthouse: three storeys, the lamp at the top. */
export const pharos = () =>
  merge([
    tag(box(1.5, 0.08, 1.5), PART.stone),
    tag(new CylinderGeometry(0.4, 0.52, 0.52, 4).rotateY(Math.PI / 4).translate(0, 0.32, 0), PART.stone),
    tag(new CylinderGeometry(0.24, 0.28, 0.26, 8).translate(0, 0.7, 0), PART.stone),
    tag(cyl(0.13, 0.13, 10, 0, 0.83, 0), PART.stone),
    tag(new ConeGeometry(0.17, 0.09, 10).translate(0, 1.0, 0), PART.gold),
  ]);

/** The amphitheatre: an oval ring in arcades, one side broken down. */
export const colosseum = () => {
  const list: BufferGeometry[] = [];
  const N = 28;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    const h = a > 0.5 && a < 2.2 ? 0.55 : 1;
    const s = (r: number, w: number, hh: number, y = 0) =>
      new BoxGeometry(w, hh, 0.055).translate(0, y + hh / 2, r).rotateY(a).scale(1, 1, 0.82);
    list.push(tag(s(0.5, 0.125, h), PART.wall), tag(s(0.4, 0.1, h * 0.62), PART.stone), tag(s(0.31, 0.08, h * 0.32), PART.stone));
  }
  return merge(list);
};

/** A peripteral temple on its steps. */
export const temple = () => {
  const list = [tag(box(1.08, 0.08, 0.6), PART.stone), tag(box(1, 0.05, 0.52, 0, 0.08), PART.stone), tag(box(0.72, 0.5, 0.26, 0, 0.12), PART.wall)];
  for (let i = 0; i < 9; i++) for (const z of [-0.22, 0.22]) list.push(tag(cyl(0.024, 0.5, 6, -0.46 + i * 0.115, 0.13, z), PART.stone));
  for (const x of [-0.46, 0.46]) for (const z of [-0.075, 0.075]) list.push(tag(cyl(0.024, 0.5, 6, x, 0.13, z), PART.stone));
  list.push(tag(box(1, 0.09, 0.5, 0, 0.63), PART.stone), tag(gable(1.03, 0.17, 0.54, 0, 0.72), PART.roof));
  return merge(list);
};

/** A round church under one great dome. */
export const rotunda = () =>
  merge([
    tag(cyl(0.34, 0.36, 18, -0.2), PART.wall),
    tag(new CylinderGeometry(0.24, 0.36, 0.08, 18).translate(-0.2, 0.4, 0), PART.roof),
    tag(cyl(0.24, 0.24, 16, -0.2, 0.42), PART.wall),
    tag(dome(0.27, 16, -0.2, 0.65, 0, 0.95), PART.lead),
    tag(box(0.025, 0.1, 0.025, -0.2, 0.9), PART.gold),
    tag(box(0.62, 0.32, 0.4, 0.26), PART.wall),
    tag(gable(0.66, 0.15, 0.46, 0.26, 0.32), PART.roof),
  ]);

/** Rows of seats in a half circle, open to +Z. */
export const theatre = () => {
  const list: BufferGeometry[] = [];
  const N = 14;
  for (let i = 0; i < N; i++) {
    const a = Math.PI / 2 + ((i + 0.5) / N) * Math.PI;
    for (let r = 0; r < 4; r++) {
      list.push(tag(new BoxGeometry(0.115 - r * 0.02, 0.5 - r * 0.12, 0.08).translate(0, (0.5 - r * 0.12) / 2, 0.5 - r * 0.085).rotateY(a), PART.stone));
    }
  }
  list.push(tag(box(0.72, 0.32, 0.08, 0, 0, 0.12), PART.wall));
  return merge(list);
};

/** A keep with corner towers. */
export const citadel = () =>
  merge([
    tag(box(0.8, 0.5, 0.6, 0, -0.1), PART.stone),
    tag(box(0.34, 0.95, 0.34, -0.12, -0.1, -0.05), PART.stone),
    tag(hip(0.38, 0.14, 0.38, -0.12, 0.85, -0.05), PART.roof),
    ...[-0.4, 0.4].flatMap((x) => [-0.3, 0.3].map((z) => tag(cyl(0.1, 0.72, 8, x, -0.1, z), PART.stone))),
    ...[-0.3, -0.1, 0.1, 0.3].flatMap((x) => [-0.29, 0.29].map((z) => tag(box(0.08, 0.07, 0.03, x, 0.4, z), PART.stone))),
  ]);

/** A round-hulled trader under one lateen sail, bow at +X. */
export const ship = () => {
  const ring = [
    [-0.5, 0.2, 0.09], [-0.42, 0.12, 0.13], [-0.1, 0.09, 0.16], [0.2, 0.1, 0.13], [0.42, 0.16, 0.05], [0.5, 0.25, 0.0],
  ];
  const v: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[]) => v.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let i = 0; i + 1 < ring.length; i++) {
    const [x0, y0, w0] = ring[i];
    const [x1, y1, w1] = ring[i + 1];
    quad([x0, -0.05, w0 * 0.45], [x1, -0.05, w1 * 0.45], [x1, y1, w1], [x0, y0, w0]);
    quad([x1, -0.05, -w1 * 0.45], [x0, -0.05, -w0 * 0.45], [x0, y0, -w0], [x1, y1, -w1]);
    quad([x0, y0 - 0.03, w0], [x1, y1 - 0.03, w1], [x1, y1 - 0.03, -w1], [x0, y0 - 0.03, -w0]);
  }
  const hull = new BufferGeometry();
  hull.setAttribute('position', new BufferAttribute(new Float32Array(v), 3));
  hull.setAttribute('normal', new BufferAttribute(new Float32Array(v.length), 3));
  // The sail: a curved triangle hung from a long slanting yard.
  const s: number[] = [];
  const N = 5;
  const at = (i: number, j: number): number[] => {
    const u = i / N;
    const t = j / N;
    const x = -0.34 + 0.72 * u * (1 - t * 0.55) + t * 0.16;
    const y = 0.2 + t * 0.78 + u * (1 - t) * 0.04;
    return [x, y, Math.sin(Math.PI * u) * (1 - t * 0.7) * 0.15];
  };
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) s.push(...at(i, j), ...at(i + 1, j), ...at(i + 1, j + 1), ...at(i, j), ...at(i + 1, j + 1), ...at(i, j + 1));
  const sail = new BufferGeometry();
  sail.setAttribute('position', new BufferAttribute(new Float32Array(s), 3));
  sail.setAttribute('normal', new BufferAttribute(new Float32Array(s.length), 3));
  return merge([tag(hull, PART.wood), tag(sail, PART.cloth), tag(cyl(0.013, 0.86, 5, 0.02, 0.08), PART.wood)]);
};
