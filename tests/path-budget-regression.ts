// SPDX-License-Identifier: MPL-2.0
import { svgToIr } from '../src/ui/convert.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';
import { parseSvgPath, SVG_PATH_MAX_CHARS } from '@engine/svg-path.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const raw = new TextDecoder('latin1').decode(bytes);
  const parts = [raw];
  const re = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const start = match.index + match[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const slice = bytes.subarray(start, end > start && bytes[end - 1] === 0x0a ? end - 1 : end);
    try { parts.push(new TextDecoder('latin1').decode(await inflate(slice))); } catch { /* uncompressed or not a zlib stream */ }
  }
  return parts.join('\n');
}

const root = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80">${body}</svg>`;

function longPath(minChars: number): string {
  let d = 'M10 10';
  while (d.length < minChars) d += ' L40 40 L10 10';
  return `${d} Z`;
}

/** Compound outline in an offset viewBox, as Penpot exports a clipped frame. */
function compoundPath(minChars: number): string {
  let d = '';
  let i = 0;
  while (d.length < minChars) {
    const x = 40 + (i % 40) * 8;
    const y = 30 + (i % 30) * 10;
    d += `M${x}.125,${y}.25L${x + 6}.5,${y}.25L${x + 6}.5,${y + 7}.75L${x}.125,${y + 7}.75Z`;
    i++;
  }
  return d;
}

export async function runPathBudgetRegression(): Promise<void> {
  assert(SVG_PATH_MAX_CHARS > 400_000, 'Print export still uses the shared 400000-character path cap');

  const d = longPath(400_001);
  assert(d.length > 400_000, 'Fixture path is not longer than the shared engine cap');
  assert(parseSvgPath(d).length === 1, 'A path longer than 400000 characters was dropped');

  const svg = root(`<rect width="120" height="80" fill="#ffffff"/><path d="${d}" fill="#000000"/>`);
  const { ir } = await svgToIr(svg, 'PDF');
  const painted = ir.prims.filter((prim) => prim.type === 'path' && prim.fill && prim.fill.r < 8 && prim.fill.g < 8 && prim.fill.b < 8);
  assert(painted.length === 1, 'Long map-style path missing from IR');

  const pdf = await emitPrintPdf(ir, { width: 120, height: 80, unit: 'pt', marks: { crop: true } });
  const text = await pdfText(pdf);
  assert(text.includes('\nf\n'), 'Long path was not filled in the PDF');
  assert((text.match(/\nf\n/g) || []).length >= 2, 'PDF contains only the white board fill');

  const tooLong = longPath(SVG_PATH_MAX_CHARS + 1);
  let threw = false;
  try {
    await svgToIr(root(`<path d="${tooLong}" fill="#000000"/>`), 'PDF');
  } catch (error) {
    threw = error instanceof Error && /could not be parsed/.test(error.message);
  }
  assert(threw, 'A path beyond the print parser budget did not fail the export');

  const compound = compoundPath(520_000);
  assert(compound.length > 400_000 && compound.length < SVG_PATH_MAX_CHARS, 'Compound fixture is outside the print path budget');
  assert(parseSvgPath(compound).length > 1000, 'A 520000-character compound path was dropped');
  const board = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="360" viewBox="20 10 400 360"><defs><clipPath id="clip-frame"><rect x="20" y="10" width="400" height="360"/></clipPath></defs><rect x="20" y="10" width="400" height="360" fill="#ffffff"/><g clip-path="url(#clip-frame)"><path d="${compound}" fill="#000000" fill-rule="nonzero"/></g></svg>`;
  const { ir: compoundIr } = await svgToIr(board, 'PDF');
  const compoundPrim = compoundIr.prims.find((prim) => prim.type === 'path' && prim.fill && prim.fill.r < 8 && prim.fill.g < 8 && prim.fill.b < 8);
  assert(compoundPrim && compoundPrim.type === 'path' && compoundPrim.subpaths.length > 1000, 'Clipped compound path missing from IR');
  assert((compoundPrim as { clips?: unknown[] }).clips?.length, 'Compound path lost its frame clip');
  const compoundPdf = await emitPrintPdf(compoundIr, { width: 400, height: 360, unit: 'pt', marks: { crop: true } });
  const compoundText = await pdfText(compoundPdf);
  assert((compoundText.match(/\nf\n/g) || []).length >= 2, 'Clipped 520000-character path was not filled in the PDF');

  const even = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="360" viewBox="20 10 400 360"><defs><clipPath id="clip-frame"><rect x="20" y="10" width="400" height="360"/></clipPath></defs><rect x="20" y="10" width="400" height="360" fill="#ffffff"/><g clip-path="url(#clip-frame)" transform="translate(0 0)"><path d="M80 60 H320 V300 H80 Z M140 120 H260 V240 H140 Z" fill="#000000" fill-rule="evenodd"/></g></svg>`;
  const { ir: evenIr } = await svgToIr(even, 'evenodd');
  const evenPrim = evenIr.prims.find((prim) => prim.type === 'path' && prim.fillRule === 'evenodd');
  assert(evenPrim, 'Compound evenodd fill rule was lost');
  const evenPdf = await emitPrintPdf(evenIr, { width: 400, height: 360, unit: 'pt' });
  assert((await pdfText(evenPdf)).includes('\nf*\n'), 'Evenodd compound path was not emitted with the even-odd fill operator');
}
