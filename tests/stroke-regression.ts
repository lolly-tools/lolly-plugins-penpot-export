// SPDX-License-Identifier: MPL-2.0
import { svgToIr } from '../src/ui/convert.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';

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

function strokeWidths(pdf: string): number[] {
  return [...pdf.matchAll(/([0-9]*\.?[0-9]+) w\n/g)].map((m) => Number(m[1]));
}

const root = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" viewBox="0 0 100 80">${body}</svg>`;

export async function runStrokeRegression(): Promise<void> {
  for (const width of [0.25, 0.476, 0.5, 0.75, 1.0]) {
    const svg = root(`<path d="M10 10 H90" fill="none" stroke="#000000" stroke-width="${width}"/>`);
    const { ir } = await svgToIr(svg, 'PDF');
    const prim = ir.prims.find((p) => p.type === 'path' && p.stroke);
    assert(prim && prim.type === 'path' && prim.stroke, `stroke ${width} missing from IR`);
    assert(Math.abs(prim.stroke.width - width) < 1e-9, `IR stroke ${width} became ${prim.stroke.width}`);
    const pdf = await pdfText(await emitPrintPdf(ir, { width: 100, height: 80, unit: 'pt' }));
    const emitted = strokeWidths(pdf);
    const expected = Math.round(width * 1000) / 1000;
    assert(emitted.includes(expected), `PDF stroke ${width} was not emitted as ${expected}: ${emitted.join(', ')}`);
    assert(!emitted.includes(1) || width === 1, `PDF stroke ${width} was clamped to 1`);
  }

  const scaled = root(`<g transform="scale(2)"><path d="M5 5 H40" fill="none" stroke="#000000" stroke-width="0.25"/></g>`);
  const scaledIr = await svgToIr(scaled, 'PDF');
  const scaledPrim = scaledIr.ir.prims.find((p) => p.type === 'path' && p.stroke);
  assert(scaledPrim && scaledPrim.type === 'path' && scaledPrim.stroke, 'scaled stroke missing from IR');
  assert(Math.abs(scaledPrim.stroke.width - 0.5) < 1e-9, `transform scale did not apply to stroke width: ${scaledPrim.stroke.width}`);

  const fitted = await svgToIr(root(`<path d="M10 10 H90" fill="none" stroke="#000000" stroke-width="0.5"/>`), 'PDF');
  const fittedPdf = await pdfText(await emitPrintPdf(fitted.ir, { width: 200, height: 160, unit: 'pt' }));
  assert(strokeWidths(fittedPdf).includes(1), `physical 2× export did not scale a 0.5 stroke to 1 pt: ${strokeWidths(fittedPdf).join(', ')}`);

  const checkbox = root(`<defs>
    <rect id="box" x="60" y="23" width="10" height="10" style="fill:none;stroke-width:0.5;stroke:rgb(0,0,0);stroke-opacity:1"/>
    <clipPath id="inside"><use href="#box"/></clipPath>
  </defs><use href="#box" clip-path="url('#inside')"/>`);
  const box = await svgToIr(checkbox, 'PDF');
  const boxPrim = box.ir.prims.find((p) => p.type === 'path');
  assert(boxPrim && boxPrim.type === 'path' && boxPrim.fill && boxPrim.stroke === null, '0.5 checkbox was not expanded to a filled outline');
  const boxXs = boxPrim.subpaths.flatMap((s) => s.segments.map((seg) => seg.x));
  assert(Math.min(...boxXs) === 60 && Math.max(...boxXs) === 70, '0.5 checkbox outer bounds changed');
  const inner = boxPrim.subpaths[1];
  assert(inner, '0.5 checkbox lost its inner contour');
  const innerXs = inner.segments.map((seg) => seg.x);
  assert(Math.min(...innerXs) === 60.25 && Math.max(...innerXs) === 69.75, `0.5 checkbox inner inset is wrong: ${Math.min(...innerXs)}..${Math.max(...innerXs)}`);
}
