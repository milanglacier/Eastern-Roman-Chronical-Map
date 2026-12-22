/**
 * Quality tiers for the renderer. Chosen once from the device (and
 * `?quality=ultra|high|medium|low` for testing), then adapted by a frame-time
 * probe: the render scale first, then the tier.
 */
export type QualityTier = 'ultra' | 'high' | 'medium' | 'low';

export interface QualitySettings {
  tier: QualityTier;
  maxPixelRatio: number;
  msaa: number;
  bloomLevels: number;
  dof: boolean;
  shadowMapSize: number;
  /** Macro map resolution relative to the baked fields (5760 px across). */
  macroScale: number;
  /** Detail tile size (four of them follow the camera). */
  tileSize: number;
  clouds: { scale: number; steps: number } | null;
  /** 0..1: how many trees, houses and ships. */
  life: number;
}

export const QUALITY_PRESETS: Record<QualityTier, QualitySettings> = {
  ultra: {
    tier: 'ultra',
    maxPixelRatio: 2,
    msaa: 4,
    bloomLevels: 6,
    dof: true,
    shadowMapSize: 4096,
    macroScale: 1.4,
    tileSize: 1536,
    clouds: { scale: 0.6, steps: 56 },
    life: 1,
  },
  high: {
    tier: 'high',
    maxPixelRatio: 1.5,
    msaa: 2,
    bloomLevels: 6,
    dof: true,
    shadowMapSize: 4096,
    macroScale: 1,
    tileSize: 1024,
    clouds: { scale: 0.4, steps: 34 },
    life: 0.75,
  },
  medium: {
    tier: 'medium',
    maxPixelRatio: 1.25,
    msaa: 2,
    bloomLevels: 5,
    dof: false,
    shadowMapSize: 2048,
    macroScale: 0.7,
    tileSize: 768,
    clouds: { scale: 0.3, steps: 24 },
    life: 0.45,
  },
  low: {
    tier: 'low',
    maxPixelRatio: 1,
    msaa: 0,
    bloomLevels: 4,
    dof: false,
    shadowMapSize: 1024,
    macroScale: 0.5,
    tileSize: 512,
    clouds: null,
    life: 0.2,
  },
};

export function nextLowerTier(tier: QualityTier): QualityTier | null {
  return tier === 'ultra' ? 'high' : tier === 'high' ? 'medium' : tier === 'medium' ? 'low' : null;
}

function forcedTier(): QualityTier | null {
  if (typeof location === 'undefined') return null;
  const q = new URLSearchParams(location.search).get('quality');
  return q === 'ultra' || q === 'high' || q === 'medium' || q === 'low' ? q : null;
}

/** Desktop graphics cards that carry the top tier. */
export function isStrongGpu(name: string): boolean {
  return /RTX\s?[2-9]0|RX\s?(6[7-9]|7[6-9]|9)\d\d|Apple M\d+ (Pro|Max|Ultra)|Arc.*[AB]7/i.test(name);
}

/** Initial tier from the URL, else a coarse device heuristic. */
export function initialTier(gpu = ''): { tier: QualityTier; forced: boolean } {
  const forced = forcedTier();
  if (forced) return { tier: forced, forced: true };
  if (typeof window === 'undefined') return { tier: 'medium', forced: false };
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const small = Math.min(window.innerWidth, window.innerHeight) < 600;
  if (coarse && small) return { tier: 'low', forced: false };
  if (coarse || (navigator.hardwareConcurrency ?? 8) <= 4) return { tier: 'medium', forced: false };
  return { tier: isStrongGpu(gpu) ? 'ultra' : 'high', forced: false };
}

/**
 * Frame-time probe: after a warm-up, if the median frame over a window is
 * slower than the budget, recommend a step down. Pure state machine.
 */
export function createFrameProbe(budgetMs = 26, warmup = 60, window = 75) {
  const samples: number[] = [];
  let seen = 0;
  return {
    /** Feed one frame time; returns true when quality should drop. */
    push(frameMs: number): boolean {
      seen++;
      if (seen <= warmup) return false;
      samples.push(frameMs);
      if (samples.length < window) return false;
      const sorted = [...samples].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      samples.length = 0;
      return median > budgetMs;
    },
    reset() {
      samples.length = 0;
      seen = 0;
    },
  };
}
