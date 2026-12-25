/**
 * Video post-processing filters.
 * Filters run in the video renderer, before the subtitle overlay is copied
 * on top, so subtitles are never filtered.
 */
export type VideoFilterId = 'none' | 'grayscale' | 'sepia' | 'invert' | 'blur';

/** All filters in shader mode order (index = uniform mode value). */
export const VIDEO_FILTERS: readonly VideoFilterId[] = [
  'none',
  'grayscale',
  'sepia',
  'invert',
  'blur',
];

export function isVideoFilterId(value: unknown): value is VideoFilterId {
  return typeof value === 'string' && (VIDEO_FILTERS as readonly string[]).includes(value);
}

/** Shader mode value of a filter (its index in VIDEO_FILTERS). */
export function filterMode(filter: VideoFilterId): number {
  return VIDEO_FILTERS.indexOf(filter);
}
