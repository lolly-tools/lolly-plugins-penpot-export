// SPDX-License-Identifier: MPL-2.0
/**
 * Vector IR → print-grade PDF, written byte-by-byte (no jsPDF/pdf-lib — the
 * IR is only M/L/C paths, solid fills/strokes, and opaque RGB images, so a
 * few hundred lines of real PDF beats a dependency).
 *
 * Print geometry (bleed box, crop/registration marks, colour bars) comes from
 * the engine's computePrintGeometry, PDF/X-4 metadata (XMP packet + sRGB
 * OutputIntent with embedded ICC) from the engine's pdfx module. Artwork maps
 * onto the trim box by default; when the frame already includes bleed, it maps
 * to the full page and the trim box is inset instead.
 *
 * PDF/X-4 conformance note: with `pdfx` on we claim GTS_PDFXVersion — honest
 * here because every glyph is already outlined (no fonts to embed) and the
 * sRGB OutputIntent embeds its ICC profile. Provenance labels use unembedded
 * Helvetica, so with `pdfx` on the label primitive is skipped.
 */
import type { VectorIr, VectorEmitOpts } from '@engine/emf.ts';
import {
  computePrintGeometry,
  PRINT_MARK_DEFAULTS,
  type PrintMarksFlags,
  type PrintGeometry,
  type PaletteSwatch,
} from '@engine/print-marks.ts';
import { buildPdfXXmp, makeDocumentId, pdfxOutputIntentSpec, pdfxProfileEligibility } from '@engine/pdfx.ts';
import { parseDimension, toPoints, CSS_DPI } from '@engine/units.ts';
import { srgbIccProfile } from '@engine/color.ts';
import { parseIccProfile, type IccProfile } from '@engine/icc.ts';
import { iccSeparation, separationLattice, DEVICE_SEPARATION, type CmykSeparation } from '@engine/cmyk-separation.ts';
import { deflateBytes } from '@bridge/export-image-meta.ts';
import { Separator, REGISTRATION, BLACK_ONLY, DEFAULT_CONDITION, type Cmyk4, type ColorMode, type InkLock } from './cmyk.ts';
import { computeInsideBleedGeometry } from './inside-bleed.ts';
import type { ClipIr, ClippedPrim } from './svg-clips.ts';
import type { SubPath } from '@engine/svg-path.ts';

const profileCache = new WeakMap<Uint8Array, { profile: IccProfile; separation: CmykSeparation }>();
const latticeCache = new WeakMap<CmykSeparation, ReturnType<typeof separationLattice>>();
const compressedProfileCache = new WeakMap<Uint8Array, Promise<Uint8Array>>();

function compressedProfile(bytes: Uint8Array): Promise<Uint8Array> {
  let pending = compressedProfileCache.get(bytes);
  if (!pending) {
    pending = deflateBytes(bytes).catch((error) => { compressedProfileCache.delete(bytes); throw error; });
    compressedProfileCache.set(bytes, pending);
  }
  return pending;
}

function prepareProfile(bytes: Uint8Array): { profile: IccProfile; separation: CmykSeparation } {
  const cached = profileCache.get(bytes);
  if (cached) return cached;
  const profile = parseIccProfile(bytes);
  const separation = profile ? iccSeparation(profile) : null;
  if (!profile || !separation) throw new Error('The selected ICC profile cannot convert colours to CMYK. Choose a valid CMYK output profile.');
  const prepared = { profile, separation };
  profileCache.set(bytes, prepared);
  return prepared;
}

export interface PrintPdfOpts extends VectorEmitOpts {
  /** Bleed as a dimension string ('3mm') or points; 0/undefined = none. */
  bleed?: string | number;
  /** The frame includes its bleed; keep its full size and inset the trim. */
  bleedInside?: boolean;
  marks?: PrintMarksFlags;
  /** Frame colours shown as swatch pairs in the colour bar. */
  palette?: PaletteSwatch[];
  /** Claim PDF/X-4 (skips the Helvetica provenance label). */
  pdfx?: boolean;
  title?: string;
  /** 'cmyk' emits DeviceCMYK/Separation ink operators instead of DeviceRGB. */
  color?: ColorMode;
  /** Press condition declared in the CMYK OutputIntent (see cmyk.ts). */
  condition?: string;
  /** Measured brand ink values that override the device conversion. */
  inkLocks?: InkLock[];
  /**
   * A destination ICC profile for the CMYK OutputIntent. Without one the intent
   * is registry-name-only, which is NOT strictly PDF/X-4 conformant — so the
   * conformance claim is dropped rather than faked. The panel can load the
   * bundled approximate FOGRA39 example or a printer ICC supplied by the user.
   */
  destProfile?: Uint8Array | null;
  /** Collects honesty notes (dropped X-4 claim, etc.) for the UI. */
  warn?: (message: string) => void;
}

// Circle → 4 cubic Béziers.
const KAPPA = 0.5522847498307936;

const n = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

const esc = (s: string): string => s.replace(/[\\()]/g, (c) => `\\${c}`);

const latin1 = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** PDF text string: PDFDocEncoding literal when ASCII, otherwise UTF-16BE hex. */
function pdfTextString(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return `(${esc(value)})`;
  let hex = 'FEFF';
  for (let i = 0; i < value.length; i++) {
    hex += value.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

/** Incremental PDF writer: objects appended in order, xref built at the end. */
class PdfWriter {
  private parts: Uint8Array[] = [];
  private length = 0;
  private offsets: number[] = [0]; // object number → byte offset (0 unused)

  push(bytes: Uint8Array | string): void {
    const b = typeof bytes === 'string' ? latin1(bytes) : bytes;
    this.parts.push(b);
    this.length += b.length;
  }

  /** Reserve the next object number without writing it yet. */
  reserve(): number {
    this.offsets.push(-1);
    return this.offsets.length - 1;
  }

  beginObj(num?: number): number {
    const id = num ?? this.reserve();
    this.offsets[id] = this.length;
    this.push(`${id} 0 obj\n`);
    return id;
  }

  endObj(): void {
    this.push('\nendobj\n');
  }

  /** Write a complete stream object; body is raw (already encoded) bytes. */
  streamObj(dict: string, body: Uint8Array, num?: number): number {
    const id = this.beginObj(num);
    this.push(`<< ${dict} /Length ${body.length} >>\nstream\n`);
    this.push(body);
    this.push('\nendstream');
    this.endObj();
    return id;
  }

  finish(rootRef: number, infoRef: number | null, docId: string): Uint8Array {
    const count = this.offsets.length;
    const xrefAt = this.length;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let i = 1; i < count; i++) {
      xref += `${String(this.offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    const hexId = docId.replace(/^uuid:/, '').replace(/-/g, '');
    xref +=
      `trailer\n<< /Size ${count} /Root ${rootRef} 0 R${infoRef ? ` /Info ${infoRef} 0 R` : ''} ` +
      `/ID [<${hexId}> <${hexId}>] >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    this.push(xref);
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

function bleedPoints(bleed: string | number | undefined): number {
  if (bleed == null) return 0;
  if (typeof bleed === 'number') return Math.max(0, bleed);
  const dim = parseDimension(bleed, 'mm');
  return dim ? toPoints(dim) : 0;
}

/** Trim size in points from the emit opts, falling back to CSS px at 96dpi. */
function trimSize(ir: VectorIr, opts: PrintPdfOpts): { w: number; h: number } {
  // Stringify before parsing: parseDimension treats bare numbers as px and
  // only applies defaultUnit to strings.
  const w = parseDimension(String(opts.width ?? ir.width), opts.unit ?? 'px');
  const h = parseDimension(String(opts.height ?? ir.height), opts.unit ?? 'px');
  if (w && h) return { w: toPoints(w), h: toPoints(h) };
  return { w: (ir.width * 72) / CSS_DPI, h: (ir.height * 72) / CSS_DPI };
}

// ─── content-stream builders (PDF coords: y-up; geometry: y-down) ────────────

/** Contain-fit of the IR into the trim box: uniform scale, centred. A size
 *  whose aspect drifts from the board's can letterbox, but never crop. */
interface ArtFit {
  s: number;
  ox: number;
  oy: number;
}

function artFit(geo: PrintGeometry, ir: VectorIr, bleedInside = false): ArtFit {
  const trim = bleedInside ? geo.artwork : geo.boxes.trim;
  const s = Math.min(trim.w / ir.width, trim.h / ir.height);
  return {
    s,
    ox: trim.x + (trim.w - ir.width * s) / 2,
    oy: trim.y + (trim.h - ir.height * s) / 2,
  };
}

// ─── colour operators ────────────────────────────────────────────────────────
//
// One place decides RGB vs ink for every primitive. `fill` writes the
// non-stroking operator (rg / k / scn), `stroke` the stroking one (RG / K /
// SCN) — PDF keeps the two colour slots entirely separate.

/** A DeviceCMYK ink operator from resolved 0–1 values. */
const inkOp = (c: Cmyk4, stroking: boolean): string =>
  `${n(c[0])} ${n(c[1])} ${n(c[2])} ${n(c[3])} ${stroking ? 'K' : 'k'}\n`;

/** Paint an 8-bit RGB triple in whichever space this export is emitting. */
function colorOp(sep: Separator, r: number, g: number, b: number, stroking: boolean): string {
  if (!sep.cmyk) {
    const op = stroking ? 'RG' : 'rg';
    return `${n(r / 255)} ${n(g / 255)} ${n(b / 255)} ${op}\n`;
  }
  const ink = sep.resolve(r / 255, g / 255, b / 255);
  if (ink.spot) {
    // A spot plate is its own colourspace painted at full tint. The /CSn name is
    // assigned up front so it can be written here, before the colourspace object
    // exists — emitPrintPdf materialises only the ones this stream referenced.
    const cs = sep.spotResource(ink.spot)!;
    return stroking ? `/${cs} CS 1 SCN\n` : `/${cs} cs 1 scn\n`;
  }
  return inkOp(ink.cmyk, stroking);
}

/** Paint an already-resolved ink, or its RGB stand-in outside CMYK mode. */
function markColorOp(sep: Separator, ink: Cmyk4, rgb: [number, number, number], stroking: boolean): string {
  if (sep.cmyk) return inkOp(ink, stroking);
  const op = stroking ? 'RG' : 'rg';
  return `${n(rgb[0])} ${n(rgb[1])} ${n(rgb[2])} ${op}\n`;
}

function pathGeometry(subpaths: SubPath[], fit: ArtFit, flip: (y: number) => number): string {
  const { s, ox, oy } = fit;
  const tx = (x: number): number => ox + x * s;
  const ty = (y: number): number => flip(oy + y * s);
  let ops = '';
  for (const sub of subpaths) {
    for (const seg of sub.segments) {
      if (seg.op === 'M') ops += `${n(tx(seg.x))} ${n(ty(seg.y))} m\n`;
      else if (seg.op === 'L') ops += `${n(tx(seg.x))} ${n(ty(seg.y))} l\n`;
      else ops += `${n(tx(seg.x1))} ${n(ty(seg.y1))} ${n(tx(seg.x2))} ${n(ty(seg.y2))} ${n(tx(seg.x))} ${n(ty(seg.y))} c\n`;
    }
    if (sub.closed) ops += 'h\n';
  }
  return ops;
}

function clipOpen(clips: ClipIr[] | undefined, fit: ArtFit, flip: (y: number) => number): string {
  if (!clips?.length) return '';
  let ops = '';
  for (const clip of clips) {
    ops += `q\n${pathGeometry(clip.subpaths, fit, flip)}${clip.fillRule === 'evenodd' ? 'W* n\n' : 'W n\n'}`;
  }
  return ops;
}

function clipClose(clips: ClipIr[] | undefined): string {
  return clips?.length ? 'Q\n'.repeat(clips.length) : '';
}

function pathOps(prim: Extract<VectorIr['prims'][number], { type: 'path' }>, fit: ArtFit, flip: (y: number) => number, sep: Separator): string {
  const { s } = fit;
  let ops = '';
  if (prim.fill) ops += colorOp(sep, prim.fill.r, prim.fill.g, prim.fill.b, false);
  if (prim.stroke) {
    ops += colorOp(sep, prim.stroke.r, prim.stroke.g, prim.stroke.b, true);
    ops += `${n(Math.max(prim.stroke.width * s, 0))} w\n`;
  }
  ops += pathGeometry(prim.subpaths, fit, flip);
  const star = prim.fillRule === 'evenodd' ? '*' : '';
  if (prim.fill && prim.stroke) ops += `B${star}\n`;
  else if (prim.fill) ops += `f${star}\n`;
  else if (prim.stroke) ops += 'S\n';
  else ops += 'n\n';
  return ops;
}

/** True when every painted colour is black-only after separation. */
function artworkIsBlackOnly(ir: VectorIr, sep: Separator): boolean {
  if (!sep.cmyk) return false;
  const kOnly = (r: number, g: number, b: number): boolean => {
    const ink = sep.resolve(r / 255, g / 255, b / 255);
    return !ink.spot && ink.cmyk[0] < 0.001 && ink.cmyk[1] < 0.001 && ink.cmyk[2] < 0.001;
  };
  for (const prim of ir.prims) {
    if (prim.type === 'path') {
      if (prim.fill && !kOnly(prim.fill.r, prim.fill.g, prim.fill.b)) return false;
      if (prim.stroke && !kOnly(prim.stroke.r, prim.stroke.g, prim.stroke.b)) return false;
    } else if (prim.type === 'image') {
      for (let i = 0; i < prim.rgb.length; i += 3) {
        if (!kOnly(prim.rgb[i]!, prim.rgb[i + 1]!, prim.rgb[i + 2]!)) return false;
      }
    }
  }
  return true;
}

function markOps(geo: PrintGeometry, flip: (y: number) => number, withLabels: boolean, sep: Separator, blackOnlyMarks = false): string {
  let ops = '';
  const sw = n(geo.strokeWeight);
  // Crop, bleed and registration marks print in registration ink — all four
  // plates at full strength, so every separation carries them and the pressman
  // can align them. In RGB mode that's only expressible as black, which is the
  // stand-in this format has always used. A black-only document can keep the
  // crop ticks on the K plate instead of dumping C+M+Y onto a mono job.
  const regOp = markColorOp(sep, REGISTRATION, [0, 0, 0], true);
  const cropOp = blackOnlyMarks ? markColorOp(sep, BLACK_ONLY, [0, 0, 0], true) : regOp;
  // Rules and provenance text stay K-only: a hairline that prints 4-colour is a
  // registration problem, not a feature.
  const kOp = markColorOp(sep, BLACK_ONLY, [0, 0, 0], true);
  const kFill = markColorOp(sep, BLACK_ONLY, [0, 0, 0], false);
  for (const line of geo.primitives.lines) {
    ops += `${cropOp}${sw} w\n${n(line.x1)} ${n(flip(line.y1))} m ${n(line.x2)} ${n(flip(line.y2))} l S\n`;
  }
  for (const c of geo.primitives.circles) {
    const { cx, r } = c;
    const cy = flip(c.cy);
    const k = r * KAPPA;
    ops += `${regOp}${sw} w\n`;
    ops += `${n(cx + r)} ${n(cy)} m\n`;
    ops += `${n(cx + r)} ${n(cy + k)} ${n(cx + k)} ${n(cy + r)} ${n(cx)} ${n(cy + r)} c\n`;
    ops += `${n(cx - k)} ${n(cy + r)} ${n(cx - r)} ${n(cy + k)} ${n(cx - r)} ${n(cy)} c\n`;
    ops += `${n(cx - r)} ${n(cy - k)} ${n(cx - k)} ${n(cy - r)} ${n(cx)} ${n(cy - r)} c\n`;
    ops += `${n(cx + k)} ${n(cy - r)} ${n(cx + r)} ${n(cy - k)} ${n(cx + r)} ${n(cy)} c\nS\n`;
    // crosshair
    const cr = c.r + (PRINT_MARK_DEFAULTS.regCrossPt - PRINT_MARK_DEFAULTS.regRadiusPt);
    ops += `${n(cx - cr)} ${n(cy)} m ${n(cx + cr)} ${n(cy)} l S\n`;
    ops += `${n(cx)} ${n(cy - cr)} m ${n(cx)} ${n(cy + cr)} l S\n`;
  }
  for (const cell of geo.primitives.bars) {
    // RgbTriple here is 0–1 (cmykToRgbApprox for the ink cells), not 0–255.
    const [r, g, b] = cell.rgb;
    // In CMYK the bar becomes a real verification strip: the 'rgb' half of each
    // pair shows what the selected separation of the screen colour produces,
    // the 'cmyk' half the locked ink. Side by side on press, that's exactly the
    // comparison a printer wants to eyeball.
    const ink: Cmyk4 = cell.ink === 'rgb' ? sep.separation.separate(r, g, b) : (cell.cmyk as Cmyk4);
    ops += markColorOp(sep, ink, [r, g, b], false);
    ops += `${n(cell.x)} ${n(flip(cell.y + cell.h))} ${n(cell.w)} ${n(cell.h)} re f\n`;
    ops += `${kOp}${sw} w ${n(cell.x)} ${n(flip(cell.y + cell.h))} ${n(cell.w)} ${n(cell.h)} re S\n`;
  }
  if (withLabels) {
    for (const label of geo.primitives.labels) {
      const text = 'Made with Lolly + Penpot';
      const x = n(label.x);
      const y = n(flip(label.y));
      const rot = label.rotation;
      const cosr = n(Math.cos((rot * Math.PI) / 180));
      const sinr = n(Math.sin((-rot * Math.PI) / 180));
      const nsinr = n(-Math.sin((-rot * Math.PI) / 180));
      ops += `BT /F1 ${n(label.size)} Tf ${kFill}${cosr} ${sinr} ${nsinr} ${cosr} ${x} ${y} Tm (${esc(text)}) Tj ET\n`;
    }
  }
  return ops;
}

/**
 * The engine stops the colour-bar row at the page centre when a registration
 * target sits there, so small pages fit only a pair or two of brand swatches.
 * Continue any truncated pairs on the RIGHT of the centre mark — same band,
 * same metrics — so every frame colour that physically fits gets a cell.
 */
function continueBrandPairs(geo: PrintGeometry, palette: PaletteSwatch[], registration: boolean, pageW: number): void {
  const bars = geo.primitives.bars;
  const placed = bars.filter((b) => b.ink === 'rgb').length;
  const rest = palette.slice(placed);
  if (!rest.length || !bars.length) return;
  const { barCellPt: bc, barPairGapPt: bg, regCrossPt: rc, markReachPt: reach } = PRINT_MARK_DEFAULTS;
  const y = bars[0]!.y;
  // Match the corner radius the engine gave the bars it laid out (0 unless the
  // caller passed barRadiusPt) so the continued cells look identical.
  const r = bars[0]!.r ?? 0;
  const lastEnd = Math.max(...bars.map((b) => b.x + b.w));
  let x = registration ? Math.max(lastEnd + bg, pageW / 2 + rc + 6) : lastEnd + bg;
  const maxX = pageW - reach;
  for (const { rgb, cmyk, label, spotName } of rest) {
    if (x + 2 * bc > maxX) break;
    bars.push({ x, y, w: bc, h: bc, cmyk, rgb, ink: 'rgb', label, spotName, r, mark: 'colorbar' });
    bars.push({ x: x + bc, y, w: bc, h: bc, cmyk, rgb, ink: 'cmyk', label, spotName, r, mark: 'colorbar' });
    x += 2 * bc + bg;
  }
}

export async function emitPrintPdf(ir: VectorIr, opts: PrintPdfOpts = {}): Promise<Uint8Array> {
  const { w: trimWpt, h: trimHpt } = trimSize(ir, opts);
  const bleedPt = bleedPoints(opts.bleed);
  const marks = opts.marks ?? {};
  const geo = opts.bleedInside
    ? computeInsideBleedGeometry({ widthPt: trimWpt, heightPt: trimHpt, bleedPt, marks })
    : computePrintGeometry({ trimWpt, trimHpt, bleedPt, marks, palette: opts.palette ?? [] });
  const pageW = geo.page.w;
  const pageH = geo.page.h;
  const flip = (y: number): number => pageH - y;
  const withLabels = Boolean(marks.provenance) && !opts.pdfx;
  const cmyk = opts.color === 'cmyk';
  const prepared = cmyk && opts.destProfile ? prepareProfile(opts.destProfile) : null;
  const profile = prepared?.profile ?? null;
  const separation = prepared?.separation ?? null;
  const sep = new Separator(opts.color ?? 'rgb', opts.inkLocks ?? [], separation ?? DEVICE_SEPARATION);
  const fit = artFit(geo, ir, opts.bleedInside);

  const w = new PdfWriter();
  w.push('%PDF-1.6\n%\xE2\xE3\xCF\xD3\n');

  // The engine-generated sRGB profile, written once and shared by every
  // /ICCBased image colourspace and (in RGB mode) the OutputIntent.
  let srgbId = 0;
  const srgbIcc = async (): Promise<number> => {
    if (!srgbId) srgbId = w.streamObj('/N 3 /Filter /FlateDecode', await deflateBytes(srgbIccProfile()));
    return srgbId;
  };

  // ── image XObjects ─────────────────────────────────────────────────────────
  // Convert pixels with the same ICC separation as vector colours when a CMYK
  // output profile is supplied. Without one preserve the existing sRGB images.
  const images = ir.prims.filter((p): p is Extract<typeof p, { type: 'image' }> => p.type === 'image');
  const imageIds = new Map<number, number>(); // prim index → object id
  {
    const profilePixels = Boolean(separation);
    const iccRef = images.length && !profilePixels ? await srgbIcc() : 0;
    let pixelSeparation = images.length && separation ? latticeCache.get(separation) ?? null : null;
    if (images.length && separation && !pixelSeparation) {
      pixelSeparation = separationLattice(separation);
      latticeCache.set(separation, pixelSeparation);
    }
    let idx = 0;
    for (const prim of ir.prims) {
      if (prim.type === 'image') {
        let pixels = prim.rgb;
        if (pixelSeparation) {
          const count = prim.pxW * prim.pxH;
          if (!Number.isSafeInteger(count) || count < 0 || prim.rgb.length !== count * 3) {
            throw new Error('Image pixels are invalid; cannot convert the image to CMYK.');
          }
          pixels = new Uint8Array(count * 4);
          for (let i = 0; i < count; i++) {
            pixelSeparation(prim.rgb[i * 3]!, prim.rgb[i * 3 + 1]!, prim.rgb[i * 3 + 2]!, pixels, i * 4);
          }
        }
        const compressed = await deflateBytes(pixels);
        const colorSpace = profilePixels ? '/DeviceCMYK' : `[/ICCBased ${iccRef} 0 R]`;
        const id = w.streamObj(
          `/Type /XObject /Subtype /Image /Width ${prim.pxW} /Height ${prim.pxH} ` +
            `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /FlateDecode`,
          compressed,
        );
        imageIds.set(idx, id);
      }
      idx++;
    }
  }

  // ── content stream ─────────────────────────────────────────────────────────
  let content = '';
  {
    let imgN = 0;
    for (const prim of ir.prims) {
      const clips = (prim as ClippedPrim).clips;
      content += clipOpen(clips, fit, flip);
      if (prim.type === 'path') {
        content += pathOps(prim, fit, flip, sep);
      } else if (prim.type === 'image') {
        const x = fit.ox + prim.x * fit.s;
        const yTop = fit.oy + prim.y * fit.s;
        const dw = prim.w * fit.s;
        const dh = prim.h * fit.s;
        content += `q ${n(dw)} 0 0 ${n(dh)} ${n(x)} ${n(flip(yTop + dh))} cm /Im${imgN} Do Q\n`;
        imgN++;
      } else {
        throw new Error('PDF export needs outlined text.');
      }
      content += clipClose(clips);
    }
    continueBrandPairs(geo, opts.palette ?? [], Boolean(marks.registration), pageW);
    content += markOps(geo, flip, withLabels, sep, artworkIsBlackOnly(ir, sep));
  }
  const contentId = w.streamObj('/Filter /FlateDecode', await deflateBytes(latin1(content)));

  // ── spot colourspaces ──────────────────────────────────────────────────────
  //
  // One /Separation per spot plate the content stream actually referenced, each
  // with a Type-2 exponential tint transform: a linear ramp from no ink at tint 0
  // to the spot's process equivalent at tint 1. That's the standard "named ink
  // with a process alternate" construction — a RIP with the real ink prints the
  // plate, anything else falls back to the CMYK build.
  let colorspaces = '';
  for (const spotName of sep.usedSpots) {
    const resourceName = sep.spotResource(spotName);
    const alt = sep.spotCmyk(spotName);
    if (!resourceName || !alt) continue;
    const fnId = w.beginObj();
    w.push(`<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [${alt.map(n).join(' ')}] /N 1 >>`);
    w.endObj();
    const csId = w.beginObj();
    w.push(`[/Separation (${esc(spotName)}) /DeviceCMYK ${fnId} 0 R]`);
    w.endObj();
    colorspaces += `/${resourceName} ${csId} 0 R `;
  }

  // ── resources ──────────────────────────────────────────────────────────────
  let xobjects = '';
  {
    let imgN = 0;
    for (const [, objId] of imageIds) {
      xobjects += `/Im${imgN} ${objId} 0 R `;
      imgN++;
    }
  }
  const fontId = withLabels
    ? (() => {
        const id = w.beginObj();
        w.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
        w.endObj();
        return id;
      })()
    : 0;
  const resourcesId = w.beginObj();
  w.push(
    `<< /ProcSet [/PDF${images.length ? ' /ImageC' : ''}${withLabels ? ' /Text' : ''}]` +
      (xobjects ? ` /XObject << ${xobjects}>>` : '') +
      (colorspaces ? ` /ColorSpace << ${colorspaces}>>` : '') +
      (withLabels ? ` /Font << /F1 ${fontId} 0 R >>` : '') +
      ' >>',
  );
  w.endObj();

  // ── OutputIntent ───────────────────────────────────────────────────────────
  //
  // The intent tells a RIP what the numbers in this file mean. RGB embeds the
  // engine's sRGB profile and is fully conformant. CMYK names the press
  // condition, and embeds a destination profile only if the caller supplied one
  // — the bundled FOGRA39 file is an approximate example, and a printer ICC
  // can replace it.
  let intentRef = '';
  let metadataId = 0;
  const documentId = makeDocumentId();
  const nowIso = new Date().toISOString();
  {
    const intent = pdfxOutputIntentSpec(sep.cmyk ? (opts.condition ?? DEFAULT_CONDITION) : 'srgb',
      profile ? { identifier: 'Custom', registry: null, info: profile.description || 'Custom CMYK output profile' } : {});
    const destBytes = sep.cmyk ? (opts.destProfile ?? null) : intent.iccBytes;

    let destRef = '';
    if (destBytes) {
      const iccId = sep.cmyk
        ? w.streamObj(`/N ${intent.components} /Filter /FlateDecode`, await compressedProfile(destBytes))
        : await srgbIcc(); // identical bytes to the image colourspace — share the object
      destRef = ` /DestOutputProfile ${iccId} 0 R`;
    }
    const intentId = w.beginObj();
    // A null registry means the intent names no registry at all (a Custom
    // condition describing the operator's own device), so the key is OMITTED
    // rather than written empty — stringifying it put the literal text "null" in
    // the PDF as the registry a reader should consult.
    const registry = intent.registry ? ` /RegistryName (${esc(intent.registry)})` : '';
    w.push(
      `<< /Type /OutputIntent /S /${intent.subtype} ` +
        `/OutputConditionIdentifier (${esc(intent.identifier)}) ` +
        `/Info (${esc(intent.info)})${registry}${destRef} >>`,
    );
    w.endObj();
    intentRef = ` /OutputIntents [${intentId} 0 R]`;

    // ── metadata (XMP) ─────────────────────────────────────────────────────────
    //
    // Honesty gate: PDF/X-4 requires an EMBEDDED destination profile. A CMYK export
    // with only a registry name is "X-4 ready", not conformant — so the claim is
    // dropped rather than faked, and the caller is told why. Every other X-4
    // requirement is already met (all text is outlined, no device colour remains).
    const profileEligibility = profile ? pdfxProfileEligibility(profile, 'CMYK') : null;
    const claimPdfx = Boolean(opts.pdfx) && Boolean(destBytes) && (!profileEligibility || profileEligibility.ok);
    if (opts.pdfx && !claimPdfx) {
      opts.warn?.(profileEligibility && !profileEligibility.ok
        ? `PDF/X-4 not claimed: ${profileEligibility.reason}.`
        : 'PDF/X-4 not claimed: a CMYK output intent needs an embedded destination profile. Add your press ICC profile, or ask your printer which condition to use.');
    }
    const xmp = buildPdfXXmp({
      createDate: nowIso,
      title: opts.title,
      creatorTool: 'Lolly Export for Penpot',
      producer: 'Lolly engine',
      documentId,
      instanceId: makeDocumentId(),
      ...(claimPdfx ? {} : { pdfxVersion: '' }),
    });
    metadataId = w.streamObj('/Type /Metadata /Subtype /XML', utf8(xmp));
  }

  // ── page tree, catalog, info ───────────────────────────────────────────────
  const box = (b: { x: number; y: number; w: number; h: number }): string =>
    `[${n(b.x)} ${n(pageH - (b.y + b.h))} ${n(b.x + b.w)} ${n(pageH - b.y)}]`;

  const pagesId = w.reserve();
  const pageId = w.beginObj();
  w.push(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${n(pageW)} ${n(pageH)}] ` +
      `/TrimBox ${box(geo.boxes.trim)} /BleedBox ${box(geo.boxes.bleed)} ` +
      `/Contents ${contentId} 0 R /Resources ${resourcesId} 0 R >>`,
  );
  w.endObj();
  w.beginObj(pagesId);
  w.push(`<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`);
  w.endObj();
  const catalogId = w.beginObj();
  w.push(`<< /Type /Catalog /Pages ${pagesId} 0 R${metadataId ? ` /Metadata ${metadataId} 0 R` : ''}${intentRef} >>`);
  w.endObj();
  let infoId: number | null = null;
  {
    infoId = w.beginObj();
    const pdfDate = `D:${nowIso.replace(/[-:T]/g, '').slice(0, 14)}Z`;
    w.push(
      `<< /Title ${pdfTextString(opts.title ?? 'Penpot board')} /Producer (Lolly engine) ` +
        `/Creator (Lolly Export for Penpot) /CreationDate (${pdfDate}) /ModDate (${pdfDate}) ` +
        `/Trapped /False >>`,
    );
    w.endObj();
  }

  return w.finish(catalogId, infoId, documentId);
}
