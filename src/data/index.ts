import snapshotsJson from './snapshots.json';
import citiesJson from './cities.json';
import seaLanesJson from './sea-lanes.json';
import era1 from './events/era1.json';
import era2 from './events/era2.json';
import era3 from './events/era3.json';
import era4 from './events/era4.json';
import moodsJson from './moods.json';
import constantinopleJson from './cities/constantinople.json';
import {
  SnapshotsFileSchema,
  CitiesFileSchema,
  SeaLanesFileSchema,
  type SeaLane,
  EventsFileSchema,
  type HistoricalEvent,
  type Snapshot,
  type City,
  type Territory,
  TerritorySchema,
  MoodsFileSchema,
  type MoodKey,
  CityPlanSchema,
  type CityPlan,
} from './schema';

export const snapshots: Snapshot[] = SnapshotsFileSchema.parse(snapshotsJson).sort(
  (a, b) => a.year - b.year,
);

export const cities: City[] = CitiesFileSchema.parse(citiesJson);

/** Where ships sail on the map. */
export const seaLanes: SeaLane[] = SeaLanesFileSchema.parse(seaLanesJson);

export const events: HistoricalEvent[] = EventsFileSchema.parse([
  ...era1,
  ...era2,
  ...era3,
  ...era4,
]).sort((a, b) => a.year - b.year);

// Territory GeoJSON files, eagerly bundled and keyed by snapshot year.
const territoryModules = import.meta.glob('./territories/*.json', { eager: true, import: 'default' });

export const territories: Map<number, Territory> = new Map(
  Object.entries(territoryModules).map(([path, geometry]) => {
    const year = Number(path.match(/(\d+)\.json$/)![1]);
    return [year, TerritorySchema.parse(geometry)];
  }),
);

/** Era mood keyframes, sorted by year (see src/lib/mood.ts). */
export const moods: MoodKey[] = MoodsFileSchema.parse(moodsJson).sort((a, b) => a.year - b.year);

/** Plans of the cities that have a view of their own, keyed by city id. */
export const cityPlans: Map<string, CityPlan> = new Map(
  [CityPlanSchema.parse(constantinopleJson)].map((plan) => [plan.id, plan]),
);
