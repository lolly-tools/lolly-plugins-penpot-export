// SPDX-License-Identifier: MPL-2.0
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { srgbIccProfile } from '@engine/color.ts';
import type { VectorIr } from '@engine/emf.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';
import { Separator, pressProfile } from '../src/ui/cmyk.ts';

const board: VectorIr = { width: 200, height: 200, prims: [
  { type: 'path', fill: { r: 237, g: 40, b: 75 }, fillRule: 'nonzero', subpaths: [{ closed: true, segments: [
    { op: 'M', x: 0, y: 0 }, { op: 'L', x: 200, y: 0 }, { op: 'L', x: 200, y: 200 }, { op: 'L', x: 0, y: 200 },
  ] }] },
  { type: 'path', fill: { r: 0, g: 0, b: 0 }, fillRule: 'nonzero', subpaths: [{ closed: true, segments: [
    { op: 'M', x: 25, y: 25 }, { op: 'L', x: 50, y: 25 }, { op: 'L', x: 50, y: 50 },
  ] }] },
] };

async function contents(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPage(0);
  const stream = page.node.Contents();
  assert.ok(stream instanceof PDFRawStream);
  return new TextDecoder().decode(decodePDFRawStream(stream).decode());
}

export async function checkPrint(): Promise<void> {
  const opts = { color: 'cmyk', width: 200, height: 200, unit: 'pt', bleed: 10 } as const;
  const painted = await contents(await emitPrintPdf(board, opts));
  assert.match(painted, /0 0 220 220 re f/);
  assert.match(painted, /35 185 m/);
  assert.match(painted, /\/FillBlack gs 0 0 0 1 k/);

  const authored = await contents(await emitPrintPdf(board, { ...opts, boardIncludesBleed: true }));
  assert.match(authored, /0 220 m/);
  assert.doesNotMatch(authored, /re f/);
  await assert.rejects(emitPrintPdf(board, { ...opts, height: 110, boardIncludesBleed: true }), /proportions/);
  const warnings: string[] = [];
  const cutout = await contents(await emitPrintPdf({ ...board, prims: board.prims.slice(1) },
    { ...opts, warn: m => warnings.push(m) }));
  assert.doesNotMatch(cutout, /re f/);
  assert.match(warnings.join(), /Bleed space/);

  const press = readFileSync(resolve(process.env.LOLLY_DIR ?? '../lolly', 'packages/node-shell/icc/craft-coated-fogra39.icc'));
  const { separate } = pressProfile(press, true);
  const locked = new Separator('cmyk', [{ hex: '#ed284b', cmyk: [0, 88, 55, 0] }], separate);
  assert.deepEqual(locked.resolve(237 / 255, 40 / 255, 75 / 255).cmyk, [0, 0.88, 0.55, 0]);
  assert.notDeepEqual(locked.resolve(0.7, 0.2, 0.1), new Separator('cmyk').resolve(0.7, 0.2, 0.1));
  assert.deepEqual(locked.resolve(0, 0, 0).cmyk, [0, 0, 0, 1]);
  await assert.rejects(emitPrintPdf(board, { ...opts, destProfile: srgbIccProfile() }), /CMYK output/);
  await assert.rejects(emitPrintPdf(board, { ...opts, destProfile: new Uint8Array(12) }), /CMYK output/);
  for (const color of ['rgb', 'cmyk'] as const) {
    const bytes = await emitPrintPdf(board, { ...opts, color, destProfile: press, pdfx: true });
    const text = new TextDecoder('latin1').decode(bytes);
    assert.match(text, /\/OutputConditionIdentifier \(Custom\)/);
    // The CC0 transform is ICC 4.3. Its numbers are usable but the
    // PDF/X-4 version check must still withhold the claim.
    assert.doesNotMatch(text, /GTS_PDFXVersion/);
    if (color === 'rgb') {
      assert.match(text, /\/DefaultRGB \[\/ICCBased/);
      assert.match(await contents(bytes), / rg\n/);
    }
  }
  console.log('ok: bleed, authored edges, overprint, ink locks, profile conversion and output intents');
}
