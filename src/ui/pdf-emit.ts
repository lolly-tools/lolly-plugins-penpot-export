// SPDX-License-Identifier: MPL-2.0
/**
 * Print PDF from Lolly vector IR. Keep marks outside the artwork clip.
 * The press profile and painted colours are selected independently so a
 * printer can separate tagged RGB or accept pre-separated vectors.
 */
import type { VectorIr, VectorEmitOpts, Rgb } from '@engine/emf.ts';
import {
  computePrintGeometry,
  PRINT_MARK_DEFAULTS,
  type PrintMarksFlags,
  type PrintGeometry,
  type PaletteSwatch,
} from '@engine/print-marks.ts';
import { buildPdfXXmp, makeDocumentId, pdfxOutputIntentSpec } from '@engine/pdfx.ts';
import { parseDimension, toPoints, CSS_DPI } from '@engine/units.ts';
import { srgbIccProfile } from '@engine/color.ts';
import { deflateBytes } from '@bridge/export-image-meta.ts';
import { backgroundInk } from './pdf-bleed.ts';
import { Separator, pressProfile, REGISTRATION, BLACK_ONLY, DEFAULT_CONDITION, type Cmyk4, type ColorMode, type InkLock } from './cmyk.ts';

export interface PrintPdfOpts extends VectorEmitOpts {
  /** Bleed as a dimension string ('3mm') or points; 0/undefined = none. */
  bleed?: string | number;
  /** The board includes the full bleed. The dimensions still describe the cut. */
  boardIncludesBleed?: boolean;
  liveText?: boolean;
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
   * conformance claim is dropped rather than faked. Press profiles (FOGRA,
   * GRACoL) aren't freely redistributable, hence the upload rather than a
   * bundled asset.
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

// The second element of a Separation array is a PDF name, even for a plate
// containing spaces. Escape the UTF-8 bytes, including literal number signs.
function plateName(name: string): string {
  if (!name.trim() || name === 'All' || name === 'None' || name.includes('\0')) {
    throw new Error('Choose another spot ink name. PDF reserves All, None and the null character.');
  }
  let token = '/';
  for (const byte of new TextEncoder().encode(name)) {
    const ch = String.fromCharCode(byte);
    token += byte >= 33 && byte <= 126 && !'()<>[]{}/%#'.includes(ch)
      ? ch : '#' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return token;
}

const latin1 = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

/** Incremental PDF writer: objects appended in order, xref built at the end. */
export class PdfWriter {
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

  finish(rootRef: number, infoRef: number, docId: string): Uint8Array {
    const count = this.offsets.length;
    const xrefAt = this.length;
    let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let i = 1; i < count; i++) {
      xref += `${String(this.offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    const hexId = docId.replace(/^uuid:/, '').replace(/-/g, '');
    xref +=
      `trailer\n<< /Size ${count} /Root ${rootRef} 0 R /Info ${infoRef} 0 R ` +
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
  return dim ? Math.max(0, toPoints(dim)) : 0;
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

function artFit(geo: PrintGeometry, ir: VectorIr, includesBleed: boolean): ArtFit {
  const trim = includesBleed ? geo.boxes.bleed : geo.boxes.trim;
  if (includesBleed && Math.abs((ir.width / ir.height) / (trim.w / trim.h) - 1) > 0.001) {
    throw new Error('The board proportions must match the trim size plus bleed on all four sides.');
  }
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

function paint(sep: Separator, rgb: Rgb | null | undefined, stroke: boolean) {
  if (!rgb) return { op: '', black: false };
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  if (!sep.cmyk) {
    return { op: [r, g, b].map(n).join(' ') + (stroke ? ' RG\n' : ' rg\n'), black: false };
  }
  const ink = sep.resolve(r, g, b);
  if (ink.spot) {
    const cs = sep.spotResource(ink.spot)!;
    return { op: '/' + cs + (stroke ? ' CS 1 SCN\n' : ' cs 1 scn\n'), black: false };
  }
  const [c, m, y, k] = ink.cmyk;
  return { op: inkOp(ink.cmyk, stroke), black: c === 0 && m === 0 && y === 0 && k >= 0.99 };
}

// OP alone also changes non-stroking overprint. Select both as one state,
// scoped by the caller's q/Q so the next shape starts with knockout.
function paintOps(sep: Separator, fill?: Rgb | null, stroke?: Rgb | null): string {
  const f = paint(sep, fill, false);
  const s = paint(sep, stroke, true);
  const state = s.black ? (f.black ? '/BothBlack gs ' : '/StrokeBlack gs ') : f.black ? '/FillBlack gs ' : '';
  return state + f.op + s.op;
}

/** Paint an already-resolved ink, or its RGB stand-in outside CMYK mode. */
function markColorOp(sep: Separator, ink: Cmyk4, rgb: [number, number, number], stroking: boolean): string {
  if (sep.cmyk) return inkOp(ink, stroking);
  const op = stroking ? 'RG' : 'rg';
  return `${n(rgb[0])} ${n(rgb[1])} ${n(rgb[2])} ${op}\n`;
}

function pathOps(prim: Extract<VectorIr['prims'][number], { type: 'path' }>, fit: ArtFit, flip: (y: number) => number, sep: Separator): string {
  const { s, ox, oy } = fit;
  const tx = (x: number): number => ox + x * s;
  const ty = (y: number): number => flip(oy + y * s);
  let ops = 'q\n' + paintOps(sep, prim.fill, prim.stroke);
  if (prim.stroke) {
    ops += `${n(Math.max(prim.stroke.width * s, 0.1))} w\n`;
  }
  for (const sub of prim.subpaths) {
    for (const seg of sub.segments) {
      if (seg.op === 'M') ops += `${n(tx(seg.x))} ${n(ty(seg.y))} m\n`;
      else if (seg.op === 'L') ops += `${n(tx(seg.x))} ${n(ty(seg.y))} l\n`;
      else ops += `${n(tx(seg.x1))} ${n(ty(seg.y1))} ${n(tx(seg.x2))} ${n(ty(seg.y2))} ${n(tx(seg.x))} ${n(ty(seg.y))} c\n`;
    }
    if (sub.closed) ops += 'h\n';
  }
  const star = prim.fillRule === 'evenodd' ? '*' : '';
  if (prim.fill && prim.stroke) ops += `B${star}\n`;
  else if (prim.fill) ops += `f${star}\n`;
  else if (prim.stroke) ops += 'S\n';
  else ops += 'n\n';
  return ops + 'Q\n';
}

function markOps(geo: PrintGeometry, flip: (y: number) => number, withLabels: boolean, sep: Separator): string {
  let ops = '';
  const sw = n(geo.strokeWeight);
  // Crop, bleed and registration marks print in registration ink — all four
  // plates at full strength, so every separation carries them and the pressman
  // can align them. In RGB mode that's only expressible as black, which is the
  // stand-in this format has always used.
  const regOp = sep.cmyk && sep.usedSpots.size
    ? '/Register CS 1 SCN\n' : markColorOp(sep, REGISTRATION, [0, 0, 0], true);
  // Rules and provenance text stay K-only: a hairline that prints 4-colour is a
  // registration problem, not a feature.
  const kOp = markColorOp(sep, BLACK_ONLY, [0, 0, 0], true);
  const kFill = markColorOp(sep, BLACK_ONLY, [0, 0, 0], false);
  for (const line of geo.primitives.lines) {
    ops += `${regOp}${sw} w\n${n(line.x1)} ${n(flip(line.y1))} m ${n(line.x2)} ${n(flip(line.y2))} l S\n`;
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
    // pair shows what the chosen separation of the screen colour produces,
    // the 'cmyk' half the locked ink. Side by side on press, that's exactly the
    // comparison a printer wants to eyeball.
    const ink: Cmyk4 = cell.ink === 'rgb' ? sep.separate(r, g, b) : (cell.cmyk as Cmyk4);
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
  const mode = opts.color ?? 'rgb';
  const press = opts.destProfile;
  const profile = press ? pressProfile(press, mode === 'cmyk') : null;
  const sep = new Separator(mode, opts.inkLocks, profile?.separate);
  const palette = (opts.palette ?? []).map(cell => {
    if (!sep.cmyk || !press) return cell;
    const [r, g, b] = cell.rgb;
    return { ...cell, cmyk: sep.resolve(r, g, b).cmyk };
  });
  // A colour bar alone must never create an unused plate.
  sep.usedSpots.clear();
  const geo = computePrintGeometry({ trimWpt, trimHpt, bleedPt, marks, palette });
  const pageW = geo.page.w;
  const pageH = geo.page.h;
  const flip = (y: number): number => pageH - y;
  const withLabels = Boolean(marks.provenance) && !opts.pdfx;


  const w = new PdfWriter();
  w.push('%PDF-1.6\n%\xE2\xE3\xCF\xD3\n');

  // The engine-generated sRGB profile, written once and shared by every
  // /ICCBased image colourspace and (in RGB mode) the OutputIntent.
  let srgbId = 0;
  const srgbIcc = async (): Promise<number> => {
    if (!srgbId) srgbId = w.streamObj('/N 3 /Filter /FlateDecode', await deflateBytes(srgbIccProfile()));
    return srgbId;
  };

  // ── image XObjects (flate-compressed raw RGB) ──────────────────────────────
  //
  // Pixels stay sRGB in both colour modes — rasters are late-binding and a RIP
  // separates them far better than a per-pixel device conversion here would. The
  // colourspace is /ICCBased rather than /DeviceRGB because PDF/X-4 forbids
  // device-dependent colour, and under a CMYK OutputIntent a /DeviceRGB image is
  // flatly illegal. /ICCBased is device-independent, so it's valid under either
  // intent. A profile alone does not certify the complete document.
  const images = ir.prims.filter((p): p is Extract<typeof p, { type: 'image' }> => p.type === 'image');
  const imageIds = new Map<number, number>(); // prim index → object id
  {
    const iccRef = images.length ? await srgbIcc() : 0;
    let idx = 0;
    for (const prim of ir.prims) {
      if (prim.type === 'image') {
        const compressed = await deflateBytes(prim.rgb);
        const id = w.streamObj(
          `/Type /XObject /Subtype /Image /Width ${prim.pxW} /Height ${prim.pxH} ` +
            `/ColorSpace [/ICCBased ${iccRef} 0 R] /BitsPerComponent 8 /Filter /FlateDecode`,
          compressed,
        );
        imageIds.set(idx, id);
      }
      idx++;
    }
  }

  const type = opts.liveText ? await (await import('./pdf-type.ts')).prepareType(ir, w) : null;

  // ── content stream ─────────────────────────────────────────────────────────
  let content = '';
  {
    const authored = Boolean(opts.boardIncludesBleed && bleedPt > 0);
    const fit = artFit(geo, ir, authored);
    const box = geo.boxes.bleed;
    const area = [box.x, flip(box.y + box.h), box.w, box.h].map(n).join(' ');
    content += `q ${area} re W n\n`;
    if (bleedPt && !authored) {
      const ink = backgroundInk(ir);
      const exactFit = Math.abs(fit.s * ir.width - trimWpt) < 0.01 && Math.abs(fit.s * ir.height - trimHpt) < 0.01;
      if (ink && exactFit) {
        content += `q ${paintOps(sep, ink)}${area} re f Q\n`;
      } else {
        opts.warn?.('Bleed space added. For edge artwork, include bleed in the board and select that option.');
      }
    }
    let imgN = 0;
    for (const prim of ir.prims) {
      if (prim.type === 'path') {
        content += pathOps(prim, fit, flip, sep);
      } else if (prim.type === 'image') {
        const x = fit.ox + prim.x * fit.s;
        const yTop = fit.oy + prim.y * fit.s;
        const dw = prim.w * fit.s;
        const dh = prim.h * fit.s;
        content += `q ${n(dw)} 0 0 ${n(dh)} ${n(x)} ${n(flip(yTop + dh))} cm /Im${imgN} Do Q\n`;
        imgN++;
      } else if (prim.type === 'text' && type) {
        const angle = -(prim.rotation ?? 0) * Math.PI / 180;
        const a = fit.s * Math.cos(angle), b = fit.s * Math.sin(angle);
        const transform = [a, b, -b, a, fit.ox + fit.s * prim.x, flip(fit.oy + fit.s * prim.y)];
        const run = type.commands.get(prim);
        if (!run) throw new Error('Missing embedded text run.');
        content += 'q ' + transform.map(n).join(' ') + ' cm\n' +
          paintOps(sep, prim.fill) + run + 'Q\n';
      } else {
        throw new Error('PDF export needs outlined text.');
      }
    }
    content += 'Q\n';
    continueBrandPairs(geo, palette, Boolean(marks.registration), pageW);
    content += markOps(geo, flip, withLabels, sep);
  }
  const contentId = w.streamObj('/Filter /FlateDecode', await deflateBytes(latin1(content)));

  // ── spot colourspaces ──────────────────────────────────────────────────────
  //
  // One /Separation per spot plate the content stream actually referenced, each
  // with a Type-2 exponential tint transform: a linear ramp from no ink at tint 0
  // to the spot's process equivalent at tint 1. That's the standard "named ink
  // with a process alternate" construction — a RIP with the real ink prints the
  // plate, anything else falls back to the CMYK build.
  let colorspaces = sep.cmyk ? '' : `/DefaultRGB [/ICCBased ${await srgbIcc()} 0 R] `;
  if (sep.usedSpots.size && (geo.primitives.lines.length || geo.primitives.circles.length)) {
    colorspaces += '/Register [/Separation /All /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 1 1 1] /N 1 >>] ';
  }
  for (const spotName of sep.usedSpots) {
    const resourceName = sep.spotResource(spotName);
    const alt = sep.spotCmyk(spotName);
    if (!resourceName || !alt) continue;
    const fnId = w.beginObj();
    w.push(`<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [${alt.map(n).join(' ')}] /N 1 >>`);
    w.endObj();
    const csId = w.beginObj();
    w.push(`[/Separation ${plateName(spotName)} /DeviceCMYK ${fnId} 0 R]`);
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
  const fonts = (withLabels ? `/F1 ${fontId} 0 R ` : '') + (type?.fonts ?? '');
  const resourcesId = w.beginObj();
  w.push(
    `<< /ProcSet [/PDF${images.length ? ' /ImageC' : ''}${fonts ? ' /Text' : ''}]` +
      (xobjects ? ` /XObject << ${xobjects}>>` : '') +
      (sep.cmyk ? ' /ExtGState << /FillBlack << /op true /OPM 1 >> /StrokeBlack << /OP true /op false /OPM 1 >> /BothBlack << /OP true /op true /OPM 1 >> >>' : '') +
      (colorspaces ? ` /ColorSpace << ${colorspaces}>>` : '') +
      (fonts ? ` /Font << ${fonts} >>` : '') +
      ' >>',
  );
  w.endObj();

  // ── OutputIntent ───────────────────────────────────────────────────────────
  //
  // The uploaded press condition has its own identity. In the RGB workflow
  // the board stays tagged sRGB and the printer's RIP does the separation.
  const intent = press
    ? pdfxOutputIntentSpec(DEFAULT_CONDITION, { identifier: 'Custom', registry: null, info: 'Supplied CMYK press profile', components: 4, iccBytes: press })
    : pdfxOutputIntentSpec(sep.cmyk ? (opts.condition ?? DEFAULT_CONDITION) : 'srgb');
  const destBytes = intent.iccBytes;

  let destRef = '';
  if (destBytes) {
    const iccId = press
      ? w.streamObj(`/N ${intent.components} /Filter /FlateDecode`, await deflateBytes(destBytes))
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
  const intentRef = ` /OutputIntents [${intentId} 0 R]`;

  // ── metadata (XMP) ─────────────────────────────────────────────────────────
  //
  // The built-in sRGB display profile describes the source, not a press.
  const claimPdfx = Boolean(opts.pdfx && profile?.eligibility.ok);
  if (opts.pdfx && !claimPdfx) {
    opts.warn?.(profile && !profile.eligibility.ok
      ? 'PDF/X-4 not claimed. ' + profile.eligibility.reason
      : 'PDF/X-4 not claimed. Choose a CMYK output profile from your printer.');
  }
  const documentId = makeDocumentId();
  const nowIso = new Date().toISOString();
  const packet = buildPdfXXmp({
    createDate: nowIso,
    title: opts.title,
    creatorTool: 'Lolly Export for Penpot',
    producer: 'Lolly engine',
    documentId,
    instanceId: makeDocumentId(),
    ...(claimPdfx ? {} : { pdfxVersion: '' }),
  });
  // Older engines wrote an empty element for a withheld claim.
  const xmp = packet.replace('<pdfxid:GTS_PDFXVersion></pdfxid:GTS_PDFXVersion>', '');
  const metadataId = w.streamObj('/Type /Metadata /Subtype /XML', new TextEncoder().encode(xmp));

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
  w.push(`<< /Type /Catalog /Pages ${pagesId} 0 R /Metadata ${metadataId} 0 R${intentRef} >>`);
  w.endObj();
  const infoId = w.beginObj();
  const pdfDate = `D:${nowIso.replace(/[-:T]/g, '').slice(0, 14)}Z`;
  w.push(
    `<< /Title (${esc(opts.title ?? 'Penpot board')}) /Producer (Lolly engine) ` +
      `/Creator (Lolly Export for Penpot) /CreationDate (${pdfDate}) /ModDate (${pdfDate}) ` +
      (claimPdfx ? '/GTS_PDFXVersion (PDF/X-4) ' : '') + '/Trapped /False >>',
  );
  w.endObj();

  return w.finish(catalogId, infoId, documentId);
}
