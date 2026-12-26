// SPDX-License-Identifier: MPL-2.0
/** Geometry for frames whose full dimensions already include the bleed. */
import { PRINT_MARK_DEFAULTS, type MarkLine, type PrintGeometry, type PrintMarksFlags } from '@engine/print-marks.ts';

export interface InsideBleedOptions {
  /** Full physical frame dimensions, including the bleed, in PDF points. */
  widthPt: number;
  heightPt: number;
  /** Distance from each edge of the frame to the finished trim, in points. */
  bleedPt: number;
  marks?: PrintMarksFlags;
}

/**
 * Keep the page and artwork at the frame size; put the trim box inside it.
 * Crop marks stay entirely in the bleed and are shortened when necessary.
 * Other marks need a separate outer margin, so refuse them in this mode.
 */
export function computeInsideBleedGeometry({ widthPt, heightPt, bleedPt, marks = {} }: InsideBleedOptions): PrintGeometry {
  if (![widthPt, heightPt, bleedPt].every(Number.isFinite) || widthPt <= 0 || heightPt <= 0 || bleedPt < 0
    || 2 * bleedPt >= widthPt || 2 * bleedPt >= heightPt) {
    throw new Error('The bleed must fit inside the frame and leave a positive trim size.');
  }
  if (marks.registration || marks.bleed || marks.colorBars || marks.provenance) {
    throw new Error('Registration marks, bleed marks and colour bars require an outer margin.');
  }
  const strokeWeight = PRINT_MARK_DEFAULTS.markStrokePt;
  const inset = strokeWeight / 2;
  const availableLength = bleedPt - strokeWeight;
  if (marks.crop && availableLength <= 0) {
    throw new Error('Increase the bleed to make room for crop marks.');
  }
  const page = { w: widthPt, h: heightPt };
  const media = { x: 0, y: 0, w: widthPt, h: heightPt };
  const trim = { x: bleedPt, y: bleedPt, w: widthPt - 2 * bleedPt, h: heightPt - 2 * bleedPt };
  const lines: MarkLine[] = [];
  if (marks.crop) {
    const length = Math.min(PRINT_MARK_DEFAULTS.markLengthPt, availableLength);
    const near = bleedPt - inset;
    const far = near - length;
    const left = bleedPt, right = widthPt - bleedPt, top = bleedPt, bottom = heightPt - bleedPt;
    const add = (x1: number, y1: number, x2: number, y2: number): void => { lines.push({ x1, y1, x2, y2, mark: 'crop' }); };
    add(left, far, left, near); add(far, top, near, top);
    add(right, far, right, near); add(widthPt - near, top, widthPt - far, top);
    add(left, heightPt - near, left, heightPt - far); add(far, bottom, near, bottom);
    add(right, heightPt - near, right, heightPt - far); add(widthPt - near, bottom, widthPt - far, bottom);
  }
  return {
    page,
    boxes: { media, bleed: { ...media }, trim },
    artwork: { ...media },
    strokeWeight,
    primitives: { lines, circles: [], bars: [], labels: [] },
  };
}
