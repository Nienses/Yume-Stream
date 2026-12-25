/**
 * Video post-processing filters.
 * Filters run in the video renderer, before the subtitle overlay is copied
 * on top, so subtitles are never filtered. They are single-pass fragment
 * shaders and run on WebGPU and on the WebGL2 fallback.
 */
export type VideoFilterId = 'none' | 'grayscale' | 'sepia' | 'invert' | 'blur' | 'saturation';

/** All filters in shader mode order (index = uniform mode value). */
export const VIDEO_FILTERS: readonly VideoFilterId[] = [
  'none',
  'grayscale',
  'sepia',
  'invert',
  'blur',
  'saturation',
];

/** Options of a built-in video filter. */
export interface FilterOptions {
  /**
   * Filter strength. For 'saturation': 0 = grayscale, 1 = unchanged, above
   * 1 = stronger colors. For 'blur': radius multiplier. Other filters ignore
   * it. Default: 1.5 for 'saturation', 1 for the others.
   */
  strength?: number;
}

/** Default strength of each filter. */
export const DEFAULT_FILTER_STRENGTH: Readonly<Record<VideoFilterId, number>> = {
  none: 1,
  grayscale: 1,
  sepia: 1,
  invert: 1,
  blur: 1,
  saturation: 1.5,
};

export function isVideoFilterId(value: unknown): value is VideoFilterId {
  return typeof value === 'string' && (VIDEO_FILTERS as readonly string[]).includes(value);
}

/** Shader mode value of a filter (its index in VIDEO_FILTERS). */
export function filterMode(filter: VideoFilterId): number {
  return VIDEO_FILTERS.indexOf(filter);
}
