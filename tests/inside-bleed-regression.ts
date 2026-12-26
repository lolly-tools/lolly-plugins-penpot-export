// SPDX-License-Identifier: MPL-2.0
import { computeInsideBleedGeometry } from '../src/ui/inside-bleed.ts';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Inside bleed: ${message}`);
}

function rejects(fn: () => unknown, message: string): void {
  try { fn(); } catch { return; }
  throw new Error(`Inside bleed: ${message}`);
}

export function runInsideBleedRegression(): void {
  const bleed = 3 * 72 / 25.4;
  const geo = computeInsideBleedGeometry({ widthPt: 300, heightPt: 400, bleedPt: bleed, marks: { crop: true } });
  assert(geo.page.w === 300 && geo.page.h === 400, 'page size changed');
  assert(geo.boxes.media.x === 0 && geo.boxes.media.y === 0 && geo.boxes.media.w === 300 && geo.boxes.media.h === 400, 'incorrect media box');
  assert(geo.boxes.bleed.w === 300 && geo.boxes.bleed.h === 400, 'bleed box should cover the page');
  assert(geo.artwork.x === 0 && geo.artwork.y === 0 && geo.artwork.w === 300 && geo.artwork.h === 400, 'artwork should cover the page');
  assert(geo.boxes.trim.x === bleed && geo.boxes.trim.y === bleed && geo.boxes.trim.w === 300 - 2 * bleed && geo.boxes.trim.h === 400 - 2 * bleed, 'incorrect trim box');
  assert(geo.primitives.lines.length === 8, 'expected eight crop marks');
  for (const l of geo.primitives.lines) {
    assert([l.x1, l.x2].every((x) => x >= 0 && x <= 300) && [l.y1, l.y2].every((y) => y >= 0 && y <= 400), 'crop mark extends beyond the page');
    const horizontal = l.y1 === l.y2;
    assert(horizontal ? (Math.max(l.x1, l.x2) <= bleed || Math.min(l.x1, l.x2) >= 300 - bleed)
      : (Math.max(l.y1, l.y2) <= bleed || Math.min(l.y1, l.y2) >= 400 - bleed), 'crop mark enters the trim box');
  }
  const noBleed = computeInsideBleedGeometry({ widthPt: 300, heightPt: 400, bleedPt: 0 });
  assert(noBleed.boxes.trim.w === 300 && noBleed.primitives.lines.length === 0, 'zero bleed without marks should be allowed');
  rejects(() => computeInsideBleedGeometry({ widthPt: 300, heightPt: 400, bleedPt: 0, marks: { crop: true } }), 'zero bleed with marks must fail');
  rejects(() => computeInsideBleedGeometry({ widthPt: 300, heightPt: 400, bleedPt: 150 }), 'bleed consuming trim must fail');
  rejects(() => computeInsideBleedGeometry({ widthPt: NaN, heightPt: 400, bleedPt: 3 }), 'non-finite dimension must fail');
  rejects(() => computeInsideBleedGeometry({ widthPt: 300, heightPt: 400, bleedPt: 3, marks: { registration: true } }), 'registration marks require an outer margin');
}
