/**
 * HLS media loader: playlists, init segments and media segments fetched from
 * the CDN and cached in memory. Shared by the video and audio pumps.
 */

import { parseMediaPlaylist, type HlsPlaylist } from './hls.js';
import { parseInit, type Mp4Init } from './mp4.js';

/** Max cached segment bytes; old entries are dropped when exceeded. */
const SEGMENT_CACHE_BYTES = 96 * 1024 * 1024;
/** Max cached playlist entries. */
const PLAYLIST_CACHE_SIZE = 64;

export class HlsMediaLoader {
  private readonly playlists = new Map<string, Promise<HlsPlaylist>>();
  private readonly inits = new Map<string, Promise<Mp4Init>>();
  private readonly segments = new Map<string, { promise: Promise<Uint8Array>; bytes: number }>();
  private segmentBytes = 0;
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn?: typeof fetch) {
    this.fetchFn = fetchFn ?? ((input, init) => fetch(input, init));
  }

  /** Resolve relative CDN URLs against the page URL (same-origin CDN). */
  private absolute(url: string): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
    const base = typeof location !== 'undefined' ? location.href : undefined;
    return base ? new URL(url, base).toString() : url;
  }

  /** Parsed media playlist (m3u8), cached per URL. */
  playlist(url: string): Promise<HlsPlaylist> {
    const absolute = this.absolute(url);
    let entry = this.playlists.get(absolute);
    if (!entry) {
      entry = this.fetchText(absolute).then((text) => parseMediaPlaylist(text, absolute));
      entry.catch(() => this.playlists.delete(absolute));
      this.playlists.set(absolute, entry);
      if (this.playlists.size > PLAYLIST_CACHE_SIZE) {
        const oldest = this.playlists.keys().next().value;
        if (oldest !== undefined) this.playlists.delete(oldest);
      }
    }
    return entry;
  }

  /** Parsed fMP4 init segment of a playlist (EXT-X-MAP), cached per URL. */
  init(playlist: HlsPlaylist): Promise<Mp4Init> {
    if (!playlist.initUri) return Promise.reject(new Error(`Playlist ${playlist.url} has no init segment`));
    const url = playlist.initUri;
    let entry = this.inits.get(url);
    if (!entry) {
      entry = this.fetchBytes(url).then((bytes) => parseInit(bytes));
      entry.catch(() => this.inits.delete(url));
      this.inits.set(url, entry);
    }
    return entry;
  }

  /** Segment bytes, cached with a byte-bounded LRU. */
  segment(url: string): Promise<Uint8Array> {
    const existing = this.segments.get(url);
    if (existing) {
      // Refresh LRU order.
      this.segments.delete(url);
      this.segments.set(url, existing);
      return existing.promise;
    }
    const promise = this.fetchBytes(url).then((bytes) => bytes);
    const entry = { promise, bytes: 0 };
    this.segments.set(url, entry);
    promise.then(
      (bytes) => {
        entry.bytes = bytes.byteLength;
        this.segmentBytes += entry.bytes;
        this.evictSegments();
      },
      () => {
        if (this.segments.get(url) === entry) this.segments.delete(url);
      },
    );
    return promise;
  }

  private evictSegments(): void {
    while (this.segmentBytes > SEGMENT_CACHE_BYTES && this.segments.size > 1) {
      const oldest = this.segments.entries().next().value;
      if (!oldest) break;
      const [url, entry] = oldest;
      this.segments.delete(url);
      this.segmentBytes -= entry.bytes;
    }
  }

  private async fetchText(url: string): Promise<string> {
    const response = await this.fetchFn(this.absolute(url));
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.text();
  }

  private async fetchBytes(url: string): Promise<Uint8Array> {
    const response = await this.fetchFn(this.absolute(url));
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
