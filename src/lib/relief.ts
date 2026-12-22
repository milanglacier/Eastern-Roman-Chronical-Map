/**
 * The shape of the land: metres above the sea → world units. True scale would
 * be flat as paper (a 4,000 m peak is 0.14 units on a 288-unit map), so
 * heights are exaggerated: a little on the plains, more on high ground, so
 * ranges stand up from a low camera without tilting every coastal plain.
 *
 * One function feeds the GPU relief, the markers and the drone's clearance.
 */
const METERS_PER_WORLD_UNIT = 111320 / 4;
const LOW = 5.2;
const HIGH = 6.6;
const RAMP_M = 1300;

/** World-unit height of a land elevation (≤ 0 m → 0, the sea plane). */
export function reliefY(meters: number): number {
  if (meters <= 0) return 0;
  const t = meters / (meters + RAMP_M);
  return (meters * (LOW + (HIGH - LOW) * t)) / METERS_PER_WORLD_UNIT;
}

/** Inverse of `reliefY` (metres of a world-unit height on land). */
export function reliefMeters(y: number): number {
  if (y <= 0) return 0;
  // m (L + (H − L) m / (m + R)) = y U  →  H m² + (L R − y U) m − y U R = 0
  const s = y * METERS_PER_WORLD_UNIT;
  const b = LOW * RAMP_M - s;
  return (-b + Math.sqrt(b * b + 4 * HIGH * s * RAMP_M)) / (2 * HIGH);
}
export const RELIEF_CONSTANTS = { LOW, HIGH, RAMP_M, METERS_PER_WORLD_UNIT };
