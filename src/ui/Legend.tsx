import { useState } from 'react';
import { useT, useLang, categoryNames } from '../i18n';
import { EVENT_CATEGORIES } from '../data/schema';
import { CategoryIcon } from './CategoryIcon';
import { CATEGORY_COLORS, TERRITORY_SWATCH } from '../map/colors';

const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;

/** As each terrain looks from above at noon in the rendered world. */
const TERRAIN_ITEMS = [
  { key: 'terrainSea', color: 0x14508a },
  { key: 'terrainGrass', color: 0x6f7f34 },
  { key: 'terrainDesert', color: 0xe9cf9f },
  { key: 'terrainMountain', color: 0xb08b68 },
  { key: 'terrainSnow', color: 0xf4efe4 },
] as const;

export function Legend() {
  const t = useT();
  const lang = useLang();
  const [open, setOpen] = useState(false);

  return (
    <div className={`legend${open ? ' open' : ''}`}>
      <button type="button" className="legend-toggle glass" onClick={() => setOpen(!open)}>
        {t('legend')}
      </button>
      {open && (
        <div className="legend-body">
          <div className="legend-section">
            <span className="legend-swatch territory" style={{ background: hex(TERRITORY_SWATCH) }} />
            <span>{t('territory')}</span>
          </div>
          <h3>{t('categories')}</h3>
          <ul className="legend-categories">
            {EVENT_CATEGORIES.map((cat) => (
              <li key={cat} style={{ ['--cat-color' as string]: CATEGORY_COLORS[cat] }}>
                <span className="legend-cat-icon">
                  <CategoryIcon category={cat} size={11} />
                </span>
                {categoryNames[cat][lang]}
              </li>
            ))}
          </ul>
          <h3>{t('terrainLegend')}</h3>
          <ul className="legend-terrain">
            {TERRAIN_ITEMS.map((item) => (
              <li key={item.key}>
                <span className="legend-swatch" style={{ background: hex(item.color) }} />
                {t(item.key)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
