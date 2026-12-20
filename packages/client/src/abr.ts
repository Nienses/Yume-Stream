/**
 * Adaptive bitrate (ABR).
 *
 * The server sends media ahead of playback and stops when its send buffer is
 * full. So on a fast connection the media arrives in bursts, and bytes per
 * second do not show spare bandwidth. What does show it is the media lead:
 * how many seconds of media the client holds ahead of the playback position.
 *
 * - Lead below LOW_WATER_US: the delivered rate is below the playback rate
 *   (or media is missing), step down one rendition.
 * - Lead at or above HIGH_WATER_US for a hold time: the connection carries
 *   the current quality with room to spare, step up one rendition to probe.
 * - After a step down, the hold time doubles so a connection that can not
 *   carry a higher quality is not probed again too soon.
 */

export interface AbrRendition {
  index: number;
  bitrate: number;
}

const LOW_WATER_US = 1_200_000;
const HIGH_WATER_US = 3_000_000;
const UP_HOLD_MS = 6000;
const MAX_UP_HOLD_MS = 30_000;
const DOWN_COOLDOWN_MS = 1200;

export class AbrController {
  private mediaEndUs = 0;
  private healthySinceMs: number | null = null;
  private lastSwitchMs = -Infinity;
  private holdMs = UP_HOLD_MS;

  /** Remember the end of the newest media packet received in this epoch. */
  noteMedia(endUs: number): void {
    if (endUs > this.mediaEndUs) this.mediaEndUs = endUs;
  }

  /** Drop the lead measure (new epoch / seek): old packets do not count. */
  resetMedia(): void {
    this.mediaEndUs = 0;
    this.healthySinceMs = null;
  }

  /** Forget all state (video off, manual quality, back to auto). */
  resetAll(): void {
    this.mediaEndUs = 0;
    this.healthySinceMs = null;
    this.lastSwitchMs = -Infinity;
    this.holdMs = UP_HOLD_MS;
  }

  /**
   * Pick a new rendition when the lead asks for it.
   * Returns a rendition index, or null to stay on `currentIndex`.
   */
  decide(nowMs: number, positionUs: number, renditions: AbrRendition[], currentIndex: number): number | null {
    if (renditions.length < 2 || this.mediaEndUs <= 0) return null;
    const sorted = [...renditions].sort((a, b) => a.bitrate - b.bitrate || a.index - b.index);
    const at = sorted.findIndex((r) => r.index === currentIndex);
    if (at < 0) return null;

    const leadUs = this.mediaEndUs - positionUs;
    const sinceSwitch = nowMs - this.lastSwitchMs;

    if (leadUs < LOW_WATER_US) {
      this.healthySinceMs = null;
      if (at > 0 && sinceSwitch >= DOWN_COOLDOWN_MS) {
        this.lastSwitchMs = nowMs;
        this.holdMs = Math.min(MAX_UP_HOLD_MS, this.holdMs * 2);
        return sorted[at - 1]!.index;
      }
      return null;
    }

    if (leadUs >= HIGH_WATER_US) {
      if (this.healthySinceMs === null) {
        this.healthySinceMs = nowMs;
        return null;
      }
      if (nowMs - this.healthySinceMs >= this.holdMs && sinceSwitch >= this.holdMs) {
        this.healthySinceMs = nowMs;
        if (at < sorted.length - 1) {
          this.lastSwitchMs = nowMs;
          return sorted[at + 1]!.index;
        }
      }
      return null;
    }

    // Between the two water marks: keep the current quality.
    this.healthySinceMs = null;
    return null;
  }
}
