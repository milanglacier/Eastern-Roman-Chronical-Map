/**
 * The walls. The land walls of Theodosius stand in three lines behind a moat;
 * the sea walls follow the shore; lesser circuits are a single curtain with
 * towers. Everything follows the ground and keeps an even crown.
 */
import type { CityStructure } from '../../../data/schema';
import { box, cyl } from '../life/parts';
import { M, type Mason } from './mason';
import type { Pt, Site } from './landmarks';
import { offsetWest } from './terrain';

/** Walls stand taller than life so the circuit reads from the air. */
const TALL = 1.5;

/** Points every `step` along a line. */
export function resample(line: Pt[], step: number): Pt[] {
  const out: Pt[] = [];
  let carry = 0;
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i];
    const b = line[i + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    let t = carry;
    while (t < len) {
      out.push({ x: a.x + ((b.x - a.x) * t) / len, z: a.z + ((b.z - a.z) * t) / len });
      t += step;
    }
    carry = t - len;
  }
  out.push(line[line.length - 1]);
  return out;
}

/** The stretch of a coast line between the points nearest `start` and `end`, moved `inset` inland. */
export function coastPath(coast: Pt[][], start: Pt, end: Pt, inset: number, inland: (x: number, z: number) => boolean): Pt[] {
  const near = (line: Pt[], p: Pt) => line.reduce((best, q, i) => (Math.hypot(q.x - p.x, q.z - p.z) < Math.hypot(line[best].x - p.x, line[best].z - p.z) ? i : best), 0);
  let line = coast[0];
  let score = Infinity;
  for (const l of coast) {
    const a = l[near(l, start)];
    const b = l[near(l, end)];
    const s = Math.hypot(a.x - start.x, a.z - start.z) + Math.hypot(b.x - end.x, b.z - end.z);
    if (s < score) {
      score = s;
      line = l;
    }
  }
  const i = near(line, start);
  const j = near(line, end);
  const cut = i <= j ? line.slice(i, j + 1) : line.slice(j, i + 1).reverse();
  if (cut.length < 2) return [];
  return cut.map((p, k) => {
    const a = cut[Math.max(0, k - 1)];
    const b = cut[Math.min(cut.length - 1, k + 1)];
    const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const nx = -(b.z - a.z) / l;
    const nz = (b.x - a.x) / l;
    const s = inland(p.x + nx * inset, p.z + nz * inset) ? 1 : -1;
    return { x: p.x + nx * inset * s, z: p.z + nz * inset * s };
  });
}

interface Curtain {
  height: number;
  thick: number;
  tower: { every: number; size: number; height: number; round?: boolean } | null;
  /** Share of the wall fallen (0 = whole). */
  fallen?: number;
  skip?: (p: Pt) => boolean;
}

function curtain(mason: Mason, site: Site, line: Pt[], c: Curtain): void {
  const k = site.unit;
  const pts = resample(line, 22 * k).map((p) => ({ ...p, y: site.y(p.x, p.z) }));
  // The crown runs smoothly over dips in the ground.
  const y = pts.map((p) => p.y);
  for (let pass = 0; pass < 3; pass++) for (let i = 1; i + 1 < y.length; i++) y[i] = Math.max(pts[i].y, (y[i - 1] + 2 * y[i] + y[i + 1]) / 4);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let run: Array<{ x: number; y: number; z: number }> = [];
  const material = c.fallen ? M.rubble : M.rampart;
  const flush = () => {
    if (run.length > 1) mason.ribbon(run, c.fallen ? c.height * (0.35 + rnd() * 0.4) : c.height, c.thick, material, 1 + (seed % 5));
    run = [];
  };
  pts.forEach((p, i) => {
    const gone = (c.skip?.(p) ?? false) || (c.fallen !== undefined && rnd() < c.fallen * 0.4);
    if (gone) {
      flush();
      return;
    }
    run.push({ x: p.x, y: y[i], z: p.z });
    if (c.fallen && run.length > 3 && rnd() < 0.5) {
      const last = run[run.length - 1];
      flush();
      run.push(last);
    }
  });
  flush();
  if (!c.fallen) {
    const merlons = resample(line, 5.6 * k);
    merlons.forEach((p, i) => {
      if (c.skip?.(p) || i + 1 >= merlons.length) return;
      const q = merlons[i + 1];
      const turn = Math.atan2(q.z - p.z, q.x - p.x);
      const at = Math.min(pts.length - 1, Math.round((i * 5.6) / 22));
      const put = mason.blocks(p.x, y[at], p.z, turn);
      put([2.9, 2.5, 1.4], [0, c.height, c.thick * 0.34], M.rampart);
      if (i % 2) put([2.9, 1.6, 1.2], [0, c.height, -c.thick * 0.36], M.rampart);
    });
  }
  if (c.tower) {
    const T = c.tower;
    const spots = resample(line, T.every * k);
    spots.forEach((p, i) => {
      if (c.skip?.(p) || (c.fallen && rnd() < 0.55)) return;
      const q = spots[Math.min(spots.length - 1, i + 1)];
      const o = spots[Math.max(0, i - 1)];
      const turn = Math.atan2(q.z - o.z, q.x - o.x);
      const put = mason.site(p.x, site.y(p.x, p.z), p.z, turn, 1, 2 + (i % 7));
      const block = mason.blocks(p.x, site.y(p.x, p.z), p.z, turn, 2 + (i % 7));
      const h = c.fallen ? T.height * (0.3 + rnd() * 0.4) : T.height;
      const s = T.size;
      if (T.round || i % 4 === 3) {
        put(cyl(s * 0.56, h + 8, 8, 0, -8), material);
        if (!c.fallen) for (let a = 0; a < 8; a++) block([2.6, 2.6, 2.6], [Math.cos((a / 8) * Math.PI * 2) * s * 0.47, h, Math.sin((a / 8) * Math.PI * 2) * s * 0.47], material);
      } else {
        block([s, h + 8, s], [0, -8, 0], material);
        if (!c.fallen) {
          block([s * 1.06, 0.9, s * 1.06], [0, h - 3, 0], material);
          for (const a of [-1, 0, 1]) for (const b of [-1, 0, 1]) if (a || b) block([s * 0.2, 2.6, s * 0.2], [a * s * 0.4, h, b * s * 0.4], material);
        }
      }
    });
  }
}

export interface WallContext {
  coast: Pt[][];
  /** Harbour mouths and other gaps. */
  open: (p: Pt) => boolean;
  /** Where the walls were breached in 1453. */
  breach: Pt | null;
}

export function buildWall(mason: Mason, site: Site, s: CityStructure, variant: string, ctx: WallContext): boolean {
  const k = site.unit;
  if (s.kind === 'sea-wall' && s.coast) {
    const line = coastPath(ctx.coast, site.toPage(...s.coast.start), site.toPage(...s.coast.end), s.coast.inset * k, (x, z) => site.y(x, z) > 0);
    if (line.length < 2) return false;
    curtain(mason, site, line, { height: 11 * TALL, thick: 5, tower: { every: 92, size: 13, height: 15.5 * TALL }, skip: ctx.open });
    return true;
  }
  if (s.kind !== 'land-wall' || !s.path) return false;
  const line = s.path.map((p) => site.toPage(p[0], p[1]));
  if (variant === 'ruin') {
    curtain(mason, site, line, { height: 8 * TALL, thick: 5, tower: { every: 120, size: 12, height: 13 * TALL }, fallen: 0.7 });
    return true;
  }
  if (s.id !== 'theodosian-walls') {
    curtain(mason, site, line, { height: 9 * TALL, thick: 4.4, tower: { every: 95, size: 12, height: 14 * TALL } });
    return true;
  }
  const b = variant === 'breached' ? ctx.breach : null;
  const gap = (r: number) => (p: Pt) => b !== null && Math.hypot(p.x - b.x, p.z - b.z) < r * k;
  curtain(mason, site, line, { height: 12.5 * TALL, thick: 6.5, tower: { every: 74, size: 15, height: 20 * TALL }, skip: gap(70) });
  if (variant === 'single') return true;
  const west = (d: number) => offsetWest(line.map((p) => ({ x: p.x, y: p.z })), d * k).map((p) => ({ x: p.x, z: p.y }));
  curtain(mason, site, west(29), { height: 8.2 * TALL, thick: 3.6, tower: { every: 74, size: 10, height: 12 * TALL }, skip: gap(110) });
  curtain(mason, site, west(48), { height: 2.4 * TALL, thick: 2.4, tower: null, skip: gap(60) });
  if (b) {
    let seed = 3;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 90; i++) {
      const x = b.x + (rnd() - 0.6) * 120 * k;
      const z = b.z + (rnd() - 0.5) * 170 * k;
      const put = mason.site(x, site.y(x, z), z, rnd() * 3, 1 + rnd() * 1.6, i % 9);
      put(box(6, 3.4, 4.5, 0, -1), M.rubble);
    }
  }
  return true;
}
