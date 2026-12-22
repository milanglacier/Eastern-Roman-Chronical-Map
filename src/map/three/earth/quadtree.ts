/**
 * Continuous level of detail (CDLOD): the ground is a quadtree of square
 * patches that all draw the same small grid, so triangles go where they are
 * seen. Patches morph into the next coarser grid before they switch, so
 * nothing pops and no cracks open. Selection is pure and unit-tested.
 */
import type { Frustum } from 'three';
import { Box3 } from 'three';

/** A patch is drawn within RANGE × its size of the camera. */
export const LOD_RANGE = 2.9;
export const LOD_MIN_SIZE = 0.25;
const ROOT_SIZE = 256;

export interface PatchSink {
  (x: number, z: number, size: number): void;
}

/** Distance from the camera to a patch, measured to the sea plane (matches the shader's morph). */
function patchDistance(x: number, z: number, size: number, cx: number, cy: number, cz: number): number {
  const dx = Math.max(x - cx, 0, cx - (x + size));
  const dz = Math.max(z - cz, 0, cz - (z + size));
  return Math.sqrt(dx * dx + dz * dz + cy * cy);
}

/**
 * Visit the patches to draw for a camera. `visible` rejects whole subtrees;
 * `reach` is how far ground can be seen (past the horizon there is nothing).
 */
export function selectPatches(
  camera: { x: number; y: number; z: number },
  reach: number,
  visible: (x: number, z: number, size: number) => boolean,
  emit: PatchSink,
): void {
  const visit = (x: number, z: number, size: number): void => {
    const d = patchDistance(x, z, size, camera.x, camera.y, camera.z);
    if (d > Math.hypot(reach, camera.y)) return;
    if (!visible(x, z, size)) return;
    const child = size / 2;
    if (child < LOD_MIN_SIZE || d > child * LOD_RANGE) {
      emit(x, z, size);
      return;
    }
    visit(x, z, child);
    visit(x + child, z, child);
    visit(x, z + child, child);
    visit(x + child, z + child, child);
  };
  const x0 = Math.floor((camera.x - reach) / ROOT_SIZE);
  const x1 = Math.floor((camera.x + reach) / ROOT_SIZE);
  const z0 = Math.floor((camera.z - reach) / ROOT_SIZE);
  const z1 = Math.floor((camera.z + reach) / ROOT_SIZE);
  for (let j = z0; j <= z1; j++) for (let i = x0; i <= x1; i++) visit(i * ROOT_SIZE, j * ROOT_SIZE, ROOT_SIZE);
}

const box = new Box3();

/** Frustum test for a patch of the curved ground. */
export function patchInFrustum(
  frustum: Frustum,
  curve: { cx: number; cz: number; radius: number },
  maxY: number,
): (x: number, z: number, size: number) => boolean {
  return (x, z, size) => {
    const nx = Math.max(x - curve.cx, 0, curve.cx - (x + size));
    const nz = Math.max(z - curve.cz, 0, curve.cz - (z + size));
    const fx = Math.max(Math.abs(x - curve.cx), Math.abs(x + size - curve.cx));
    const fz = Math.max(Math.abs(z - curve.cz), Math.abs(z + size - curve.cz));
    const near = (nx * nx + nz * nz) / (2 * curve.radius);
    const far = (fx * fx + fz * fz) / (2 * curve.radius);
    box.min.set(x, -far - 0.02, z);
    box.max.set(x + size, maxY - near, z + size);
    return frustum.intersectsBox(box);
  };
}
