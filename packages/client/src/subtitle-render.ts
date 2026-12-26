/**
 * Built-in renderer for plain text subtitles (SRT and WebVTT).
 * Draws outlined text on a transparent canvas, at bottom center by default.
 */

import type { SubtitleCue } from './subtitle-parse.js';

export interface SubtitleStyle {
  /** CSS font family list. Default: "Noto Sans", "Liberation Sans", "DejaVu Sans", Arial, sans-serif. */
  fontFamily?: string;
  /** Font size as a fraction of the video height. Default 0.055 (about 40 px at 720p). */
  fontSize?: number;
  /** Text fill color. Default "#ffffff". */
  color?: string;
  /** Outline color. Default "rgba(0,0,0,0.92)". */
  outlineColor?: string;
  /** Outline width as a fraction of the font size. Default 0.12. */
  outlineWidth?: number;
  /** Space between the text block and the bottom edge, as a fraction of the height. Default 0.06. */
  bottomMargin?: number;
  /** Maximum text width as a fraction of the width. Default 0.9. */
  maxWidth?: number;
  /** Line height as a multiple of the font size. Default 1.25. */
  lineHeight?: number;
}

const DEFAULT_FONT_FAMILY =
  '"Noto Sans", "DejaVu Sans", "Liberation Sans", "Segoe UI", Arial, sans-serif';

function wrapParagraph(
  ctx: CanvasRenderingContext2D,
  paragraph: string,
  maxWidth: number,
): string[] {
  if (paragraph.length === 0) return [''];
  const words = paragraph.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  const pushLong = (word: string): void => {
    let piece = '';
    for (const char of word) {
      if (piece && ctx.measureText(piece + char).width > maxWidth) {
        lines.push(piece);
        piece = char;
      } else {
        piece += char;
      }
    }
    current = piece;
  };
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = '';
    }
    if (ctx.measureText(word).width > maxWidth) pushLong(word);
    else current = word;
  }
  if (current) lines.push(current);
  return lines;
}

function textAlignment(cue: SubtitleCue): 'left' | 'center' | 'right' {
  const align = cue.align ?? 'center';
  if (align !== 'start' && align !== 'end') return align;
  // Use the cue's first letter or direction mark, independent of the page language.
  const first = cue.text.match(/[\p{Letter}\u200e\u200f]/u)?.[0] ?? '';
  const rtl = /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1eeff}]/u.test(first);
  return (align === 'start') === rtl ? 'right' : 'left';
}

function anchorFraction(align: 'left' | 'center' | 'right' | 'line-left' | 'line-right'): number {
  if (align === 'left' || align === 'line-left') return 0;
  if (align === 'right' || align === 'line-right') return 1;
  return 0.5;
}

function layoutCue(
  ctx: CanvasRenderingContext2D,
  cue: SubtitleCue,
  width: number,
  maxWidth: number,
  maxLines: number,
) {
  const align = textAlignment(cue);
  let boxWidth = maxWidth;
  let point = width / 2;
  let anchor = 0.5;
  if (cue.position) {
    point = width * cue.position.value / 100;
    anchor = anchorFraction(cue.position.align === 'auto' ? align : cue.position.align);
    const room = anchor === 0 ? width - point : anchor === 1 ? point : 2 * Math.min(point, width - point);
    // At an edge, shift the box just enough to avoid squeezing a word to zero width.
    let needed = Math.max(1, room);
    if (needed < maxWidth) {
      for (const word of cue.text.split(/\s+/)) needed = Math.max(needed, ctx.measureText(word).width);
    }
    boxWidth = Math.min(maxWidth, needed);
  }
  const paragraphs = cue.text.split('\n');
  const wrap = (limit: number) => paragraphs.flatMap((p) => wrapParagraph(ctx, p.trim(), limit));
  let lines = wrap(boxWidth);
  if (boxWidth < maxWidth && lines.length > maxLines) {
    // An edge position can leave just one word per row. Keep the text in frame.
    boxWidth = maxWidth;
    lines = wrap(boxWidth);
  }
  const left = Math.max(0, Math.min(point - anchor * boxWidth, width - boxWidth));
  const x = left + anchorFraction(align) * boxWidth;
  return { align, x, boxWidth, lines, line: cue.line };
}

function lineTop(line: NonNullable<SubtitleCue['line']>, height: number, lineHeight: number, blockHeight: number) {
  let top = line.percent ? height * line.value / 100 : line.value * lineHeight;
  if (!line.percent && line.value < 0) {
    // Row -1 is the last row of the block, even when it wraps.
    top += height + lineHeight - blockHeight;
  } else if (line.align === 'center') {
    top -= blockHeight / 2;
  } else if (line.align === 'end') {
    top -= blockHeight;
  }
  return Math.max(0, Math.min(top, height - blockHeight));
}

function placeLines(blocks: ReturnType<typeof layoutCue>[], height: number, lineHeight: number, bottom: number) {
  const occupied: { top: number; bottom: number }[] = [];
  const tops = blocks.map(({ line, lines }) => {
    if (!line) return 0;
    const blockHeight = lines.length * lineHeight;
    const top = lineTop(line, height, lineHeight, blockHeight);
    occupied.push({ top, bottom: top + blockHeight });
    return top;
  });

  // Stack automatic cues from the bottom up, skipping rows with explicit positions.
  occupied.sort((a, b) => b.top - a.top);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.line) continue;
    const blockHeight = block.lines.length * lineHeight;
    for (const row of occupied) {
      if (row.top < bottom && row.bottom > bottom - blockHeight) bottom = row.top;
    }
    bottom -= blockHeight;
    tops[i] = Math.max(0, bottom);
  }
  return tops;
}

/**
 * Draw active cues on the subtitle canvas. The caller clears or resizes the
 * canvas; this function only draws text for the given cues.
 */
export function drawTextCues(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cues: SubtitleCue[],
  style: SubtitleStyle = {},
): void {
  if (cues.length === 0 || width <= 0 || height <= 0) return;
  const fontSize = Math.max(10, Math.round((style.fontSize ?? 0.055) * height));
  const lineHeight = Math.max(fontSize, Math.round(fontSize * (style.lineHeight ?? 1.25)));
  const fontWeight = 600;
  const family = style.fontFamily ?? DEFAULT_FONT_FAMILY;
  ctx.font = `${fontWeight} ${fontSize}px ${family}`;
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  const maxWidth = Math.min(width, Math.max(1, width * (style.maxWidth ?? 0.9)));
  const marginBottom = Math.round(height * (style.bottomMargin ?? 0.06));
  const blocks = cues.map((cue) => {
    const available = cue.line ? height : height - marginBottom;
    return layoutCue(ctx, cue, width, maxWidth, Math.floor(available / lineHeight));
  });
  const tops = placeLines(blocks, height, lineHeight, height - marginBottom);
  const outlineWidth = Math.max(1, Math.round(fontSize * (style.outlineWidth ?? 0.12)));
  ctx.lineWidth = outlineWidth;
  ctx.strokeStyle = style.outlineColor ?? 'rgba(0,0,0,0.92)';
  ctx.fillStyle = style.color ?? '#ffffff';

  for (const [index, { align, x, lines, boxWidth }] of blocks.entries()) {
    ctx.textAlign = align;
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (!text) continue;
      const y = tops[index]! + i * lineHeight;
      ctx.strokeText(text, x, y, boxWidth);
      ctx.fillText(text, x, y, boxWidth);
    }
  }
}
