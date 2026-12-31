// SPDX-License-Identifier: MPL-2.0
/** Visible, embedded type for horizontal text. Stop on an unsupported run.
 * A printer asking for type cannot use an invisible layer over outlines. */
import type { VectorIr, VectorTextPrim } from '@engine/emf.ts';
import { canEmbedPdfSubset } from '@bridge/pdf-font-policy.ts';
import { parseSfnt, subsetSfnt, type SfntFont } from '@bridge/export-pdf-sfnt.ts';
import { resolveVectorFont } from '@bridge/font-registry.ts';
import { loadFontBase64 } from '@bridge/export-font-data.ts';
import { deflateBytes } from '@bridge/export-image-meta.ts';
import { staticInstance } from './pdf-instance.ts';
import type { PdfWriter } from './pdf-emit.ts';

interface Face {
  sfnt: SfntFont;
  hb: import('harfbuzzjs').Font;
  map: Map<number, string>;
  key: string;
}

const hex = (value: number) => value.toString(16).padStart(4, '0');
const unicode = (text: string) => text.split('').map(c => hex(c.charCodeAt(0))).join('');
const num = (v: number) => String(Math.round(v * 1e5) / 1e5);

async function faceFor(run: VectorTextPrim, faces: Map<string, Face>): Promise<Face> {
  const style = { fontFamily: run.fontFamily, fontWeight: String(run.weight), fontStyle: run.italic ? 'italic' : 'normal' };
  const vf = await resolveVectorFont(style, run.text);
  const fail = new Error('Cannot embed ' + run.fontFamily + ' at weight ' + run.weight + '. Check the font or choose outlines.');
  if (!vf?.face || vf.standIn || vf.reportWhy || vf.fallbacks?.length ||
      vf.face.family.toLowerCase() !== run.fontFamily.toLowerCase() ||
      (vf.face.style === 'italic') !== run.italic) throw fail;
  const key = JSON.stringify([vf.url, vf.variations]);
  const previous = faces.get(key);
  if (previous) return previous;
  const raw = Uint8Array.from(atob(await loadFontBase64(vf.url)), c => c.charCodeAt(0));
  if (!canEmbedPdfSubset(raw)) throw fail;
  const variable = parseSfnt(raw)!.tables.has('fvar');
  if (!variable && Number(vf.face.weight) !== run.weight) throw fail;
  const bytes = variable ? await staticInstance(raw, vf.variations ?? []) : raw;
  const sfnt = parseSfnt(bytes);
  if (!sfnt || sfnt.tables.has('fvar') || !canEmbedPdfSubset(bytes)) throw fail;
  const hb = await import('harfbuzzjs');
  const font = new hb.Font(new hb.Face(new hb.Blob(bytes.slice().buffer), 0));
  font.setScale(sfnt.unitsPerEm, sfnt.unitsPerEm);
  const face = { sfnt, hb: font, map: new Map<number, string>(), key: 'T' + faces.size };
  faces.set(key, face);
  return face;
}

function toUnicode(map: Map<number, string>): Uint8Array {
  const lines = ['/CIDInit /ProcSet findresource begin', '12 dict begin begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def /CMapType 2 def',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange'];
  const entries = [...map].map(([gid, text]) => '<' + hex(gid) + '> <' + unicode(text) + '>');
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    lines.push(chunk.length + ' beginbfchar', ...chunk, 'endbfchar');
  }
  lines.push('endcmap CMapName currentdict /CMap defineresource pop end end');
  return new TextEncoder().encode(lines.join('\n'));
}

async function embed(w: PdfWriter, { sfnt, key, map }: Face): Promise<string> {
  const object = (dict: string) => {
    const id = w.beginObj();
    w.push('<< ' + dict + ' >>');
    w.endObj();
    return id + ' 0 R';
  };
  const subset = subsetSfnt(sfnt, new Set(map.keys()));
  const file = w.streamObj('/Length1 ' + subset.length + ' /Filter /FlateDecode', await deflateBytes(subset));
  const cmap = w.streamObj('/Filter /FlateDecode', await deflateBytes(toUnicode(map)));
  const index = Number(key.slice(1));
  const prefix = Array.from({ length: 6 }, (_, i) => String.fromCharCode(65 + Math.floor(index / 26 ** i) % 26)).join('');
  const name = '/' + prefix + '+' + sfnt.postScriptName.replace(/[^A-Za-z0-9_.-]/g, '');
  const scale = (v: number) => Math.round(v * 1000 / sfnt.unitsPerEm);
  const widths = [...map.keys()].sort((a, b) => a - b).map(gid => gid + ' [' + scale(sfnt.advance(gid)) + ']').join(' ');
  const fd = object(`/Type /FontDescriptor /FontName ${name} /Flags ${sfnt.italic ? 68 : 4} /FontBBox [${sfnt.bbox.map(scale).join(' ')}] ` +
    `/ItalicAngle ${num(sfnt.italicAngle)} /Ascent ${scale(sfnt.ascent)} /Descent ${scale(sfnt.descent)} /CapHeight ${scale(sfnt.capHeight)} /StemV 80 /FontFile2 ${file} 0 R`);
  const cid = object(`/Type /Font /Subtype /CIDFontType2 /BaseFont ${name} /FontDescriptor ${fd} /CIDToGIDMap /Identity /W [${widths}] ` +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>');
  return '/' + key + ' ' + object(`/Type /Font /Subtype /Type0 /BaseFont ${name} /Encoding /Identity-H /DescendantFonts [${cid}] /ToUnicode ${cmap} 0 R`);
}

export async function prepareType(ir: VectorIr, w: PdfWriter) {
  const faces = new Map<string, Face>();
  const commands = new Map<VectorTextPrim, string>();
  const hb = await import('harfbuzzjs');
  for (const run of ir.prims) {
    if (run.type !== 'text') continue;
    const face = await faceFor(run, faces);
    const buffer = new hb.Buffer();
    buffer.addText(run.text);
    buffer.guessSegmentProperties();
    hb.shape(face.hb, buffer);
    const glyphs = buffer.getGlyphInfosAndPositions();
    const scale = run.fontSize / face.sfnt.unitsPerEm;
    const advance = glyphs.reduce((sum, g) => sum + (g.xAdvance ?? 0), 0) * scale;
    let x = run.align === 'center' ? -advance / 2 : run.align === 'right' ? -advance : 0;
    const y = run.baseline === 'top' ? -face.sfnt.ascent * scale : 0;
    const ops = [`BT /${face.key} ${num(run.fontSize)} Tf`];
    if (!glyphs.length) throw new Error('Empty glyph run. Check the font.');
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i]!;
      const gid = g.codepoint;
      const chars = run.text.slice(g.cluster, glyphs[i + 1]?.cluster ?? run.text.length);
      if (!gid || !chars || g.yAdvance || (face.map.has(gid) && face.map.get(gid) !== chars)) {
        throw new Error('This text needs outlines. Check the font and script.');
      }
      face.map.set(gid, chars);
      // Preserve shaping, offsets and kerning. Glyph positions are in board units.
      ops.push(`1 0 0 1 ${num(x + (g.xOffset ?? 0) * scale)} ${num(y + (g.yOffset ?? 0) * scale)} Tm <${hex(gid)}> Tj`);
      x += (g.xAdvance ?? 0) * scale;
    }
    commands.set(run, ops.join('\n') + '\nET\n');
  }
  const fonts = [];
  for (const face of faces.values()) fonts.push(await embed(w, face));
  return { commands, fonts: fonts.join(' ') };
}
