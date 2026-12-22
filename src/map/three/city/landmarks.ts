/**
 * The monuments of the city, modelled in metres and set down a little larger
 * than life so they can be known from the air. Each builder draws one dated
 * variant of a structure (`stages` in the city's data).
 */
import { BoxGeometry, CylinderGeometry, type BufferGeometry } from 'three';
import type { CityStructure } from '../../../data/schema';
import { box, cyl, dome, gable, hip } from '../life/parts';
import { M, Mason, type Material } from './mason';

type Put = (g: BufferGeometry, material: Material, tint?: number) => void;
export interface Pt {
  x: number;
  z: number;
}
export interface Site {
  unit: number;
  /** Ground height at a point (city units). */
  y(x: number, z: number): number;
  toPage(lon: number, lat: number): Pt;
}

const TAU = Math.PI * 2;

/** Half dome opening toward −X, its round side to +X. */
const semidome = (r: number, x: number, y: number, z: number, turn = 0) =>
  dome(r, 18, 0, 0, 0).scale(1, 1, 1).rotateY(turn).translate(x, y, z);

const cross = (put: Put, x: number, y: number, z: number, k = 1) => {
  put(box(0.5 * k, 5 * k, 0.5 * k, x, y, z), M.gold);
  put(box(0.5 * k, 0.5 * k, 3 * k, x, y + 3.2 * k, z), M.gold);
};

/** Row of columns under a beam from (x0,z0) to (x1,z1). */
function colonnade(put: Put, x0: number, z0: number, x1: number, z1: number, h: number, step = 5, depth = 6, roof = true): void {
  const len = Math.hypot(x1 - x0, z1 - z0);
  const n = Math.max(1, Math.round(len / step));
  const ux = (x1 - x0) / len;
  const uz = (z1 - z0) / len;
  for (let i = 0; i <= n; i++) put(cyl(0.55, h, 6, x0 + ux * len * (i / n), 0, z0 + uz * len * (i / n)), M.marble);
  const turn = -Math.atan2(uz, ux);
  const mx = (x0 + x1) / 2;
  const mz = (z0 + z1) / 2;
  put(new BoxGeometry(len + 2, 1.2, 1.6).rotateY(turn).translate(mx, h + 0.6, mz), M.marble);
  if (!roof) return;
  // Wall and lean-to roof behind the columns, on their left.
  const bx = mx + uz * depth;
  const bz = mz - ux * depth;
  put(new BoxGeometry(len + 2, h + 2.4, 0.9).rotateY(turn).translate(bx, (h + 2.4) / 2, bz), M.plaster);
  const g = gable(len + 2, 1.9, depth * 1.35).rotateY(turn).translate(mx + (uz * depth) / 2, h + 1.2, mz - (ux * depth) / 2);
  put(g, M.tile);
}

function pillar(put: Put, r: number, h: number, material: Material): void {
  put(box(r * 5, 3, r * 5), M.marble);
  put(box(r * 3.6, 5, r * 3.6, 0, 3), M.marble);
  put(cyl(r * 1.02, h, 14, 0, 8, 0, r * 0.88), material);
  put(new CylinderGeometry(r * 1.75, r * 0.95, r * 1.5, 14).translate(0, 8 + h + r * 0.75, 0), M.marble);
  put(box(r * 3.4, 1, r * 3.4, 0, 8 + h + r * 1.5), M.marble);
}

/** A standing figure with a lifted arm. */
function figure(put: Put, y: number, k: number, material: Material): void {
  put(cyl(0.9 * k, 4.6 * k, 8, 0, y, 0, 0.55 * k), material);
  put(dome(0.6 * k, 9, 0, y + 4.8 * k, 0, 1.5), material);
  put(box(0.35 * k, 2.6 * k, 0.35 * k, 0.9 * k, y + 3.4 * k, 0), material);
}

function rider(put: Put, y: number, k: number): void {
  put(box(4.6 * k, 1.8 * k, 1.4 * k, 0, y + 2.4 * k), M.bronze);
  for (const x of [-1.9, 1.9]) for (const z of [-0.45, 0.45]) put(box(0.4 * k, 2.6 * k, 0.4 * k, x * k, y, z * k), M.bronze);
  put(new BoxGeometry(1.1 * k, 2.8 * k, 0.8 * k).rotateZ(-0.6).translate(2.8 * k, y + 4.4 * k, 0), M.bronze);
  put(new BoxGeometry(1.9 * k, 0.8 * k, 0.7 * k).rotateZ(-0.35).translate(3.9 * k, y + 5.3 * k, 0), M.bronze);
  put(cyl(0.75 * k, 2.8 * k, 8, -0.2 * k, y + 4 * k, 0, 0.5 * k), M.bronze);
  put(dome(0.6 * k, 8, -0.2 * k, y + 6.8 * k, 0, 1.6), M.bronze);
  put(box(2.2 * k, 0.4 * k, 0.4 * k, 1.1 * k, y + 6.2 * k, 0.6 * k), M.bronze);
  put(dome(0.6 * k, 8, 2.2 * k, y + 6.5 * k, 0.6 * k), M.gold);
}

/* ---------------------------------------------------------------- churches */

/** Timber-roofed hall with lower aisles; its apse to the east (+X). */
function basilica(put: Put, L: number, W: number, H: number, atrium = true): void {
  const nave = W * 0.42;
  put(box(L, H * 0.56, W), M.church);
  for (const s of [-1, 1]) {
    const z = s * (nave / 2 + (W - nave) / 4);
    // Lean-to roof over each aisle.
    const g = gable(L + 1, H * 0.16, (W - nave) / 2 + 1.4).translate(0, H * 0.56, z);
    put(g, M.tile);
  }
  put(box(L, H * 0.44, nave, 0, H * 0.56), M.church);
  put(gable(L + 1.6, H * 0.24, nave + 2), M.tile);
  put(gable(L + 1.6, H * 0.24, nave + 2, 0, H), M.tile);
  put(cyl(nave * 0.42, H * 0.76, 16, L / 2), M.church);
  put(dome(nave * 0.42, 16, L / 2, H * 0.76, 0, 0.8), M.lead);
  put(box(L * 0.1, H * 0.46, W * 1.02, -L * 0.55), M.church);
  put(gable(W * 1.04, H * 0.1, L * 0.12).rotateY(Math.PI / 2).translate(-L * 0.55, H * 0.46, 0), M.tile);
  cross(put, L / 2 - 1, H * 1.22, 0, H / 26);
  if (!atrium) return;
  const a = L * 0.62;
  const x0 = -L * 0.6;
  colonnade(put, x0 - a, -W / 2 + 4, x0, -W / 2 + 4, H * 0.26, 4.5, 4);
  colonnade(put, x0, W / 2 - 4, x0 - a, W / 2 - 4, H * 0.26, 4.5, 4);
  colonnade(put, x0 - a, W / 2 - 4, x0 - a, -W / 2 + 4, H * 0.26, 4.5, 4);
  put(cyl(2.4, 1.6, 12, x0 - a / 2), M.marble);
}

function drumDome(put: Put, r: number, x: number, y: number, z: number, drum: number, squash = 1, cross_ = true): void {
  put(cyl(r * 1.02, drum, 20, x, y, z), M.church);
  put(cyl(r * 1.1, 0.7, 20, x, y + drum, z), M.marble);
  put(dome(r * 1.02, 20, x, y + drum + 0.5, z, squash), M.lead);
  if (cross_) cross(put, x, y + drum + r * squash, z, Math.max(0.5, r / 12));
}

/** Centralised church under one dome. */
function domed(put: Put, S: number): void {
  put(box(S, S * 0.4, S * 0.9), M.church);
  put(hip(S * 1.03, S * 0.08, S * 0.93, 0, S * 0.4), M.tile);
  put(box(S * 0.62, S * 0.62, S * 0.62), M.church);
  put(hip(S * 0.66, S * 0.06, S * 0.66, 0, S * 0.62), M.lead);
  drumDome(put, S * 0.27, 0, S * 0.62, 0, S * 0.13, 0.85);
  put(cyl(S * 0.17, S * 0.46, 14, S * 0.5), M.church);
  put(dome(S * 0.17, 14, S * 0.5, S * 0.46, 0), M.lead);
  put(box(S * 0.16, S * 0.3, S * 0.96, -S * 0.57), M.church);
  put(gable(S, S * 0.06, S * 0.2).rotateY(Math.PI / 2).translate(-S * 0.57, S * 0.3, 0), M.tile);
}

/** A cross of barrel vaults with a dome over the middle and each arm. */
function crossDomed(put: Put, S: number): void {
  const a = S * 0.34;
  put(box(S, S * 0.36, a * 1.25), M.church);
  put(box(a * 1.25, S * 0.36, S * 0.92), M.church);
  put(box(S * 0.78, S * 0.24, S * 0.74), M.church);
  put(hip(S * 0.81, S * 0.05, S * 0.77, 0, S * 0.24), M.tile);
  put(gable(S * 1.02, S * 0.07, a * 1.32, 0, S * 0.36), M.lead);
  put(gable(S * 0.95, S * 0.07, a * 1.32).rotateY(Math.PI / 2).translate(0, S * 0.36, 0), M.lead);
  drumDome(put, a * 0.58, 0, S * 0.4, 0, S * 0.14, 0.95);
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) drumDome(put, a * 0.44, x * S * 0.34, S * 0.37, z * S * 0.31, S * 0.08, 0.9, false);
  put(cyl(a * 0.42, S * 0.33, 14, S * 0.5), M.church);
  put(dome(a * 0.42, 14, S * 0.5, S * 0.33, 0), M.lead);
  put(box(S * 0.1, S * 0.26, S * 0.8, -S * 0.54), M.church);
}

function ruin(put: Put, L: number, W: number, H: number, seed: number): void {
  let k = seed;
  const r = () => ((k = (k * 16807) % 2147483647) / 2147483647);
  for (const s of [-1, 1]) {
    for (let i = 0; i < 9; i++) {
      const w = L / 9;
      put(box(w, H * (0.12 + r() * 0.5), 2.4, -L / 2 + (i + 0.5) * w, 0, (s * W) / 2), M.rubble);
    }
  }
  for (let i = 0; i < 6; i++) put(box(2.4, H * (0.1 + r() * 0.42), W / 6, i % 2 ? L / 2 : -L / 2, 0, -W / 2 + (i + 0.5) * (W / 6)), M.rubble);
  for (let i = 0; i < 26; i++) {
    const s = 1.5 + r() * 4;
    put(new BoxGeometry(s * 1.6, s * 0.6, s).rotateY(r() * 3).rotateX(r() * 0.4).translate((r() - 0.5) * L, s * 0.2, (r() - 0.5) * W), r() < 0.3 ? M.marble : M.rubble);
  }
  for (let i = 0; i < 7; i++) put(cyl(0.9, H * (0.1 + r() * 0.35), 7, (r() - 0.5) * L * 0.8, 0, (i % 2 ? 1 : -1) * W * 0.2), M.marble);
}

/**
 * Justinian's Great Church. The dome rides on four arches; half domes carry
 * its thrust east and west, great buttress towers north and south.
 */
function hagiaSophia(put: Put, variant: string): void {
  const fallen = variant === 'dome-fallen';
  const high = variant !== 'domed' && !fallen;
  // Ground storey: aisles and galleries.
  put(box(76, 23, 70), M.church);
  put(box(78, 1.4, 72, 0, 23), M.lead);
  // Vestibules and forecourt to the west.
  put(box(9, 17, 62, -43), M.church);
  put(gable(63, 3, 10).rotateY(Math.PI / 2).translate(-43, 17, 0), M.lead);
  put(box(7, 11, 62, -51), M.church);
  put(gable(63, 2.4, 8).rotateY(Math.PI / 2).translate(-51, 11, 0), M.lead);
  colonnade(put, -98, -25, -55, -25, 7.5, 4.4, 5);
  colonnade(put, -55, 25, -98, 25, 7.5, 4.4, 5);
  colonnade(put, -98, 25, -98, -25, 7.5, 4.4, 5);
  put(cyl(3.4, 1.8, 14, -76), M.marble);
  put(cyl(1.1, 4, 10, -76), M.marble);
  // The square under the dome, its north and south walls pierced by windows.
  put(box(35, 41, 38), M.church);
  put(box(38, 1.2, 40, 0, 41), M.lead);
  for (const s of [-1, 1]) {
    // Great arch over each window wall.
    for (let i = 0; i <= 12; i++) {
      const a = (i / 12) * Math.PI;
      put(new BoxGeometry(5, 2.2, 3).rotateZ(a - Math.PI / 2).translate(Math.cos(a) * 16.5, 23 + Math.sin(a) * 16.5, s * 20), M.church);
    }
    // Buttress towers.
    for (const x of [-20.5, 20.5]) {
      put(box(8, 35, 19, x, 0, s * 26), M.church);
      put(gable(20, 3.4, 9).rotateY(Math.PI / 2).translate(x, 35, s * 26), M.lead);
    }
    // Stair towers at the corners.
    for (const x of [-34, 34]) {
      put(box(9, 27, 9, x, 0, s * 33), M.church);
      put(dome(4.6, 12, x, 27, s * 33, 0.6), M.lead);
    }
  }
  // Half domes, and the smaller niches opening out of them.
  for (const s of [-1, 1]) {
    if (fallen && s === 1) {
      ruinHeap(put, 24, 23, 0);
      continue;
    }
    put(cyl(17, 24, 24, s * 17), M.church);
    put(cyl(17.6, 1, 24, s * 17, 24), M.marble);
    put(semidome(17, s * 17, 25, 0), M.lead);
    for (const z of [-1, 1]) {
      put(cyl(8, 22, 16, s * 27, 0, z * 13), M.church);
      put(dome(8, 16, s * 27, 22, z * 13), M.lead);
    }
  }
  put(cyl(7.4, 24, 16, 38), M.church);
  put(dome(7.4, 16, 38, 24, 0), M.lead);
  // The dome on its ring of forty windows.
  if (!fallen) {
    const base = 42;
    const r = 16.6;
    put(cyl(r + 0.9, 5.4, 40, 0, base), M.church);
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * TAU;
      put(new BoxGeometry(2.6, 5.8, 1.1).translate(r + 1.4, base + 2.9, 0).rotateY(a), M.church);
    }
    put(cyl(r + 1.2, 0.8, 40, 0, base + 5.4), M.marble);
    put(dome(r, 40, 0, base + 5.8, 0, high ? 0.92 : 0.62), M.lead);
    for (let i = 0; i < 20; i++) {
      // Raised ribs of the lead covering.
      const a = (i / 20) * TAU;
      for (let j = 0; j < 6; j++) {
        const t = ((j + 0.5) / 6) * (Math.PI / 2);
        put(new BoxGeometry(0.35, 4.6, 0.5).rotateZ(t * (high ? 0.95 : 0.8)).translate(Math.cos(t) * r, base + 5.8 + Math.sin(t) * r * (high ? 0.92 : 0.62), 0).rotateY(a), M.lead);
      }
    }
    cross(put, 0, base + 5.8 + r * (high ? 0.92 : 0.62), 0, 1.5);
  } else {
    ruinHeap(put, 0, 41, 0);
  }
  // Baptistery and treasury.
  put(cyl(9, 15, 8, -28, 0, 47), M.church);
  put(dome(8.6, 14, -28, 15, 47, 0.8), M.lead);
  put(cyl(6.5, 14, 14, 33, 0, -45), M.church);
  put(dome(6.6, 14, 33, 14, -45, 0.8), M.lead);
  if (variant === 'buttressed') {
    // Andronicus II's sloping piers of 1317.
    for (const s of [-1, 1]) for (const x of [-6, 34]) put(slope(9, 26, 20, s).translate(x, 0, s * 45), M.rampart);
    for (const z of [-22, -4, 14]) put(slope(9, 22, 16, 1).rotateY(Math.PI / 2).translate(48, 0, z), M.rampart);
  }
}

/** A wedge leaning on a wall: high at −z·s, falling to the ground away from it. */
function slope(w: number, h: number, d: number, s: number): BufferGeometry {
  const g = new BoxGeometry(w, h, d).translate(0, h / 2, 0);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) if (p.getZ(i) * s > 0 && p.getY(i) > 1) p.setY(i, h * 0.12);
  return g;
}

function ruinHeap(put: Put, x: number, y: number, z: number): void {
  let k = 77;
  const r = () => ((k = (k * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 40; i++) {
    const s = 1.5 + r() * 3.5;
    put(new BoxGeometry(s * 1.5, s, s).rotateY(r() * 3).rotateZ(r()).translate(x + (r() - 0.5) * 26, y + r() * 2.5, z + (r() - 0.5) * 26), M.rubble);
  }
}

/* ------------------------------------------------------------ public works */

function hippodrome(put: Put, broken: boolean): void {
  const L = 390;
  const half = 61;
  const rows = 6;
  let k = 5;
  const r = () => ((k = (k * 16807) % 2147483647) / 2147483647);
  put(box(L + 30, 0.6, half * 2 - 30, -6), M.sand);
  const step = 15;
  const tier = (x: number, z: number, turn: number, w: number) => {
    if (broken && r() < 0.34) return;
    const cut = broken ? Math.ceil(r() * rows) : rows;
    for (let i = 0; i < cut; i++) {
      const h = 2.4 + i * 2.5;
      put(new BoxGeometry(w, h, 3.6).translate(0, h / 2, i * 3.4).rotateY(turn).translate(x, 0, z), broken ? M.rubble : M.marble);
    }
    if (cut < rows) return;
    // Arcaded outer wall with a covered walk along the top.
    put(new BoxGeometry(w, 19, 3).translate(0, 9.5, rows * 3.4 + 1).rotateY(turn).translate(x, 0, z), M.church);
    if (!broken) put(new BoxGeometry(w, 0.9, 5.4).translate(0, 23, rows * 3.4 - 0.4).rotateY(turn).translate(x, 0, z), M.tile);
    if (!broken) put(new BoxGeometry(0.9, 4, 0.9).translate(0, 21, rows * 3.4 - 2.4).rotateY(turn).translate(x, 0, z), M.marble);
  };
  for (let x = -L / 2 + 8; x < L / 2 - 6; x += step) {
    tier(x, half - 20, 0, step + 0.2);
    tier(x, -half + 20, Math.PI, step + 0.2);
  }
  // The curved end (sphendone) to the south-west.
  const n = 13;
  for (let i = 0; i < n; i++) {
    const a = Math.PI * ((i + 0.5) / n);
    const R = half - 20;
    const cx = -L / 2;
    tier(cx - Math.sin(a) * R, Math.cos(a) * R, -a, ((R + 20) * Math.PI) / n);
  }
  // The starting gates, with the bronze horses over them.
  put(box(12, 15, half * 1.7, L / 2 + 2), M.church);
  for (let i = -5; i <= 5; i++) put(box(13, 7, 4.6, L / 2 + 2, 0, i * 8.4), M.dark);
  put(box(14, 11, 20, L / 2 + 2, 15), M.church);
  put(gable(22, 4, 15).rotateY(Math.PI / 2).translate(L / 2 + 2, 26, 0), M.tile);
  if (!broken) {
    for (const z of [-6, -2, 2, 6]) {
      put(box(4.4, 1.8, 1.3, L / 2 - 6, 17.5, z), M.gold);
      put(new BoxGeometry(1.2, 2.8, 0.9).rotateZ(0.5).translate(L / 2 - 8.4, 19.8, z), M.gold);
      for (const x of [-1.6, 1.6]) put(box(0.5, 2.5, 1, L / 2 - 6 + x, 15, z), M.gold);
    }
  }
  // The spine: obelisks and the serpent column.
  put(box(230, 1.6, 7, -20), M.marble);
  put(box(6, 5, 6, 20, 1.6), M.marble);
  put(new CylinderGeometry(1.1, 2.3, 24, 4).rotateY(Math.PI / 4).translate(20, 18.6, 0), M.porphyry);
  put(new CylinderGeometry(0.1, 1.5, 2.6, 4).rotateY(Math.PI / 4).translate(20, 31.6, 0), M.gold);
  put(new CylinderGeometry(1.3, 2.7, 30, 4).rotateY(Math.PI / 4).translate(-58, 16.5, 0), broken ? M.rubble : M.bronze);
  for (let i = 0; i < 12; i++) put(new CylinderGeometry(0.8, 0.8, 0.9, 8).translate(-18 + Math.cos(i) * 0.35, 2 + i * 0.75, Math.sin(i) * 0.35), M.bronze);
  // The emperor's box, joined to the palace side.
  put(box(26, 26, 18, 40, 0, half + 8), M.church);
  put(hip(28, 6, 20, 40, 26, half + 8), M.tile);
  colonnade(put, 29, half - 2, 51, half - 2, 24, 4, 3, false);
}

/** Halls, courts and gardens stepping down to the sea. */
function palace(put: Put, broken: boolean, scale: number): void {
  if (broken) {
    ruin((g, m, t) => put(g.translate(-60, 0, 20), m, t), 90, 60, 24, 31);
    ruin((g, m, t) => put(g.translate(60, 0, 40), m, t), 70, 60, 20, 57);
    ruin((g, m, t) => put(g.translate(0, 0, -40), m, t), 110, 40, 20, 91);
    return;
  }
  const hall = (x: number, z: number, w: number, d: number, h: number, turn = 0) => {
    put(new BoxGeometry(w, h, d).translate(0, h / 2, 0).rotateY(turn).translate(x, 0, z), M.church);
    put(gable(w + 2, h * 0.28, d + 2.4).rotateY(turn).translate(x, h, z), M.tile);
  };
  const s = scale;
  put(box(250 * s, 1.2, 190 * s), M.marble);
  hall(-86 * s, -60 * s, 62, 24, 20);
  hall(-86 * s, 0, 26, 62, 17);
  hall(12 * s, -70 * s, 90, 22, 18);
  hall(94 * s, -44 * s, 24, 70, 16);
  hall(86 * s, 42 * s, 58, 24, 18);
  hall(-30 * s, 66 * s, 84, 20, 15);
  // The octagonal throne hall.
  put(cyl(19, 22, 8, 26 * s, 0, 4), M.church);
  for (let i = 0; i < 8; i++) {
    const a = ((i + 0.5) / 8) * TAU;
    put(cyl(5.6, 14, 12, 26 * s + Math.cos(a) * 19, 0, 4 + Math.sin(a) * 19), M.church);
    put(dome(5.7, 12, 26 * s + Math.cos(a) * 19, 14, 4 + Math.sin(a) * 19, 0.8), M.lead);
  }
  put(cyl(14.5, 7, 16, 26 * s, 22, 4), M.church);
  put(dome(15, 24, 26 * s, 29, 4, 0.8), M.gold);
  cross(put, 26 * s, 41, 4, 1.2);
  // The new church with its five gilded domes.
  put(box(34, 15, 30, -44 * s, 0, 24 * s), M.church);
  drumDome(put, 6.6, -44 * s, 15, 24 * s, 5, 0.95);
  for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    put(cyl(3.6, 3.4, 12, -44 * s + x * 11.5, 15, 24 * s + z * 10), M.church);
    put(dome(3.7, 12, -44 * s + x * 11.5, 18.4, 24 * s + z * 10, 1), M.gold);
  }
  // Courts and gardens.
  colonnade(put, -66 * s, -36 * s, -8 * s, -36 * s, 7, 5, 4);
  colonnade(put, -8 * s, 46 * s, -66 * s, 46 * s, 7, 5, 4);
  put(box(50 * s, 0.6, 60 * s, 62 * s, 1.2, 0), M.lawn);
  put(box(44 * s, 0.6, 26 * s, 40 * s, 1.2, 66 * s), M.lawn);
  let k = 13;
  const r = () => ((k = (k * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 46; i++) {
    const x = (r() < 0.6 ? 62 + (r() - 0.5) * 44 : 40 + (r() - 0.5) * 40) * s;
    const z = (r() < 0.6 ? (r() - 0.5) * 54 : 66 + (r() - 0.5) * 22) * s;
    if (Math.hypot(x - 26 * s, z - 4) < 26) continue;
    if (r() < 0.5) put(new CylinderGeometry(0.2, 1.5, 12, 6).translate(x, 7, z), M.leaf, i);
    else put(dome(3.2, 8, x, 2.6, z, 1.3), M.leaf, i);
  }
}

function forum(put: Put, variant: string, a: number, b: number): void {
  if (variant === 'oval') {
    const n = 40;
    for (const level of [0, 9]) {
      for (let i = 0; i < n; i++) {
        const t = (i / n) * TAU;
        if (Math.abs(Math.sin(t)) < 0.14) continue; // the Mese passes through
        const x = (Math.cos(t) * a) / 2;
        const z = (Math.sin(t) * b) / 2;
        put(cyl(0.75, 8, 7, x, level, z), M.marble);
        const turn = -Math.atan2(Math.cos(t) * b, -Math.sin(t) * a);
        const w = (Math.PI * (a + b)) / 2 / n + 0.8;
        put(new BoxGeometry(w, 1, 5.5).rotateY(turn).translate(x * 1.03, level + 8.5, z * 1.03), M.marble);
        if (level === 0) put(new BoxGeometry(w, 17.5, 1).rotateY(turn).translate(x * 1.09, 8.75, z * 1.09), M.plaster);
      }
    }
    for (const s of [-1, 1]) arch(put, (s * a) / 2, 0, Math.PI / 2);
    return;
  }
  const g: Put = put;
  colonnade(g, -a / 2, -b / 2, a / 2, -b / 2, 9.5, 5.5, 7);
  colonnade(g, a / 2, b / 2, -a / 2, b / 2, 9.5, 5.5, 7);
  for (const s of [-1, 1]) arch(put, (s * a) / 2, 0, Math.PI / 2);
}

/** A triumphal arch of three openings, facing ±Z before turning. */
function arch(put: Put, x: number, z: number, turn: number): void {
  const at = (g: BufferGeometry, m: Material) => put(g.rotateY(turn).translate(x, 0, z), m);
  for (const p of [-13.5, -5.6, 5.6, 13.5]) at(box(p === -5.6 || p === 5.6 ? 4 : 3.4, 15, 6.5, p), M.marble);
  at(box(31, 7, 7, 0, 15), M.marble);
  at(box(8, 1.4, 7, 0, 13.8), M.marble);
  at(box(32.5, 1.2, 8.4, 0, 22), M.marble);
  at(box(5, 1.6, 2, 0, 23.2), M.gold);
}

function gateHouse(put: Put, variant: string): void {
  if (variant === 'arch') {
    arch(put, 0, 0, Math.PI / 2);
    return;
  }
  const golden = variant === 'golden';
  const stone = golden ? M.marble : M.rampart;
  for (const s of [-1, 1]) {
    if (variant === 'breached' && s === 1) {
      ruin((g, m, t) => put(g.translate(0, 0, 14), m, t), 14, 14, 18, 9);
      continue;
    }
    put(box(17, 27, 17, 0, 0, s * 17), stone);
    put(box(18.4, 1.2, 18.4, 0, 27, s * 17), stone);
    for (const a of [-7, 0, 7]) for (const b of [-7, 0, 7]) if (a || b) put(box(3, 2.8, 3, a, 28.2, s * 17 + b), stone);
  }
  put(box(9, 19, 18), stone);
  put(box(9.6, 10, 6.4, 0, 0), M.dark);
  if (golden) {
    for (const z of [-7, 7]) put(box(9.6, 7, 4, 0, 0, z), M.dark);
    put(box(5, 2, 3, 0, 19), M.gold);
    for (const z of [-17, 17]) figure((g, m, t) => put(g.translate(0, 0, z), m, t), 28.5, 1.5, M.gold);
  }
}

/** Two tiers of arches carrying water over the valley; the top stays level. */
export function aqueduct(mason: Mason, site: Site, path: Pt[], scale: number): void {
  const k = site.unit * scale;
  const top = Math.max(...path.map((p) => site.y(p.x, p.z))) + 16 * k;
  const bay = 15 * site.unit;
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i];
    const b = path[i + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.round(len / bay));
    const turn = Math.atan2(b.z - a.z, b.x - a.x);
    const w = len / n / k;
    for (let j = 0; j < n; j++) {
      const x = a.x + ((b.x - a.x) * (j + 0.5)) / n;
      const z = a.z + ((b.z - a.z) * (j + 0.5)) / n;
      const y = site.y(x, z);
      const H = (top - y) / k;
      const put = mason.site(x, y, z, turn, scale, 3);
      put(box(w * 0.34, H, 5.6, -w / 2), M.rampart);
      put(box(w * 1.02, 2.4, 5.8, 0, H - 2.4), M.rampart);
      const ring = (base: number) => {
        // An arch between two piers: its crown at `base`.
        const r = w * 0.33;
        for (let q = 0; q <= 6; q++) {
          const t = (q / 6) * Math.PI;
          put(new BoxGeometry(1.9, 2.2, 5.4).rotateZ(t - Math.PI / 2).translate(Math.cos(t) * r * 1.06, base - r + Math.sin(t) * r * 1.06, 0), M.rampart);
        }
      };
      ring(H - 2);
      if (H > 17) {
        put(box(w * 1.02, 1.8, 5.8, 0, H * 0.52), M.rampart);
        ring(H * 0.52 + 0.4);
      }
    }
  }
}

/** The great chain: iron links over floats of timber. */
export function boom(mason: Mason, site: Site, a: Pt, b: Pt): void {
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const n = Math.round(len / (13 * site.unit));
  const turn = Math.atan2(b.z - a.z, b.x - a.x);
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const sag = Math.sin(t * Math.PI) * 26 * site.unit;
    const x = a.x + (b.x - a.x) * t + Math.sin(turn) * -sag * -1;
    const z = a.z + (b.z - a.z) * t - Math.cos(turn) * sag * -1;
    const put = mason.site(x, 0, z, turn, 1.5, 2);
    if (i % 2) put(cyl(1.5, 9, 8).rotateX(Math.PI / 2).translate(0, 0.7, -4.5), M.wood);
    put(box(11, 0.9, 0.9, 0, 1.6), M.dark);
  }
}

/** Enlargement and bearing of a structure when it stands on the map. */
const SCALE: Record<string, number> = { 'great-church': 1.5, church: 1.5, column: 1.75, hippodrome: 1.08, palace: 1.0, forum: 1.1, gate: 1.5, tower: 1.5 };

/** Build one dated variant of a point structure; null for walls and lines (walls.ts). */
export function buildLandmark(mason: Mason, site: Site, s: CityStructure, variant: string): boolean {
  if (!s.position) return false;
  const p = site.toPage(s.position[0], s.position[1]);
  const scale = SCALE[s.kind] ?? 1;
  const at = (turn: number, sink = 0) => mason.site(p.x, site.y(p.x, p.z) - sink * site.unit, p.z, turn, scale, (s.id.length * 13) % 89);
  switch (s.kind) {
    case 'great-church': {
      const put = at(0.58, 2); // the building faces the winter sunrise
      if (variant === 'ruin') ruin(put, 96, 60, 30, 17);
      else if (variant === 'basilica') basilica(put, 98, 62, 32);
      else hagiaSophia(put, variant);
      return true;
    }
    case 'church': {
      const put = at(0.35, 1.5);
      const big = s.id === 'holy-apostles' ? 1.35 : s.id === 'st-polyeuctus' ? 1.2 : s.id === 'hagia-irene' ? 1.15 : 1;
      if (variant === 'ruin') ruin(put, 50 * big, 34 * big, 20, 23);
      else if (variant === 'domed') domed(put, 40 * big);
      else if (variant === 'cross-domed') crossDomed(put, (s.id === 'holy-apostles' ? 74 : s.id === 'pantokrator' ? 48 : 34) * 1);
      else basilica(put, 52 * big, 30 * big, 19 * big, s.id !== 'st-euphemia');
      return true;
    }
    case 'hippodrome':
      // Its long axis runs from the Augustaion toward the south-west.
      hippodrome(at(-0.86, 1), variant === 'ruin');
      return true;
    case 'palace':
      palace(at(s.id === 'great-palace' ? 0.55 : 0.9, 1), variant === 'ruin', s.id === 'great-palace' ? 1 : 0.62);
      return true;
    case 'column': {
      const put = at(0);
      const id = s.id;
      const h = id === 'column-of-constantine' ? 34 : id === 'column-of-justinian' ? 42 : 40;
      const r = 2.1;
      pillar(put, r, h, id === 'column-of-constantine' ? M.porphyry : M.marble);
      const top = 8 + h + r * 1.5 + 1;
      if (id === 'column-of-constantine') for (let i = 1; i < 8; i++) put(cyl(r * 1.12, 0.8, 14, 0, 8 + (h * i) / 8), M.gold);
      if (variant === 'horseman') rider(put, top, 1.6);
      else if (variant === 'cross') cross(put, 0, top, 0, 1.7);
      else figure(put, top, 1.5, id === 'column-of-constantine' ? M.gold : M.bronze);
      return true;
    }
    case 'forum': {
      const [a, b] = s.size ?? [110, 90];
      forum(at(s.id === 'forum-of-theodosius' ? 0.17 : -0.1), variant, a, b);
      return true;
    }
    case 'gate': {
      const golden = s.id === 'golden-gate';
      gateHouse(at(golden ? 0.62 : -0.3, 1), golden && variant === 'gate' ? 'golden' : variant);
      return true;
    }
    case 'tower': {
      const put = at(0, 2);
      put(cyl(8.6, 46, 24), M.church);
      put(cyl(9.4, 1.4, 24, 0, 34), M.rampart);
      put(cyl(9.8, 2, 24, 0, 46), M.rampart);
      for (let i = 0; i < 16; i++) put(new BoxGeometry(1.8, 2.4, 1.2).translate(9.2, 49, 0).rotateY((i / 16) * TAU), M.rampart);
      put(cyl(7.2, 5, 20, 0, 48), M.church);
      put(new CylinderGeometry(0.1, 8.4, 15, 24).translate(0, 60.5, 0), M.lead);
      cross(put, 0, 67.5, 0, 0.9);
      return true;
    }
    default:
      return false;
  }
}
