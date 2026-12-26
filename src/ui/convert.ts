// SPDX-License-Identifier: MPL-2.0
/**
 * SVG bytes from Penpot → Lolly vector IR → the requested output format.
 *
 * The heavy lifting is the web shell's svgDomToIr walk (reused verbatim from
 * the sibling lolly checkout): it flattens the SVG DOM into filled/stroked
 * path prims + raster escape-hatch images, and outlines every <text> run to
 * real paths via the HarfBuzz WASM text bridge. Fonts resolve through the
 * bridge's @font-face discovery — we inject Penpot's generateFontFaces CSS
 * into this document before walking, so Penpot's own fonts vectorise.
 */
import { svgDomToIr } from '@bridge/svg-ir.ts';
import { createTextAPI } from '@bridge/text.ts';
import { resolveVectorFont } from '@bridge/font-registry.ts';
import { parseFontFaceCss, parseFontFamilies, normaliseWeight } from '@lolly-tools/node-shell/font-faces';
import { emitEps } from '@engine/eps.ts';
import { emitDxf } from '@engine/dxf.ts';
import { emitEmf } from '@engine/emf.ts';
import type { VectorIr, VectorEmitOpts } from '@engine/emf.ts';
import type { HostV1 } from '@engine/bridge/host-v1.ts';
import { parseDimension, toCssLength } from '@engine/units.ts';
import { rgbToCmyk } from '@engine/color.ts';
import { sfntKind, woffToSfnt } from '@engine/font-convert.ts';
import type { PaletteSwatch } from '@engine/print-marks.ts';
import { emitPrintPdf, type PrintPdfOpts } from './pdf-emit.ts';
import { emitCmykTiff } from './tiff-emit.ts';
import { rasterizeSvg, type RasterFormat, type HdrOpts } from './raster.ts';
import { applyProtection, extractSvgPalette, type ProtectOpts } from './protect.ts';
import { Separator, type ColorMode, type Cmyk4, type InkLock } from './cmyk.ts';
import { attachSvgClips, prepareSvgMasks, restoreSvgStrokeWidths } from './svg-clips.ts';
import { parseSvgPath } from '@engine/svg-path.ts';
import { PDFDocument } from 'pdf-lib';

export type OutputFormat =
  | 'pdf'
  | 'pdf-screen'
  | 'svg'
  | 'eps'
  | 'emf'
  | 'dxf'
  | 'tiff'
  | RasterFormat; // 'png' | 'jpeg' | 'webp'

/** Colour-management settings shared by the print formats (pdf/eps/tiff). */
export interface ColorOpts {
  mode: ColorMode;
  /** Press condition declared in the CMYK output intent. */
  condition?: string;
  /** Measured brand ink values that override the device conversion. */
  inkLocks?: InkLock[];
  /** Destination ICC profile for a strictly conformant PDF/X-4 intent. */
  destProfile?: Uint8Array | null;
}

export interface ConvertOpts {
  format: OutputFormat;
  /** @font-face CSS from penpot.generateFontFaces (SVG/raster passthrough). */
  fontCss?: string;
  localFont?: { family: string; fullName: string; url: string; weightMin: number; weightMax: number; style: string };
  /** Physical output size (VectorEmitOpts semantics: value in `unit`). */
  width?: number;
  height?: number;
  unit?: string;
  dpi?: number;
  /** Print-PDF-only knobs (ignored elsewhere). */
  pdf?: Omit<PrintPdfOpts, 'title'>;
  /** Content protection (C2PA, imprint, authorship). */
  protect?: ProtectOpts;
  /** HDR PQ boost for png/jpeg. */
  hdr?: Omit<HdrOpts, 'targets'>;
  /** Colour mode + ink locks for pdf/eps/tiff. */
  color?: ColorOpts;
  title?: string;
}

/**
 * Frame colours → PaletteSwatch[] for the print colour bars (rgb + cmyk 0–1).
 * A colour with a measured ink lock contributes its real values, so the bar's
 * verification pair compares the naïve device conversion against what will
 * actually print rather than against another guess.
 */
function paletteSwatches(hexes: string[], locks: readonly InkLock[]): PaletteSwatch[] {
  const byHex = new Map(locks.map((l) => [(l.hex ?? '').toLowerCase(), l]));
  return hexes.map((hex) => {
    const n = parseInt(hex.slice(1), 16);
    const r = ((n >> 16) & 255) / 255;
    const g = ((n >> 8) & 255) / 255;
    const b = (n & 255) / 255;
    const lock = byHex.get(hex.toLowerCase());
    const cmyk: Cmyk4 =
      lock?.cmyk?.length === 4 ? (lock.cmyk.map((v) => v / 100) as Cmyk4) : rgbToCmyk(r, g, b);
    return {
      rgb: [r, g, b] as [number, number, number],
      cmyk,
      label: hex,
      ...(lock?.spot?.name ? { spotName: lock.spot.name } : {}),
    };
  });
}

export interface ConvertResult {
  bytes: Uint8Array;
  mime: string;
  ext: string;
  /** Text runs the walk could not outline (missing/CORS-blocked fonts). */
  warnings: string[];
}

const textApi = createTextAPI();
const shapeText = textApi.toPath.bind(textApi);
textApi.toPath = async (options) => {
  const result = await shapeText(options);
  if (result.notdef) {
    throw new Error('The selected font does not contain all required glyphs. Check the font and its character coverage.');
  }
  return result;
};

/** Warnings raised by the shared bridge code during the current conversion.
 *
 *  The IR walk reports things the reader genuinely needs to know — a filter it could
 *  not turn into a shadow, a font it could not outline — through `host.log`, and
 *  those used to go only to the browser console, which nobody has open. They are
 *  collected here and folded into the per-export warning line the UI already shows. */
let collected: string[] = [];

/** Minimal host: svg-ir only reaches for host.text and host.log. The contract's
 *  log is a FUNCTION (level, msg, ctx), not a console-like object. */
const host = {
  text: textApi,
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, ctx?: object) => {
    (console[level] ?? console.log)('[lolly-export]', msg, ctx ?? '');
    // Only warn/error: `info` is per-node bookkeeping and would bury the real thing.
    if (level === 'warn' || level === 'error') collected.push(msg);
  },
} as unknown as HostV1;

let fontStyleEl: HTMLStyleElement | null = null;

/** Make Penpot's @font-face rules discoverable by the bridge font registry. */
export function installFontCss(css: string): void {
  if (!fontStyleEl) {
    fontStyleEl = document.createElement('style');
    fontStyleEl.dataset.penpotFonts = '';
    document.head.appendChild(fontStyleEl);
  }
  if (fontStyleEl.textContent !== css) fontStyleEl.textContent = css;
}

const decodedWoff = new Map<string, string>();

/** Penpot can serve uploaded fonts as WOFF1, which the shared registry cannot read. */
export async function prepareVectorFontCss(css: string, localFont?: { family: string; url: string }): Promise<string> {
  if (localFont) {
    const kind = sfntKind(new Uint8Array(await (await fetch(localFont.url)).arrayBuffer()));
    if (kind !== 'ttf' && kind !== 'otf') throw new Error('The selected local file is not a TTF or OTF font.');
    let replaced = 0;
    css = css.replace(/@font-face\s*\{[^}]*\}/gi, (rule) => {
      const family = /font-family\s*:\s*([^;}]*)/i.exec(rule)?.[1]?.trim().replace(/^["']|["']$/g, '');
      if (family?.toLowerCase() !== localFont.family.toLowerCase()) return rule;
      if (!/\bsrc\s*:/i.test(rule)) return rule;
      replaced++;
      return rule.replace(/\bsrc\s*:[^;}]*/i, `src: url("${localFont.url}")`);
    });
    if (replaced > 1) {
      throw new Error(`The local font must match at most one font face in Penpot; found ${replaced} for ${localFont.family}.`);
    }
  }
  const pattern = /url\(\s*(["']?)([^)"']+)\1\s*\)\s*format\(\s*["']woff["']\s*\)/gi;
  const matches = [...css.matchAll(pattern)];
  for (const match of matches) {
    const source = match[2]!;
    if (decodedWoff.has(source)) continue;
    let response: Response;
    try {
      response = await fetch(source);
    } catch {
      throw new Error('Could not load a font from Penpot. Select the matching TTF or OTF file and try again.');
    }
    if (!response.ok) throw new Error(`Could not load a WOFF font from Penpot (HTTP ${response.status}).`);
    try {
      const sfnt = woffToSfnt(new Uint8Array(await response.arrayBuffer()));
      decodedWoff.set(source, URL.createObjectURL(new Blob([sfnt as BlobPart], { type: 'font/ttf' })));
    } catch {
      throw new Error('Could not decode a WOFF font from Penpot. Check that the font file is valid.');
    }
  }
  return css.replace(pattern, (_match, _quote: string, source: string) => `url("${decodedWoff.get(source)}")`);
}

const inlinedFontCache = new Map<string, string>();

/**
 * Rewrite every url() in @font-face CSS to a data: URI so the CSS keeps
 * working inside an <img>-loaded SVG (which cannot fetch external resources).
 * A URL that fails to fetch (CORS) stays as-is.
 */
export async function inlineFontCss(css: string): Promise<string> {
  const urls = [...new Set([...css.matchAll(/url\(\s*(["']?)([^)"']+)\1\s*\)/g)].map((m) => m[2]!))]
    .filter((u) => !u.startsWith('data:'));
  await Promise.all(
    urls.map(async (u) => {
      if (inlinedFontCache.has(u)) return;
      try {
        const res = await fetch(u, { mode: 'cors' });
        if (!res.ok) return;
        const blob = await res.blob();
        const dataUri = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result as string);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
        inlinedFontCache.set(u, dataUri);
      } catch {
        /* keep the original URL */
      }
    }),
  );
  return css.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/g, (whole, _q: string, u: string) => {
    const inlined = inlinedFontCache.get(u);
    return inlined ? `url(${inlined})` : whole;
  });
}

/** Embed a <style> block right after the opening <svg …> tag. */
function injectSvgStyle(svgText: string, css: string): string {
  if (!css.trim()) return svgText;
  return svgText.replace(/(<svg[^>]*>)/, `$1<style>${css.replace(/<\/style/gi, '')}</style>`);
}

/** Force physical width/height attributes onto the root <svg>. */
function setSvgSize(svgText: string, wAttr: string, hAttr: string): string {
  return svgText.replace(/(<svg[^>]*?)(\s*>)/, (_m, open: string, close: string) => {
    const cleaned = open.replace(/\s(width|height)="[^"]*"/g, '');
    return `${cleaned} width="${wAttr}" height="${hAttr}"${close}`;
  });
}

/** Pixel size of an SVG document from width/height attrs or the viewBox. */
function svgPxSize(svgText: string): { w: number; h: number } {
  const open = /<svg[^>]*>/.exec(svgText)?.[0] ?? '';
  const attr = (name: string): number => {
    const m = new RegExp(`\\s${name}="([0-9.]+)(px)?"`).exec(open);
    return m ? parseFloat(m[1]!) : NaN;
  };
  let w = attr('width');
  let h = attr('height');
  if (!(w > 0 && h > 0)) {
    const vb = /viewBox="([\d.\s,-]+)"/.exec(open)?.[1]?.trim().split(/[\s,]+/).map(Number);
    if (vb?.length === 4) [, , w, h] = vb as [number, number, number, number];
  }
  return { w: w > 0 ? w : 1024, h: h > 0 ? h : 1024 };
}

/** Parse + mount the SVG off-screen so viewBox/getComputedStyle behave. */
function mountSvg(svgText: string): { svg: SVGSVGElement; dispose: () => void } {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) throw new Error(`Penpot returned unparseable SVG: ${parseError.textContent?.slice(0, 120)}`);
  const svg = document.importNode(doc.documentElement, true) as unknown as SVGSVGElement;
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none;';
  holder.appendChild(svg);
  document.body.appendChild(holder);
  return { svg, dispose: () => holder.remove() };
}

/** The shared walker skips a path whose `d` fails to parse, which prints a blank board. */
function assertPaintedPathsParse(svg: SVGSVGElement): void {
  for (const el of Array.from(svg.querySelectorAll('path'))) {
    const d = el.getAttribute('d') || '';
    if (!/[LlHhVvCcSsQqTtAa]/.test(d)) continue;
    if (!parseSvgPath(d).length) {
      throw new Error(`An SVG path could not be parsed for vector export (${d.length} characters).`);
    }
  }
}

/** Expand Penpot's rectangular inside strokes, which the shared SVG walker skips. */
function expandInsideStrokeUses(svg: SVGSVGElement): void {
  const href = (el: Element): string => el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
  const find = (ref: string): Element | null => ref.startsWith('#') ? svg.querySelector(`#${CSS.escape(ref.slice(1))}`) : null;
  for (const use of Array.from(svg.querySelectorAll('use'))) {
    if (use.closest('defs, clipPath, mask, symbol')) continue;
    const ref = href(use);
    const rect = find(ref);
    const clipRef = /^url\(\s*['"]?(#[^'"\s)]+)['"]?\s*\)$/.exec(use.getAttribute('clip-path') || '')?.[1];
    const clip = clipRef ? find(clipRef) : null;
    const clipUse = clip?.children.length === 1 ? clip.firstElementChild : null;
    const allowed = Array.from(use.attributes).every((a) => ['href', 'xlink:href', 'clip-path'].includes(a.name));
    if (!allowed || rect?.localName !== 'rect' || clip?.localName !== 'clipPath'
      || !Array.from(clip.attributes).every((a) => a.name === 'id' || (a.name === 'clipPathUnits' && a.value === 'userSpaceOnUse'))
      || clipUse?.localName !== 'use' || clipUse.attributes.length !== 1 || href(clipUse) !== ref) {
      throw new Error('This SVG contains a referenced element that cannot be exported without loss.');
    }
    const shape = rect as SVGRectElement;
    const rectAttributes = new Set(['id', 'x', 'y', 'width', 'height', 'rx', 'ry', 'style', 'fill', 'stroke', 'stroke-width', 'stroke-opacity', 'opacity']);
    const rectStyles = new Set(['fill', 'stroke', 'stroke-width', 'stroke-opacity', 'opacity']);
    if (!Array.from(shape.attributes).every((a) => rectAttributes.has(a.name))
      || !Array.from(shape.style).every((name) => rectStyles.has(name))) {
      throw new Error('This SVG contains an inside stroke that cannot be exported without loss.');
    }
    const num = (name: string): number => Number(shape.getAttribute(name) || '0');
    const x = num('x'), y = num('y'), width = num('width'), height = num('height');
    const stroke = Number(shape.style.strokeWidth || shape.getAttribute('stroke-width') || '1');
    const fill = shape.style.fill || shape.getAttribute('fill') || 'black';
    if (![x, y, width, height, stroke].every(Number.isFinite) || stroke <= 0 || width <= stroke || height <= stroke
      || num('rx') !== 0 || num('ry') !== 0 || fill !== 'none') {
      throw new Error('This SVG contains an inside stroke that cannot be exported without loss.');
    }
    const half = stroke / 2;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${x} ${y}H${x + width}V${y + height}H${x}Z M${x + half} ${y + half}H${x + width - half}V${y + height - half}H${x + half}Z`);
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('fill', shape.style.stroke || shape.getAttribute('stroke') || 'none');
    path.setAttribute('stroke', 'none');
    path.setAttribute('fill-opacity', shape.style.strokeOpacity || shape.getAttribute('stroke-opacity') || '1');
    path.setAttribute('opacity', shape.style.opacity || shape.getAttribute('opacity') || '1');
    use.replaceWith(path);
  }
}

export async function svgToIr(svgText: string, label: string, localFont?: ConvertOpts['localFont'], fontCss = ''): Promise<{ ir: VectorIr; warnings: string[] }> {
  const warnings: string[] = [];
  collected = [];
  const { svg, dispose } = mountSvg(svgText);
  try {
    expandInsideStrokeUses(svg);
    await prepareSvgMasks(svg, fontCss);
    assertPaintedPathsParse(svg);
    const face = localFont && parseFontFaceCss(fontCss, document.baseURI).find((f) => f.family.toLowerCase() === localFont.family.toLowerCase());
    const walk = (root: SVGSVGElement) =>
      svgDomToIr(root, {
        host,
        textMode: 'outline',
        resolveFont: async (style, text) => {
          const firstFamily = parseFontFamilies(style.fontFamily)[0]?.toLowerCase();
          if (localFont && [localFont.family, localFont.fullName].some((name) => name && name.toLowerCase() === firstFamily)) {
            const weight = normaliseWeight(style.fontWeight || '400');
            const slant = style.fontStyle || 'normal';
            const numericWeight = Number(weight);
            if (!face || normaliseWeight(face.weight) !== weight || face.style !== slant
              || localFont.style !== slant || !Number.isFinite(numericWeight)
              || numericWeight < localFont.weightMin || numericWeight > localFont.weightMax) {
              throw new Error(`The local font does not match the requested ${localFont.family} weight ${weight} and style ${slant}.`);
            }
            return { url: localFont.url, ...(localFont.weightMin !== localFont.weightMax ? { variations: [`wght=${numericWeight}`] } : {}) };
          }
          const font = await resolveVectorFont(style, text);
          const requestedWeight = Number(normaliseWeight(style.fontWeight || '400'));
          const weights = font?.face?.weight.split(/\s+/).map(Number) ?? [];
          const faceMismatch = font?.face && (
            font.face.family.toLowerCase() !== firstFamily
            || font.face.style !== (style.fontStyle || 'normal')
            || !Number.isFinite(requestedWeight)
            || !weights.every(Number.isFinite)
            || requestedWeight < weights[0]! || requestedWeight > weights[weights.length - 1]!
          );
          if (font?.reportWhy || font?.standIn || faceMismatch) {
            throw new Error(`The requested font ${style.fontFamily || '(inherited)'} could not be used. Check that the font and its glyphs are available in Penpot.`);
          }
          return font;
        },
        getComputedStyle: (el: Element) => window.getComputedStyle(el),
        label,
      });
    const ir = await walk(svg);
    attachSvgClips(svg, ir, (el: Element) => window.getComputedStyle(el));
    restoreSvgStrokeWidths(svg, ir);
    return { ir, warnings };
  } finally {
    dispose();
    // In a `finally` so both return paths get them, and safe there because the
    // returned object holds a REFERENCE to this array — the pushes land before the
    // caller sees it.
    //
    // Deduped: one unconvertible filter referenced by twenty shapes is one problem,
    // and twenty copies of the same sentence is not a status line.
    for (const m of new Set(collected)) {
      const sentence = /[.!]$/.test(m) ? m : `${m}.`;
      warnings.push(sentence.charAt(0).toUpperCase() + sentence.slice(1));
    }
    collected = [];
  }
}

export async function convert(svgText: string, opts: ConvertOpts): Promise<ConvertResult> {
  const emitOpts: VectorEmitOpts = {
    width: opts.width,
    height: opts.height,
    unit: opts.unit,
    dpi: opts.dpi,
  };

  const result = await render(svgText, opts, emitOpts);
  // Content protection runs on the finished bytes for every format that can
  // carry it (svg/png/jpg/webp/pdf); the imprint watermark already happened at
  // the canvas stage inside rasterizeSvg.
  if (opts.protect) {
    result.bytes = await applyProtection(result.bytes, result.ext, { ...opts.protect, title: opts.title }, result.warnings);
  }
  return result;
}

/** Assemble selected boards in order; an error on any page aborts the export. */
export async function exportMultipage(
  pages: AsyncIterable<{ svgText: string; fontCss: string; name: string }>,
  opts: ConvertOpts,
): Promise<ConvertResult> {
  if (opts.format !== 'pdf') throw new Error('Multi-page export requires Print PDF.');
  if (opts.pdf?.pdfx) throw new Error('Multi-page PDF/X export is not yet supported. Turn off PDF/X-4 to export.');
  let document: PDFDocument | null = null;
  const warnings: string[] = [];
  let count = 0;
  for await (const page of pages) {
    try {
      installFontCss(await prepareVectorFontCss(page.fontCss, opts.localFont));
      const result = await convert(page.svgText, { ...opts, fontCss: page.fontCss, title: page.name, protect: undefined });
      if (result.warnings.length) throw new Error(result.warnings.join(' '));
      const source = await PDFDocument.load(result.bytes, { updateMetadata: false });
      if (!document) {
        document = source;
      } else {
        const [copy] = await document.copyPages(source, [0]);
        if (!copy) throw new Error('The exported PDF did not contain a page.');
        document.addPage(copy);
      }
      warnings.push(...result.warnings);
      count++;
    } catch (e) {
      throw new Error(`Could not export page ${count + 1} (${page.name}): ${String((e as Error)?.message ?? e)}`);
    }
  }
  if (!count || !document) throw new Error('Select at least one board for PDF export.');
  let bytes = await document.save({ useObjectStreams: false });
  if (opts.protect) bytes = await applyProtection(bytes, 'pdf', { ...opts.protect, title: opts.title }, warnings);
  return { bytes, mime: 'application/pdf', ext: 'pdf', warnings: [...new Set(warnings)] };
}

async function render(svgText: string, opts: ConvertOpts, emitOpts: VectorEmitOpts): Promise<ConvertResult> {
  // SVG and raster don't go through the vector-IR walk at all: they use
  // Penpot's own SVG, with the @font-face CSS inlined as data: URIs so text
  // keeps its real font even inside an <img>-loaded SVG (which cannot fetch
  // external resources).
  if (opts.format === 'svg' || opts.format === 'png' || opts.format === 'jpeg' || opts.format === 'webp') {
    const css = await inlineFontCss(opts.fontCss ?? '');
    const withFonts = injectSvgStyle(svgText, css);
    const { w: irW, h: irH } = svgPxSize(svgText);

    if (opts.format === 'svg') {
      let out = withFonts;
      if (opts.width != null && opts.height != null && opts.unit && opts.unit !== 'px') {
        const w = parseDimension(String(opts.width), opts.unit);
        const h = parseDimension(String(opts.height), opts.unit);
        if (w && h) out = setSvgSize(out, toCssLength(w), toCssLength(h));
      }
      return { bytes: new TextEncoder().encode(out), mime: 'image/svg+xml', ext: 'svg', warnings: [] };
    }

    const hdr: HdrOpts | undefined = opts.hdr?.enabled
      ? { ...opts.hdr, targets: extractSvgPalette(svgText) }
      : undefined;
    const { bytes, warnings } = await rasterizeSvg(
      withFonts, irW, irH, opts.format, emitOpts, hdr, opts.protect?.imprint ?? false,
    );
    return { bytes, warnings, ...RASTER_META[opts.format] };
  }

  // CMYK TIFF is a raster, but a print one: it takes the colour pipeline rather
  // than the screen-raster path above.
  if (opts.format === 'tiff') {
    const css = await inlineFontCss(opts.fontCss ?? '');
    const withFonts = injectSvgStyle(svgText, css);
    const { w: irW, h: irH } = svgPxSize(svgText);
    const locks = opts.color?.inkLocks ?? [];
    const sep = new Separator(opts.color?.mode ?? 'cmyk', locks);
    const { bytes, warnings } = await emitCmykTiff(withFonts, irW, irH, emitOpts, sep, {
      condition: opts.color?.condition,
      title: opts.title,
    });
    return { bytes, mime: 'image/tiff', ext: 'tif', warnings };
  }

  const label = opts.format === 'pdf-screen' ? 'PDF' : opts.format.toUpperCase();
  const { ir, warnings } = await svgToIr(svgText, label, opts.localFont, opts.fontCss);
  const locks = opts.color?.inkLocks ?? [];

  switch (opts.format) {
    case 'eps': {
      // The engine's EPS emitter already speaks setcmykcolor and takes a brand
      // palette keyed exactly like ours — one map serves PDF, EPS and TIFF.
      const sep = new Separator(opts.color?.mode ?? 'rgb', locks);
      const text = emitEps(ir, {
        ...emitOpts,
        cmyk: sep.cmyk,
        ...(sep.cmyk ? { cmykPalette: sep.paletteMap } : {}),
      });
      return { bytes: new TextEncoder().encode(text), mime: 'application/postscript', ext: 'eps', warnings };
    }
    case 'dxf': {
      const { text, droppedImages } = emitDxf(ir, emitOpts);
      if (droppedImages > 0) warnings.push(`DXF has no raster support — ${droppedImages} image(s) dropped.`);
      return { bytes: new TextEncoder().encode(text), mime: 'application/dxf', ext: 'dxf', warnings };
    }
    case 'emf': {
      const bytes = emitEmf(ir, emitOpts);
      return { bytes, mime: 'image/emf', ext: 'emf', warnings };
    }
    case 'pdf': {
      // Frame colours ride into the colour bars as brand swatch pairs.
      const palette = paletteSwatches(extractSvgPalette(svgText), locks);
      if ((opts.color?.mode ?? 'rgb') === 'cmyk' && !opts.color?.destProfile) {
        throw new Error('Print PDF CMYK export requires an ICC output profile.');
      }
      const bytes = await emitPrintPdf(ir, {
        ...(opts.pdf ?? {}),
        palette,
        title: opts.title,
        color: opts.color?.mode ?? 'rgb',
        condition: opts.color?.condition,
        inkLocks: locks,
        destProfile: opts.color?.destProfile ?? null,
        warn: (m) => warnings.push(m),
        ...emitOpts,
      });
      return { bytes, mime: 'application/pdf', ext: 'pdf', warnings };
    }
    case 'pdf-screen': {
      // Screen PDF: page = artwork, no bleed/marks/PDF-X — for sharing.
      const bytes = await emitPrintPdf(ir, { title: opts.title, ...emitOpts });
      return { bytes, mime: 'application/pdf', ext: 'pdf', warnings };
    }
  }
}

const RASTER_META: Record<RasterFormat, { mime: string; ext: string }> = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
};
