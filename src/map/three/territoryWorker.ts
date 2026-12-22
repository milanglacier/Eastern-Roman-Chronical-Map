/**
 * Territory rasterizer off the main thread (two distance transforms a
 * snapshot), so the timeline never waits on it. Protocol with territory.ts:
 *   in:  { year, geometry }   out: { year, data } (transferred)
 */
import type { Territory } from '../../data/schema';
import { rasterizeTerritoryData } from '../../lib/territoryRaster';

export interface TerritoryWorkerRequest {
  year: number;
  geometry: Territory;
}
export interface TerritoryWorkerResult {
  year: number;
  data: Uint8Array;
}

interface WorkerScope {
  onmessage: ((ev: MessageEvent<TerritoryWorkerRequest>) => void) | null;
  postMessage(message: TerritoryWorkerResult, transfer: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (ev) => {
  const data = rasterizeTerritoryData(ev.data.geometry);
  scope.postMessage({ year: ev.data.year, data }, [data.buffer]);
};
