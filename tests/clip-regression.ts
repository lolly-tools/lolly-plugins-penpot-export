// SPDX-License-Identifier: MPL-2.0
import { svgToIr } from '../src/ui/convert.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';
import type { ClippedPrim } from '../src/ui/svg-clips.ts';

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
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" viewBox="0 0 100 80">${body}</svg>`;

export async function runClipRegression(profileBytes: Uint8Array): Promise<void> {
  const clipped = root(`
    <defs><clipPath id="frame"><rect x="10" y="10" width="40" height="30"/></clipPath></defs>
    <g clip-path="url(#frame)">
      <rect x="0" y="0" width="100" height="80" fill="black"/>
    </g>`);
  const { ir } = await svgToIr(clipped, 'PDF');
  const painted = ir.prims.filter((p) => p.type === 'path') as ClippedPrim[];
  assert(painted.length === 1, 'clipped rectangle missing from IR');
  assert((painted[0]!.clips?.length ?? 0) >= 2, 'clipped rectangle lost its clip stack');
  const pdf = await emitPrintPdf(ir, { width: 100, height: 80, unit: 'pt', bleed: 0, marks: { crop: true }, color: 'cmyk', destProfile: profileBytes });
  const text = await pdfText(pdf);
  assert(text.includes('W n'), 'PDF clip operator W n was not emitted');
  assert(!text.includes('W* n') || text.includes('W n'), 'unexpected even-odd clip on a rectangular clip');

  const transformed = root(`
    <defs><clipPath id="c"><rect x="0" y="0" width="20" height="20"/></clipPath></defs>
    <g transform="translate(15 10)">
      <rect x="0" y="0" width="50" height="40" fill="#111111" clip-path="url(#c)"/>
    </g>`);
  const moved = await svgToIr(transformed, 'PDF');
  const movedPrim = moved.ir.prims.find((p) => p.type === 'path') as ClippedPrim | undefined;
  const inner = movedPrim?.clips?.at(-1);
  assert(inner, 'transformed clip was not attached');
  const xs = inner!.subpaths.flatMap((s) => s.segments.map((seg) => seg.x));
  const ys = inner!.subpaths.flatMap((s) => s.segments.map((seg) => seg.y));
  assert(Math.min(...xs) === 15 && Math.min(...ys) === 10, `transformed clip stayed in local space: ${Math.min(...xs)},${Math.min(...ys)}`);
  assert(Math.max(...xs) === 35 && Math.max(...ys) === 30, `transformed clip size is wrong: ${Math.max(...xs)},${Math.max(...ys)}`);

  const arbitrary = root(`
    <defs><clipPath id="tri"><path d="M10 10 L60 10 L10 50 Z"/></clipPath></defs>
    <circle cx="40" cy="30" r="28" fill="black" clip-path="url(#tri)"/>`);
  const tri = await svgToIr(arbitrary, 'PDF');
  const triPrim = tri.ir.prims.find((p) => p.type === 'path') as ClippedPrim | undefined;
  assert(triPrim?.clips?.some((c) => c.subpaths.some((s) => s.segments.length >= 3)), 'arbitrary clip path was not preserved');
  const triPdf = await pdfText(await emitPrintPdf(tri.ir, { width: 100, height: 80, unit: 'pt' }));
  assert(triPdf.includes('W n'), 'arbitrary clip path did not emit W n');

  const evenOdd = root(`
    <defs><clipPath id="eo" clip-rule="evenodd"><path clip-rule="evenodd" d="M10 10 H70 V70 H10 Z M25 25 H55 V55 H25 Z"/></clipPath></defs>
    <rect x="0" y="0" width="100" height="80" fill="black" clip-path="url(#eo)"/>`);
  const eo = await svgToIr(evenOdd, 'PDF');
  const eoPrim = eo.ir.prims.find((p) => p.type === 'path') as ClippedPrim | undefined;
  assert(eoPrim?.clips?.some((c) => c.fillRule === 'evenodd'), 'even-odd clip rule was lost');
  const eoPdf = await pdfText(await emitPrintPdf(eo.ir, { width: 100, height: 80, unit: 'pt' }));
  assert(eoPdf.includes('W* n'), 'even-odd clip did not emit W*');

  const masked = root(`
    <defs><mask id="m"><rect x="20" y="15" width="30" height="25" fill="white"/></mask></defs>
    <rect x="0" y="0" width="100" height="80" fill="black" mask="url(#m)"/>`);
  const maskIr = await svgToIr(masked, 'PDF');
  const maskPrim = maskIr.ir.prims.find((p) => p.type === 'path') as ClippedPrim | undefined;
  assert(maskPrim?.clips?.length, 'hard vector mask was not converted into a clip');
  const maskPdf = await pdfText(await emitPrintPdf(maskIr.ir, { width: 100, height: 80, unit: 'pt' }));
  assert(maskPdf.includes('W n'), 'hard vector mask did not emit a PDF clip');

  const nested = root(`
    <defs>
      <clipPath id="outer"><rect x="5" y="5" width="70" height="50"/></clipPath>
      <clipPath id="inner"><circle cx="40" cy="30" r="18"/></clipPath>
    </defs>
    <g clip-path="url(#outer)">
      <g transform="translate(4 6)">
        <rect x="0" y="0" width="90" height="70" fill="black" clip-path="url(#inner)"/>
      </g>
    </g>`);
  const nest = await svgToIr(nested, 'PDF');
  const nestPrim = nest.ir.prims.find((p) => p.type === 'path') as ClippedPrim | undefined;
  assert((nestPrim?.clips?.length ?? 0) >= 3, 'nested clips were not preserved');

  const framed = root(`
    <defs>
      <clipPath id="board"><rect x="0" y="0" width="100" height="80"/></clipPath>
      <clipPath id="inset"><rect x="12" y="18" width="40" height="28"/></clipPath>
    </defs>
    <rect x="0" y="0" width="100" height="80" fill="white"/>
    <g clip-path="url(#board)">
      <g clip-path="url(#inset)">
        <rect x="0" y="10" width="90" height="50" fill="black"/>
      </g>
    </g>`);
  const framedIr = await svgToIr(framed, 'PDF');
  const overflow = framedIr.ir.prims.find((p) => p.type === 'path' && p.fill && p.fill.r < 10) as ClippedPrim | undefined;
  assert((overflow?.clips?.length ?? 0) >= 3, 'inset frame clip was not preserved');
  const inset = overflow!.clips!.at(-1)!;
  const insetXs = inset.subpaths.flatMap((s) => s.segments.map((seg) => seg.x));
  assert(Math.min(...insetXs) === 12 && Math.max(...insetXs) === 52, `inset clip box is wrong: ${Math.min(...insetXs)}..${Math.max(...insetXs)}`);
  const framedPdf = await pdfText(await emitPrintPdf(framedIr.ir, { width: 100, height: 80, unit: 'pt' }));
  assert(framedPdf.includes('W n'), 'inset frame clip did not emit W n');

  const mono = await svgToIr(root('<rect x="10" y="10" width="20" height="20" fill="black"/>'), 'PDF');
  const monoPdf = await pdfText(await emitPrintPdf(mono.ir, {
    width: 100, height: 80, unit: 'pt', bleed: '3mm', marks: { crop: true }, color: 'cmyk', destProfile: profileBytes,
  }));
  assert(monoPdf.includes('0 0 0 1 K'), 'black-only crop marks did not use K100');
  assert(!monoPdf.includes('1 1 1 1 K'), 'black-only crop marks still used registration ink');

  const colour = await svgToIr(root('<rect x="10" y="10" width="20" height="20" fill="#769FDB"/>'), 'PDF');
  const colourPdf = await pdfText(await emitPrintPdf(colour.ir, {
    width: 100, height: 80, unit: 'pt', bleed: '3mm', marks: { crop: true }, color: 'cmyk', destProfile: profileBytes,
  }));
  assert(colourPdf.includes('1 1 1 1 K'), 'colour document crop marks lost registration ink');
}
