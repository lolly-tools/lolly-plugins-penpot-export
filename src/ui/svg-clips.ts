// SPDX-License-Identifier: MPL-2.0
/**
 * Preserve SVG clipPath / mask semantics through the Lolly SVG→IR walk.
 *
 * The shared walker skips <clipPath> and <mask> and ignores clip-path/mask on
 * painted nodes, so Penpot "Clip content" frames and masked groups arrived in
 * the PDF unclipped. This module resolves those clips in the same device-px
 * space as the IR, then attaches them to the matching prims. Hard vector masks
 * become clip paths; masks the vector clip cannot express are rasterised as a
 * single local image of that subtree.
 */
import { parseSvgPath } from '@engine/svg-path.ts';
import type { PathSegment, SubPath } from '@engine/svg-path.ts';
import type { VectorIr, VectorPrim } from '@engine/emf.ts';
import { parseSvgDropShadow, parseTransformList, type Mat } from '@bridge/svg-ir.ts';
import { gaussianShadowRings } from '@engine/css-box.ts';
import { parseColorToSrgb8 } from '@engine/css-color.ts';

export interface ClipIr {
  subpaths: SubPath[];
  fillRule: 'nonzero' | 'evenodd';
}

export type ClippedPrim = VectorPrim & { clips?: ClipIr[] };

const IDENTITY: Mat = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const SKIP = new Set(['defs', 'clippath', 'lineargradient', 'radialgradient',
  'symbol', 'style', 'script', 'title', 'desc', 'metadata', 'filter', 'mask']);
const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);

function matMul(m: Mat, n: Mat): Mat {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

function applyElementTransform(el: Element, t: Mat): Mat {
  const transform = el.getAttribute('transform') || '';
  return transform ? matMul(t, parseTransformList(transform)) : t;
}

function tagName(el: Element): string {
  return el.tagName.toLowerCase().replace(/^svg:/, '');
}

function parseStyleAttr(el: Element): Record<string, string> {
  const s = el.getAttribute('style');
  if (!s) return {};
  const out: Record<string, string> = {};
  for (const decl of s.split(';')) {
    const i = decl.indexOf(':');
    if (i > 0) out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim();
  }
  return out;
}

function prop(el: Element, style: Record<string, string>, name: string, inherited?: Record<string, string> | null): string | undefined {
  const own = style[name] ?? el.getAttribute(name);
  if (own != null && own !== '') return own;
  const next = inherited?.[name];
  return next != null && next !== '' ? next : undefined;
}

function len(v: string | undefined, total = 0): number {
  if (v == null) return 0;
  const s = String(v).trim();
  if (s.endsWith('%')) return (parseFloat(s) / 100) * total;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function rectPath(x: number, y: number, w: number, h: number, rx: number, ry: number): string {
  if (w <= 0 || h <= 0) return '';
  if (rx > 0 || ry > 0) {
    rx = Math.min(rx || ry, w / 2); ry = Math.min(ry || rx, h / 2);
    return `M${x + rx},${y} H${x + w - rx} A${rx},${ry} 0 0 1 ${x + w},${y + ry}`
      + ` V${y + h - ry} A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}`
      + ` H${x + rx} A${rx},${ry} 0 0 1 ${x},${y + h - ry}`
      + ` V${y + ry} A${rx},${ry} 0 0 1 ${x + rx},${y} Z`;
  }
  return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
}

const circlePath = (cx: number, cy: number, r: number): string =>
  r <= 0 ? '' : `M${cx - r},${cy} A${r},${r} 0 1 0 ${cx + r},${cy} A${r},${r} 0 1 0 ${cx - r},${cy} Z`;

const ellipsePath = (cx: number, cy: number, rx: number, ry: number): string =>
  (rx <= 0 || ry <= 0) ? '' : `M${cx - rx},${cy} A${rx},${ry} 0 1 0 ${cx + rx},${cy} A${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;

function pointsPath(str: string | null, close: boolean): string {
  const nums = (str || '').match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!nums || nums.length < 4) return '';
  let d = `M${nums[0]},${nums[1]}`;
  for (let i = 2; i + 1 < nums.length; i += 2) d += ` L${nums[i]},${nums[i + 1]}`;
  return d + (close ? ' Z' : '');
}

function shapePath(el: Element, vbW: number, vbH: number): string {
  const style = parseStyleAttr(el);
  const tag = tagName(el);
  if (tag === 'path') return el.getAttribute('d') || '';
  if (tag === 'rect') {
    return rectPath(len(prop(el, style, 'x'), vbW), len(prop(el, style, 'y'), vbH),
      len(prop(el, style, 'width'), vbW), len(prop(el, style, 'height'), vbH),
      len(prop(el, style, 'rx')), len(prop(el, style, 'ry') ?? prop(el, style, 'rx')));
  }
  if (tag === 'circle') return circlePath(len(prop(el, style, 'cx'), vbW), len(prop(el, style, 'cy'), vbH), len(prop(el, style, 'r'), vbW));
  if (tag === 'ellipse') return ellipsePath(len(prop(el, style, 'cx'), vbW), len(prop(el, style, 'cy'), vbH), len(prop(el, style, 'rx'), vbW), len(prop(el, style, 'ry'), vbH));
  if (tag === 'polygon') return pointsPath(el.getAttribute('points'), true);
  if (tag === 'polyline') return pointsPath(el.getAttribute('points'), false);
  if (tag === 'line') return `M${len(prop(el, style, 'x1'), vbW)},${len(prop(el, style, 'y1'), vbH)} L${len(prop(el, style, 'x2'), vbW)},${len(prop(el, style, 'y2'), vbH)}`;
  return '';
}

function mapSeg(seg: PathSegment, mapPt: (x: number, y: number) => { x: number; y: number }): PathSegment {
  if (seg.op === 'C') {
    const a = mapPt(seg.x1, seg.y1), b = mapPt(seg.x2, seg.y2), c = mapPt(seg.x, seg.y);
    return { op: 'C', x1: a.x, y1: a.y, x2: b.x, y2: b.y, x: c.x, y: c.y };
  }
  const p = mapPt(seg.x, seg.y);
  return { op: seg.op, x: p.x, y: p.y } as PathSegment;
}

function hrefOf(el: Element): string {
  return el.getAttribute('href') || el.getAttribute('xlink:href')
    || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
}

function urlId(value: string | null | undefined): string | null {
  if (!value || value === 'none') return null;
  return /^url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)$/.exec(value.trim())?.[1] ?? null;
}

function findById(svg: SVGSVGElement, id: string): Element | null {
  return svg.querySelector(`#${CSS.escape(id)}`);
}

interface View {
  vbX: number; vbY: number; vbW: number; vbH: number;
  canvasW: number; canvasH: number; regX: number; regY: number;
}

function readView(svg: SVGSVGElement): View {
  const base = svg.viewBox?.baseVal;
  let vbX = 0, vbY = 0, vbW = 0, vbH = 0, hasVb = false;
  if (base && base.width > 0 && base.height > 0) {
    ({ x: vbX, y: vbY, width: vbW, height: vbH } = base); hasVb = true;
  } else {
    const a = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (a.length === 4 && a.every(Number.isFinite) && a[2]! > 0 && a[3]! > 0) {
      [vbX, vbY, vbW, vbH] = a as [number, number, number, number]; hasVb = true;
    }
  }
  const pxAttr = (name: string): number => {
    const a = svg.getAttribute(name);
    if (!a || /%/.test(a)) return NaN;
    const n = parseFloat(a);
    return Number.isFinite(n) && n > 0 ? n : NaN;
  };
  if (!hasVb) { vbW = pxAttr('width') || 0; vbH = pxAttr('height') || 0; }
  const canvasW = pxAttr('width') || vbW;
  const canvasH = pxAttr('height') || vbH;
  return { vbX, vbY, vbW, vbH, canvasW, canvasH, regX: canvasW / vbW, regY: canvasH / vbH };
}

function mapPoint(et: Mat, view: View, x: number, y: number): { x: number; y: number } {
  return {
    x: (et.a * x + et.c * y + et.e - view.vbX) * view.regX,
    y: (et.b * x + et.d * y + et.f - view.vbY) * view.regY,
  };
}

function clipRuleOf(el: Element, fallback: 'nonzero' | 'evenodd'): 'nonzero' | 'evenodd' {
  const style = parseStyleAttr(el);
  const rule = (prop(el, style, 'clip-rule') || '').trim().toLowerCase();
  if (rule === 'evenodd') return 'evenodd';
  if (rule === 'nonzero') return 'nonzero';
  return fallback;
}

function collectClipShapes(
  svg: SVGSVGElement,
  node: Element,
  ctm: Mat,
  view: View,
  fillRule: 'nonzero' | 'evenodd',
  subpaths: SubPath[],
): 'nonzero' | 'evenodd' {
  const tag = tagName(node);
  const next = applyElementTransform(node, ctm);
  if (tag === 'g' || tag === 'a') {
    let rule = fillRule;
    for (const child of Array.from(node.children)) rule = collectClipShapes(svg, child, next, view, rule, subpaths);
    return rule;
  }
  if (tag === 'use') {
    const ref = hrefOf(node);
    const target = ref.startsWith('#') ? findById(svg, ref.slice(1)) : null;
    if (!target) throw new Error(`Clip path references a missing element ${ref || '(empty)'}.`);
    const x = len(node.getAttribute('x') || '0');
    const y = len(node.getAttribute('y') || '0');
    const placed = matMul(next, { ...IDENTITY, e: x, f: y });
    return collectClipShapes(svg, target, placed, view, fillRule, subpaths);
  }
  if (!SHAPES.has(tag) && tag !== 'text') {
    let rule = fillRule;
    for (const child of Array.from(node.children)) rule = collectClipShapes(svg, child, next, view, rule, subpaths);
    return rule;
  }
  if (tag === 'text') throw new Error('A clip path that uses live text cannot be exported as vectors.');
  const d = shapePath(node, view.vbW, view.vbH);
  if (!d.trim()) return clipRuleOf(node, fillRule);
  const mapPt = (x: number, y: number) => mapPoint(next, view, x, y);
  for (const sub of parseSvgPath(d)) {
    subpaths.push({
      closed: sub.closed || tag !== 'line' && tag !== 'polyline',
      segments: sub.segments.map((seg) => mapSeg(seg, mapPt)),
    });
  }
  return clipRuleOf(node, fillRule);
}

function resolveClipPath(
  svg: SVGSVGElement,
  refEl: Element,
  refCtm: Mat,
  view: View,
  id: string,
): ClipIr {
  const clip = findById(svg, id);
  if (!clip || tagName(clip) !== 'clippath') throw new Error(`Missing clip path #${id}.`);
  const units = (clip.getAttribute('clipPathUnits') || 'userSpaceOnUse').trim();
  let base = refCtm;
  if (units === 'objectBoundingBox') {
    const box = (refEl as SVGGraphicsElement).getBBox?.();
    if (!box || !(box.width > 0) || !(box.height > 0)) {
      throw new Error(`Clip path #${id} uses objectBoundingBox, but the clipped object has no bounding box.`);
    }
    base = matMul(refCtm, { a: box.width, b: 0, c: 0, d: box.height, e: box.x, f: box.y });
  } else if (units !== 'userSpaceOnUse') {
    throw new Error(`Clip path #${id} uses unsupported clipPathUnits "${units}".`);
  }
  const ctm = applyElementTransform(clip, base);
  const subpaths: SubPath[] = [];
  let fillRule: 'nonzero' | 'evenodd' = clipRuleOf(clip, 'nonzero');
  for (const child of Array.from(clip.children)) {
    fillRule = collectClipShapes(svg, child, ctm, view, fillRule, subpaths);
  }
  if (!subpaths.length) {
    const mapPt = (x: number, y: number) => mapPoint(IDENTITY, view, x, y);
    subpaths.push({
      closed: true,
      segments: parseSvgPath('M0,0 H0 V0 Z')[0]!.segments.map((seg) => mapSeg(seg, mapPt)),
    });
  }
  return { subpaths, fillRule };
}

function viewportClip(view: View): ClipIr {
  const mapPt = (x: number, y: number) => mapPoint(IDENTITY, view, x, y);
  const d = rectPath(view.vbX, view.vbY, view.vbW, view.vbH, 0, 0);
  return {
    fillRule: 'nonzero',
    subpaths: parseSvgPath(d).map((sub) => ({
      closed: true,
      segments: sub.segments.map((seg) => mapSeg(seg, mapPt)),
    })),
  };
}

function paintValue(el: Element, computed: ((el: Element) => CSSStyleDeclaration) | undefined, name: 'clip-path' | 'mask'): string {
  const style = parseStyleAttr(el);
  const attr = prop(el, style, name) || '';
  if (attr) return attr;
  if (!computed) return '';
  try { return computed(el)[name === 'clip-path' ? 'clipPath' : 'mask'] || computed(el).getPropertyValue(name) || ''; }
  catch { return ''; }
}

function isWhitePaint(value: string | undefined): boolean {
  if (!value || value === 'none') return false;
  const c = parseColorToSrgb8(value);
  return Boolean(c && c[0] > 250 && c[1] > 250 && c[2] > 250 && (c[3] ?? 1) > 0.99);
}

function maskIsHardVector(svg: SVGSVGElement, mask: Element): boolean {
  const walk = (node: Element): boolean => {
    const tag = tagName(node);
    if (tag === 'g' || tag === 'a' || tag === 'svg') return Array.from(node.children).every(walk);
    if (tag === 'use') {
      const ref = hrefOf(node);
      const target = ref.startsWith('#') ? findById(svg, ref.slice(1)) : null;
      return Boolean(target && walk(target));
    }
    if (!SHAPES.has(tag)) return false;
    const style = parseStyleAttr(node);
    if (prop(node, style, 'filter') || prop(node, style, 'mask') || prop(node, style, 'clip-path')) return false;
    const opacity = parseFloat(prop(node, style, 'opacity') ?? '1');
    const fillOpacity = parseFloat(prop(node, style, 'fill-opacity') ?? '1');
    if (!(opacity >= 0.99) || !(fillOpacity >= 0.99)) return false;
    return isWhitePaint(prop(node, style, 'fill') ?? 'black');
  };
  return Array.from(mask.children).every(walk) && mask.children.length > 0;
}

function hardMaskToClip(svg: SVGSVGElement, mask: Element): string {
  const id = `lolly-mask-clip-${mask.id || Math.random().toString(36).slice(2)}`;
  const clip = document.createElementNS('http://www.w3.org/2000/svg', 'clipPath');
  clip.setAttribute('id', id);
  clip.setAttribute('clipPathUnits', mask.getAttribute('maskContentUnits') === 'objectBoundingBox' ? 'objectBoundingBox' : 'userSpaceOnUse');
  for (const child of Array.from(mask.childNodes)) clip.appendChild(child.cloneNode(true));
  (svg.querySelector('defs') ?? svg).appendChild(clip);
  return id;
}

async function rasterizeMaskedSubtree(svg: SVGSVGElement, el: Element, fontCss: string): Promise<void> {
  const view = readView(svg);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const path: number[] = [];
  let cursor: Element | null = el;
  while (cursor && cursor !== svg) {
    const parent = cursor.parentElement;
    if (!parent) break;
    path.unshift(Array.from(parent.children).indexOf(cursor));
    cursor = parent;
  }
  let cloned: Element = clone;
  for (const index of path) cloned = cloned.children[index]!;
  const keep = new Set<Element>();
  for (let n: Element | null = cloned; n; n = n.parentElement) keep.add(n);
  const hide = (node: Element): void => {
    for (const child of Array.from(node.children)) {
      if (keep.has(child) || tagName(child) === 'defs' || tagName(child) === 'style') hide(child);
      else child.setAttribute('display', 'none');
    }
  };
  hide(clone);
  cloned.removeAttribute('mask');
  cloned.removeAttribute('clip-path');
  if (fontCss.trim()) {
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = fontCss;
    clone.insertBefore(style, clone.firstChild);
  }
  const xml = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise<void>((ok, fail) => { img.onload = () => ok(); img.onerror = () => fail(new Error('Could not rasterise a masked object.')); img.src = url; });
    const scale = 300 / 96;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(view.canvasW * scale));
    canvas.height = Math.max(1, Math.round(view.canvasH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not rasterise a masked object.');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const maskValue = paintValue(el, undefined, 'mask') || el.getAttribute('mask') || '';
    const maskId = urlId(maskValue);
    if (maskId) {
      const maskSvg = svg.cloneNode(false) as SVGSVGElement;
      const defs = svg.querySelector('defs');
      if (defs) maskSvg.appendChild(defs.cloneNode(true));
      const mask = findById(svg, maskId);
      if (!mask) throw new Error(`Missing mask #${maskId}.`);
      maskSvg.appendChild(mask.cloneNode(true));
      const painted = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      painted.setAttribute('x', String(view.vbX));
      painted.setAttribute('y', String(view.vbY));
      painted.setAttribute('width', String(view.vbW));
      painted.setAttribute('height', String(view.vbH));
      painted.setAttribute('fill', 'white');
      painted.setAttribute('mask', `url(#${maskId})`);
      maskSvg.appendChild(painted);
      const maskUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(maskSvg)], { type: 'image/svg+xml' }));
      try {
        const maskImg = new Image();
        await new Promise<void>((ok, fail) => { maskImg.onload = () => ok(); maskImg.onerror = () => fail(new Error('Could not rasterise a mask.')); maskImg.src = maskUrl; });
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(maskImg, 0, 0, canvas.width, canvas.height);
        ctx.globalCompositeOperation = 'source-over';
      } finally {
        URL.revokeObjectURL(maskUrl);
      }
    }
    const image = document.createElementNS('http://www.w3.org/2000/svg', 'image');
    image.setAttribute('x', String(view.vbX));
    image.setAttribute('y', String(view.vbY));
    image.setAttribute('width', String(view.vbW));
    image.setAttribute('height', String(view.vbH));
    image.setAttribute('href', canvas.toDataURL('image/png'));
    el.replaceWith(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Turn hard masks into clip paths; rasterise only the masked subtree otherwise. */
export async function prepareSvgMasks(svg: SVGSVGElement, fontCss = ''): Promise<void> {
  const masked = Array.from(svg.querySelectorAll('[mask]'));
  for (const el of masked) {
    if (el.closest('defs, clipPath, mask, symbol')) continue;
    const id = urlId(paintValue(el, undefined, 'mask') || el.getAttribute('mask'));
    if (!id) continue;
    const mask = findById(svg, id);
    if (!mask || tagName(mask) !== 'mask') throw new Error(`Missing mask #${id}.`);
    if (maskIsHardVector(svg, mask) && !el.querySelector('image, text')) {
      const clipId = hardMaskToClip(svg, mask);
      el.removeAttribute('mask');
      const existing = urlId(el.getAttribute('clip-path'));
      if (existing) {
        const wrap = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        wrap.setAttribute('clip-path', `url(#${clipId})`);
        el.replaceWith(wrap);
        wrap.appendChild(el);
      } else {
        el.setAttribute('clip-path', `url(#${clipId})`);
      }
    } else {
      await rasterizeMaskedSubtree(svg, el, fontCss);
    }
  }
}

function painted(value: string | undefined): boolean {
  if (!value) return false;
  if (value.trim().toLowerCase() === 'currentcolor') return true;
  return Boolean(parseColorToSrgb8(value));
}

function extraShadowPrims(svg: SVGSVGElement, el: Element, scale: number): number {
  const raw = el.getAttribute('filter') || parseStyleAttr(el).filter || '';
  const id = urlId(raw);
  if (!id) return 0;
  const def = findById(svg, id);
  const shadow = def && tagName(def) === 'filter' ? parseSvgDropShadow(def) : null;
  if (!shadow) return 0;
  const rings = gaussianShadowRings(shadow.stdDeviation * 2, shadow.alpha);
  if (!rings.length) return 1;
  let n = 0;
  for (const ring of rings) {
    if (ring.inner === null) { n++; continue; }
    if (2 * ring.outer * scale >= 0.5) n++;
  }
  return n;
}

function leafPrimCount(svg: SVGSVGElement, el: Element, inherited: Record<string, string> | null, scale: number, vbW: number, vbH: number): number {
  const tag = tagName(el);
  const style = parseStyleAttr(el);
  const elemOpacity = parseFloat(prop(el, style, 'opacity', null) ?? '1');
  if (elemOpacity < 0.01) return 0;
  if (tag === 'text') {
    const raw = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!raw) return 0;
    const fillStr = prop(el, style, 'fill', null) ?? '#000000';
    const opacity = elemOpacity * parseFloat(prop(el, style, 'fill-opacity', null) ?? prop(el, style, 'opacity', null) ?? '1');
    return opacity >= 0.01 && painted(fillStr) ? 1 : 0;
  }
  if (tag === 'image') return hrefOf(el) ? 1 : 0;
  if (tag === 'use') return 0;
  if (!SHAPES.has(tag)) return -1;
  const d = tag === 'path' ? (el.getAttribute('d') || '') : shapePath(el, vbW, vbH);
  if (!d.trim()) return 0;
  const forceStrokeOnly = tag === 'line';
  const fillStr = forceStrokeOnly ? 'none' : (prop(el, style, 'fill', inherited) ?? 'black');
  const strokeStr = prop(el, style, 'stroke', inherited) ?? 'none';
  const fillOp = elemOpacity * parseFloat(prop(el, style, 'fill-opacity', inherited) ?? '1');
  const strkOp = elemOpacity * parseFloat(prop(el, style, 'stroke-opacity', inherited) ?? '1');
  const fillRgb = fillOp >= 0.01 && painted(fillStr);
  const strokeRgb = strkOp >= 0.01 && painted(strokeStr);
  if (!fillRgb && !strokeRgb) return 0;
  if (!parseSvgPath(d).length) return 0;
  return 1 + extraShadowPrims(svg, el, scale);
}

/**
 * Attach resolved clip stacks to IR prims in paint order. Throws if the clip
 * walk and the SVG walker disagree, so a missed clip cannot silently print.
 */
export function attachSvgClips(
  svg: SVGSVGElement,
  ir: VectorIr,
  computed?: (el: Element) => CSSStyleDeclaration,
): void {
  const view = readView(svg);
  const overflow = (computed?.(svg).overflow || svg.getAttribute('overflow') || 'hidden').trim().toLowerCase();
  const rootClips: ClipIr[] = overflow === 'visible' ? [] : [viewportClip(view)];
  const stacks: ClipIr[][] = [];

  const visit = (el: Element, t: Mat, inherited: Record<string, string> | null, clips: ClipIr[]): void => {
    const tag = tagName(el);
    if (SKIP.has(tag)) return;
    const et = applyElementTransform(el, t);
    let nextClips = clips;
    const clipId = urlId(paintValue(el, computed, 'clip-path'));
    if (clipId) nextClips = [...clips, resolveClipPath(svg, el, et, view, clipId)];

    if (tag === 'g' || tag === 'a' || tag === 'svg') {
      const style = parseStyleAttr(el);
      const inh: Record<string, string> = {};
      for (const name of ['fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'stroke-width'] as const) {
        const value = prop(el, style, name, inherited);
        if (value) inh[name] = value;
      }
      for (const child of Array.from(el.children)) visit(child, et, inh, nextClips);
      return;
    }

    const sxLen = Math.hypot(et.a, et.b);
    const syLen = Math.hypot(et.c, et.d);
    const scale = ((sxLen + syLen) / 2) * ((view.regX + view.regY) / 2);
    const count = leafPrimCount(svg, el, inherited, scale, view.vbW, view.vbH);
    if (count < 0) {
      for (const child of Array.from(el.children)) visit(child, t, inherited, nextClips);
      return;
    }
    for (let i = 0; i < count; i++) stacks.push(nextClips);
  };

  visit(svg, IDENTITY, null, rootClips);
  if (stacks.length !== ir.prims.length) {
    throw new Error(`Clip attachment lost sync with the SVG walker (${stacks.length} clips, ${ir.prims.length} objects).`);
  }
  ir.prims.forEach((prim, i) => {
    const clips = stacks[i];
    if (clips?.length) (prim as ClippedPrim).clips = clips;
  });
}

function strokeWidthOf(
  el: Element,
  inherited: Record<string, string> | null,
  view: View,
  et: Mat,
): number {
  const style = parseStyleAttr(el);
  const raw = parseFloat(prop(el, style, 'stroke-width', inherited) ?? '1');
  const width = Number.isFinite(raw) ? raw : 1;
  const nonScaling = (prop(el, style, 'vector-effect', inherited) || '') === 'non-scaling-stroke';
  const gAvg = (Math.hypot(et.a, et.b) + Math.hypot(et.c, et.d)) / 2;
  const rAvg = (view.regX + view.regY) / 2;
  return width * (nonScaling ? 1 : gAvg) * rAvg;
}

/**
 * The shared SVG walker clamps every stroke thinner than 1 device px up to 1.
 * Restore the true scaled width so a 0.5 outline stays 0.5 in the IR.
 * Shadow rings keep the widths the walker computed for the blur ramp.
 */
export function restoreSvgStrokeWidths(svg: SVGSVGElement, ir: VectorIr): void {
  const view = readView(svg);
  const widths: Array<number | null> = [];

  const visit = (el: Element, t: Mat, inherited: Record<string, string> | null): void => {
    const tag = tagName(el);
    if (SKIP.has(tag)) return;
    const et = applyElementTransform(el, t);

    if (tag === 'g' || tag === 'a' || tag === 'svg') {
      const style = parseStyleAttr(el);
      const inh: Record<string, string> = {};
      for (const name of ['fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'stroke-width', 'vector-effect'] as const) {
        const value = prop(el, style, name, inherited);
        if (value) inh[name] = value;
      }
      for (const child of Array.from(el.children)) visit(child, et, inh);
      return;
    }

    const sxLen = Math.hypot(et.a, et.b);
    const syLen = Math.hypot(et.c, et.d);
    const scale = ((sxLen + syLen) / 2) * ((view.regX + view.regY) / 2);
    const count = leafPrimCount(svg, el, inherited, scale, view.vbW, view.vbH);
    if (count < 0) {
      for (const child of Array.from(el.children)) visit(child, t, inherited);
      return;
    }
    if (count === 0) return;
    const shapeWidth = strokeWidthOf(el, inherited, view, et);
    for (let i = 0; i < count - 1; i++) widths.push(null);
    widths.push(shapeWidth);
  };

  visit(svg, IDENTITY, null);
  if (widths.length !== ir.prims.length) {
    throw new Error(`Stroke restoration lost sync with the SVG walker (${widths.length} widths, ${ir.prims.length} objects).`);
  }
  ir.prims.forEach((prim, i) => {
    const width = widths[i];
    if (width == null || prim.type !== 'path' || !prim.stroke) return;
    prim.stroke.width = width;
  });
}
