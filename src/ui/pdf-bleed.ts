// SPDX-License-Identifier: MPL-2.0
import type { VectorIr, Rgb } from '@engine/emf.ts';

/** Only a solid, unstroked rectangle covering the whole board can be extended.
 * Check the path rather than its bounds so holes, rounded corners, diagonals
 * and pictures never turn into invented artwork beyond the trim. */
export function backgroundInk(ir: VectorIr): Rgb | null {
  const p = ir.prims[0];
  if (p?.type !== 'path' || !p.fill || p.stroke || p.subpaths.length !== 1) return null;
  const seg = p.subpaths[0]!.segments;
  if ((seg.length !== 4 && seg.length !== 5) || seg[0]?.op !== 'M') return null;
  const corners = new Set<number>();
  for (let i = 0; i < seg.length; i++) {
    const { x, y, op } = seg[i]!;
    if (i && op !== 'L') return null;
    const side = Math.abs(x) < 0.001 ? 0 : Math.abs(x - ir.width) < 0.001 ? 1 : -1;
    const row = Math.abs(y) < 0.001 ? 0 : Math.abs(y - ir.height) < 0.001 ? 2 : -1;
    if (side === -1 || row === -1) return null;
    const prev = seg[(i + 3) % 4]!;
    if (Math.abs(x - prev.x) > 0.001 && Math.abs(y - prev.y) > 0.001) return null;
    if (i === 4 && (x !== seg[0]!.x || y !== seg[0]!.y)) return null;
    corners.add(side + row);
  }
  return corners.size === 4 ? p.fill : null;
}
