/**
 * Built-in renderer for plain text subtitles (SRT and WebVTT).
 * Draws centered bottom text with an outline on a transparent canvas.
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
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  const maxWidth = Math.max(1, width * (style.maxWidth ?? 0.9));
  const lines: string[] = [];
  for (const cue of cues) {
    for (const paragraph of cue.text.split('\n')) {
      lines.push(...wrapParagraph(ctx, paragraph.trim(), maxWidth));
    }
  }
  if (lines.length === 0) return;

  const marginBottom = Math.round(height * (style.bottomMargin ?? 0.06));
  const top = height - marginBottom - lines.length * lineHeight;
  const centerX = width / 2;
  const outlineWidth = Math.max(1, Math.round(fontSize * (style.outlineWidth ?? 0.12)));
  ctx.lineWidth = outlineWidth;
  ctx.strokeStyle = style.outlineColor ?? 'rgba(0,0,0,0.92)';
  ctx.fillStyle = style.color ?? '#ffffff';

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (!text) continue;
    const y = top + i * lineHeight;
    ctx.strokeText(text, centerX, y, maxWidth);
    ctx.fillText(text, centerX, y, maxWidth);
  }
}
