// SPDX-License-Identifier: MPL-2.0
// End-to-end ICC separation using the engine's freely licensed test profile.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { parseIccProfile } from '@engine/icc.ts';
import { iccSeparation, separationLattice } from '@engine/cmyk-separation.ts';
import type { VectorIr, VectorPathPrim } from '@engine/emf.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`ICC regression: ${message}`);
}

function block(x: number, r: number, g: number, b: number): VectorPathPrim {
  return { type: 'path', subpaths: [{ closed: true, segments: [
    { op: 'M', x, y: 0 }, { op: 'L', x: x + 20, y: 0 },
    { op: 'L', x: x + 20, y: 20 }, { op: 'L', x, y: 20 },
  ] }], fill: { r, g, b }, stroke: null, fillRule: 'nonzero' };
}

const inkOp = (ink: number[]): string => `${ink.map((x) => String(Math.round(x * 1000) / 1000)).join(' ')} k`;

export async function runIccRegression(profileBytes: Uint8Array): Promise<void> {
  const profile = parseIccProfile(profileBytes);
  const separation = profile && iccSeparation(profile);
  assert(profile && separation, 'fixture must be a working CMYK profile');
  const pixels = new Uint8Array([70, 130, 180, 128, 128, 128]);
  const ir: VectorIr = { width: 100, height: 100, prims: [
    block(0, 70, 130, 180), block(25, 128, 128, 128), block(50, 51, 102, 153),
    { type: 'image', x: 0, y: 25, w: 40, h: 20, pxW: 2, pxH: 1, rgb: pixels },
  ] };
  const opts = { color: 'cmyk' as const, destProfile: profileBytes, pdfx: true,
    inkLocks: [{ hex: '#336699', cmyk: [5, 15, 25, 35] as [number, number, number, number] }] };
  const bytes = await emitPrintPdf(ir, opts);
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPages()[0]!;
  const contents = page.node.Contents();
  const stream = contents instanceof PDFArray ? contents.lookup(0, PDFRawStream) : contents;
  assert(stream instanceof PDFRawStream, 'page content stream is missing');
  const drawing = new TextDecoder().decode(decodePDFRawStream(stream).decode());
  assert(drawing.includes(inkOp(separation.separate(70 / 255, 130 / 255, 180 / 255))), 'vector colour did not use ICC separation');
  const neutral = separation.separate(128 / 255, 128 / 255, 128 / 255);
  assert(neutral.slice(0, 3).every((v) => v === 0) && drawing.includes(inkOp(neutral)), 'neutral vector did not remain K-only');
  assert(drawing.includes('0.05 0.15 0.25 0.35 k'), 'ink lock was not preserved');
  const resources = page.node.Resources();
  const xobjects = resources?.lookup(PDFName.of('XObject'), PDFDict);
  const image = xobjects?.lookup(PDFName.of('Im0'), PDFRawStream);
  assert(image instanceof PDFRawStream, 'raster image is missing');
  assert(image.dict.lookup(PDFName.of('ColorSpace'))?.toString() === '/DeviceCMYK', 'raster must be DeviceCMYK');
  const actual = decodePDFRawStream(image).decode();
  const expected = new Uint8Array(8);
  const lattice = separationLattice(separation);
  lattice(70, 130, 180, expected, 0);
  lattice(128, 128, 128, expected, 4);
  assert(actual.length === 8 && expected.every((v, i) => actual[i] === v), 'raster pixels did not use the ICC separation');
  assert(actual[4] === 0 && actual[5] === 0 && actual[6] === 0, 'neutral raster must stay K-only');
  assert(new TextDecoder('latin1').decode(bytes).includes('/OutputConditionIdentifier (Custom)'), 'output intent must not mislabel a custom profile');
  const intent = doc.catalog.lookup(PDFName.of('OutputIntents'), PDFArray).lookup(0, PDFDict);
  assert(intent.lookup(PDFName.of('DestOutputProfile'), PDFRawStream) instanceof PDFRawStream, 'CMYK export must embed the destination ICC profile');
  const title = 'Доска';
  const named = await emitPrintPdf({ width: 40, height: 20, prims: [block(0, 70, 130, 180)] }, { color: 'cmyk', destProfile: profileBytes, title });
  const namedDoc = await PDFDocument.load(named);
  assert(namedDoc.getTitle() === title, 'non-ASCII PDF title must round-trip');
  assert(new TextDecoder().decode(named).includes(title), 'non-ASCII XMP title must stay UTF-8');
  let rejected = false;
  try { await emitPrintPdf(ir, { ...opts, destProfile: new Uint8Array([1, 2, 3]) }); } catch { rejected = true; }
  assert(rejected, 'invalid ICC profile must fail instead of silently falling back');
}
