import type { EventCategory } from '../data/schema';

/** The empire in the legend. Purple-gold is reserved for the empire and the UI: docs/art-direction.md. */
export const TERRITORY_SWATCH = 0x6b2fa0;

/** Category badge colors — must hold up against the parchment panel and map. */
export const CATEGORY_COLORS: Record<EventCategory, string> = {
  politics: '#8e3ec9',
  military: '#c04545',
  economy: '#c9a227',
  culture: '#3f8fbf',
  art: '#3fada0',
  law: '#b0722f',
  religion: '#7d68c9',
  civilization: '#5f9e5f',
};
