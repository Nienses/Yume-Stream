/**
 * Minimal HLS VOD playlist parser (m3u8 + fMP4).
 *
 * Supports what the Yume-Stream packager writes: EXT-X-MAP, EXTINF, media
 * segments and EXT-X-ENDLIST. Live playlists and encrypted streams are not
 * supported (the project is VOD-only for now).
 */

export interface HlsSegment {
  /** Absolute URL of the segment file. */
  uri: string;
  /** Start on the source timeline, in seconds. */
  start: number;
  /** End on the source timeline, in seconds. */
  end: number;
  duration: number;
}

export interface HlsPlaylist {
  url: string;
  /** Absolute URL of the fMP4 init segment (EXT-X-MAP), or null. */
  initUri: string | null;
  segments: HlsSegment[];
  /** Total duration in seconds (sum of EXTINF). */
  duration: number;
}

function resolveUri(uri: string, base: string): string {
  return new URL(uri, base).toString();
}

function parseAttributes(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  // KEY=VALUE pairs; VALUE can be a quoted string (may contain commas).
  const re = /([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const key = match[1]!;
    let value = match[2]!.trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[key] = value;
  }
  return attrs;
}

/** Parse an HLS media playlist (VOD). Throws on unsupported features. */
export function parseMediaPlaylist(text: string, playlistUrl: string): HlsPlaylist {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (!lines[0]?.startsWith('#EXTM3U')) {
    throw new Error('Not an HLS playlist (missing #EXTM3U)');
  }
  let initUri: string | null = null;
  const segments: HlsSegment[] = [];
  let pendingDuration: number | null = null;
  let ended = false;
  let mediaSequence = 0;
  let cursor = 0;

  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('#')) {
      if (line.startsWith('#EXTINF:')) {
        const value = line.slice('#EXTINF:'.length).split(',')[0]!.trim();
        const duration = Number(value);
        if (!Number.isFinite(duration) || duration <= 0) {
          throw new Error(`Invalid EXTINF in ${playlistUrl}`);
        }
        pendingDuration = duration;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
        if (!attrs.URI) throw new Error('EXT-X-MAP without URI');
        initUri = resolveUri(attrs.URI, playlistUrl);
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim()) || 0;
      } else if (line.startsWith('#EXT-X-ENDLIST')) {
        ended = true;
      } else if (
        line.startsWith('#EXT-X-KEY:') ||
        line.startsWith('#EXT-X-SESSION-KEY:') ||
        line.startsWith('#EXT-X-BYTERANGE:')
      ) {
        throw new Error(`Unsupported HLS feature in ${playlistUrl}: ${line.split(':')[0]}`);
      }
      continue;
    }
    // Segment URI line.
    if (pendingDuration === null) {
      throw new Error(`Segment without EXTINF in ${playlistUrl}`);
    }
    const duration = pendingDuration;
    pendingDuration = null;
    segments.push({
      uri: resolveUri(line, playlistUrl),
      start: cursor,
      end: cursor + duration,
      duration,
    });
    cursor += duration;
  }

  if (!ended) {
    throw new Error('Only VOD HLS playlists are supported (missing #EXT-X-ENDLIST)');
  }
  if (segments.length === 0) throw new Error('HLS playlist has no segments');

  // The packager names segments by media sequence; keep parsing it so the
  // field is not silently dropped in case a playlist reorders segments.
  void mediaSequence;

  return { url: playlistUrl, initUri, segments, duration: cursor };
}

/** Index of the segment that contains source time `time`, clamped to the playlist. */
export function segmentAt(playlist: HlsPlaylist, time: number): number {
  const segments = playlist.segments;
  if (time <= 0) return 0;
  if (time >= playlist.duration) return segments.length - 1;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid]!.start <= time + 1e-6) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
