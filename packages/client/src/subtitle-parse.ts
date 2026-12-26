/**
 * Subtitle parsers and timeline mapping.
 *
 * A cue is one timed text line. Parsers return cues on the main source's
 * media timeline (the time base of the subtitle file). `mapCuesToTimeline`
 * moves cues to the effective (output) timeline, split around inserted clips.
 */

import type { SubtitleFormat, TimelinePiece } from '@yume-stream/protocol';

/** One timed text cue, with times in seconds on the requested timeline. */
export interface SubtitleCue {
  /** Start time, in seconds (inclusive). */
  start: number;
  /** End time, in seconds (exclusive). */
  end: number;
  /** Plain text; lines are separated by `\n`. */
  text: string;
  /** Cue number in the source file, from 0 in file order. */
  index: number;
  /** WebVTT row number or vertical percentage. Omitted for automatic stacking. */
  line?: { value: number; percent: boolean; align: 'start' | 'center' | 'end' };
  /** Horizontal percentage and the point on the cue box to anchor there. */
  position?: { value: number; align: 'auto' | 'line-left' | 'center' | 'line-right' };
  /** WebVTT text alignment within the cue box. */
  align?: 'start' | 'center' | 'end' | 'left' | 'right';
}

const TIME_EPS = 1e-6;

function normalizeText(data: string): string {
  const stripped = data.charCodeAt(0) === 0xfeff ? data.slice(1) : data;
  return stripped.replace(/\r\n?/g, '\n');
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function cleanInlineText(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X')) {
        const code = Number.parseInt(name.slice(2), 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      if (name.startsWith('#')) {
        const code = Number.parseInt(name.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .trim();
}

function makeCue(index: number, start: number, end: number, text: string): SubtitleCue | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) return null;
  const clean = text.trim();
  if (!clean) return null;
  return { start, end, text: clean, index };
}

/** Parse a clock with optional hours: `HH:MM:SS.mmm` or `MM:SS.mmm`. */
function parseVttTimestamp(text: string): number | null {
  const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\.(\d{3})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4]);
  if (minutes >= 60 || seconds >= 60) return null;
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

/** Parse an SRT clock: `HH:MM:SS,mmm` (a dot is accepted for the millis). */
function parseSrtTimestamp(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4]!.padEnd(3, '0');
  if (minutes >= 60 || seconds >= 60) return null;
  return hours * 3600 + minutes * 60 + seconds + Number(fraction) / 1000;
}

/** Parse an ASS/SSA clock: `H:MM:SS.cc` (fraction may have 1 to 3 digits). */
function parseAssTimestamp(text: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})\.(\d{1,3})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4]!;
  if (minutes >= 60 || seconds >= 60) return null;
  return hours * 3600 + minutes * 60 + seconds + Number(fraction) / 10 ** fraction.length;
}

/** Parse SubRip (SRT) text into cues on the file timeline. */
export function parseSrt(data: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const blocks = normalizeText(data).split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trimEnd());
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const timing = lines[timingIndex]!;
    const arrow = timing.indexOf('-->');
    const start = parseSrtTimestamp(timing.slice(0, arrow).trim());
    // Trailing coordinates after the end time (X1:...) are not needed.
    const endPart = timing.slice(arrow + 3).trim().split(/\s+/)[0] ?? '';
    const end = parseSrtTimestamp(endPart);
    if (start === null || end === null) continue;
    const text = cleanInlineText(lines.slice(timingIndex + 1).join('\n'));
    const cue = makeCue(cues.length, start, end, text);
    if (cue) cues.push(cue);
  }
  return cues;
}

function percentage(token: string): number | null {
  if (!/^\d+(?:\.\d+)?%$/.test(token)) return null;
  const value = Number(token.slice(0, -1));
  return value <= 100 ? value : null;
}

function applyVttSettings(cue: SubtitleCue, settings: string[]): void {
  for (const setting of settings) {
    const [key, token = '', extra] = setting.split(':');
    if (extra !== undefined) continue;
    if (key === 'align') {
      if (token === 'start' || token === 'end' || token === 'left' || token === 'right' || token === 'center') {
        cue.align = token;
      }
      continue;
    }

    const [amount = '', anchor, rest] = token.split(',');
    if (rest !== undefined) continue;
    if (key === 'line') {
      const align = anchor ?? 'start';
      if (align !== 'start' && align !== 'center' && align !== 'end') continue;
      if (amount === 'auto') {
        delete cue.line;
        continue;
      }
      const percent = amount.endsWith('%');
      const value = percent ? percentage(amount) : /^-?\d+$/.test(amount) ? Number(amount) : null;
      if (value !== null && (percent || Number.isSafeInteger(value))) cue.line = { value, percent, align };
    } else if (key === 'position') {
      const align = anchor ?? 'auto';
      if (align !== 'auto' && align !== 'line-left' && align !== 'center' && align !== 'line-right') continue;
      const value = percentage(amount);
      if (value !== null) cue.position = { value, align };
    }
  }
}

/** Parse WebVTT text and horizontal cue settings on the file timeline. */
export function parseVtt(data: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let blocks = normalizeText(data).split(/\n{2,}/);
  if (blocks[0]?.startsWith('WEBVTT')) blocks = blocks.slice(1);
  for (const block of blocks) {
    const lines = block.split('\n');
    const first = lines[0]?.trim() ?? '';
    if (!first || first.startsWith('NOTE') || first.startsWith('STYLE') || first.startsWith('REGION')) {
      continue;
    }
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const timing = lines[timingIndex]!;
    const arrow = timing.indexOf('-->');
    const start = parseVttTimestamp(timing.slice(0, arrow).trim());
    const [endPart = '', ...settings] = timing.slice(arrow + 3).trim().split(/\s+/);
    const end = parseVttTimestamp(endPart);
    if (start === null || end === null) continue;
    const text = cleanInlineText(lines.slice(timingIndex + 1).join('\n'));
    const cue = makeCue(cues.length, start, end, text);
    if (cue) {
      applyVttSettings(cue, settings);
      cues.push(cue);
    }
  }
  return cues;
}

/** Remove ASS override blocks and convert `\N`, `\n` and `\h`. */
function cleanAssText(text: string): { drawing: boolean; text: string } {
  let drawing = false;
  for (const match of text.matchAll(/\{([^}]*)\}/g)) {
    const body = match[1] ?? '';
    if (/\\p[1-9]/.test(body)) drawing = true;
  }
  const clean = text
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
  return { drawing, text: clean };
}

const DEFAULT_ASS_FORMAT = [
  'layer',
  'start',
  'end',
  'style',
  'name',
  'marginl',
  'marginr',
  'marginv',
  'effect',
  'text',
];

/**
 * Extract plain-text cues from the `Dialogue:` lines of an ASS/SSA script.
 * Override blocks and drawing events are removed; styling stays with the ASS
 * renderer (SubtitlesOctopus).
 */
export function parseAssCues(data: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const lines = normalizeText(data).split('\n');
  let inEvents = false;
  let fields = DEFAULT_ASS_FORMAT;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inEvents = line.toLowerCase() === '[events]';
      continue;
    }
    if (!inEvents) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trimStart();
    if (key === 'format') {
      fields = value.split(',').map((field) => field.trim().toLowerCase());
      continue;
    }
    if (key !== 'dialogue') continue;
    const parts: string[] = [];
    let rest = value;
    for (let i = 0; i < fields.length - 1; i++) {
      const comma = rest.indexOf(',');
      if (comma < 0) break;
      parts.push(rest.slice(0, comma));
      rest = rest.slice(comma + 1);
    }
    parts.push(rest);
    const get = (name: string): string => {
      const position = fields.indexOf(name);
      return position >= 0 ? (parts[position] ?? '') : '';
    };
    const start = parseAssTimestamp(get('start'));
    const end = parseAssTimestamp(get('end'));
    if (start === null || end === null) continue;
    const cleaned = cleanAssText(get('text'));
    if (cleaned.drawing) continue;
    const cue = makeCue(cues.length, start, end, cleaned.text);
    if (cue) cues.push(cue);
  }
  return cues;
}

/** Parse subtitle file text with the parser for its format. */
export function parseSubtitleData(format: SubtitleFormat, data: string): SubtitleCue[] {
  if (format === 'srt') return parseSrt(data);
  if (format === 'vtt') return parseVtt(data);
  return parseAssCues(data);
}

/**
 * Main-timeline time at an output-timeline position, or null while an
 * inserted clip plays (the main source does not advance there).
 */
export function mainTimeAtOutput(timeline: TimelinePiece[], outputSec: number): number | null {
  for (const piece of timeline) {
    if (outputSec < piece.start - TIME_EPS) return null;
    if (outputSec < piece.end - TIME_EPS) {
      if (piece.kind === 'insert') return null;
      return piece.in + (outputSec - piece.start);
    }
  }
  return null;
}

/**
 * Move main-timeline cues to the effective timeline. A cue that spans an
 * inserted clip becomes two output cues (one before and one after the clip);
 * both keep the source cue `index`.
 */
export function mapCuesToTimeline(cues: SubtitleCue[], timeline: TimelinePiece[]): SubtitleCue[] {
  if (timeline.length === 0) return cues.map((cue) => ({ ...cue }));
  const mapped: SubtitleCue[] = [];
  for (const piece of timeline) {
    if (piece.kind === 'insert') continue;
    const length = piece.end - piece.start;
    const inStart = piece.in;
    const inEnd = piece.in + length;
    for (const cue of cues) {
      const start = Math.max(cue.start, inStart);
      const end = Math.min(cue.end, inEnd);
      if (end - start <= TIME_EPS) continue;
      mapped.push({
        ...cue,
        start: piece.start + (start - inStart),
        end: piece.start + (end - inStart),
      });
    }
  }
  mapped.sort((a, b) => a.start - b.start || a.index - b.index);
  return mapped;
}

/** Cues active at an output-timeline position. */
export function activeCuesAt(cues: SubtitleCue[], outputSec: number): SubtitleCue[] {
  const active: SubtitleCue[] = [];
  for (const cue of cues) {
    if (outputSec >= cue.start - TIME_EPS && outputSec < cue.end - TIME_EPS) active.push(cue);
  }
  return active;
}
