// SPDX-License-Identifier: MPL-2.0
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { exportMultipage } from '../src/ui/convert.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Multi-page regression: ${message}`);
}

export async function runMultipageRegression(profile: Uint8Array): Promise<void> {
  const page = (name: string, x: number) => ({ name, fontCss: '', svgText:
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect x="${x}" y="10" width="10" height="10" fill="black"/></svg>` });
  async function* pages() { yield page('first', 10); yield page('second', 60); }
  const opts = { format: 'pdf' as const, pdf: { bleed: '0mm' }, color: { mode: 'cmyk' as const, destProfile: profile } };
  const result = await exportMultipage(pages(), opts);
  assert(new TextDecoder().decode(result.bytes.slice(0, 8)) === '%PDF-1.7', 'PDF header must match pdf-lib output');
  const doc = await PDFDocument.load(result.bytes, { updateMetadata: false });
  assert(doc.getPageCount() === 2, 'expected two pages');
  const drawings = doc.getPages().map((p) => {
    const contents = p.node.Contents();
    const stream = contents instanceof PDFArray ? contents.lookup(0, PDFRawStream) : contents;
    assert(stream instanceof PDFRawStream, 'missing content stream');
    return new TextDecoder().decode(decodePDFRawStream(stream).decode());
  });
  assert(drawings[0]?.includes('7.5 67.5 m') && drawings[1]?.includes('45 67.5 m'), 'page contents must retain the selected order');
  const intents = doc.catalog.lookup(PDFName.of('OutputIntents'), PDFArray);
  const intent = intents.lookup(0, PDFDict);
  const icc = intent.lookup(PDFName.of('DestOutputProfile'), PDFRawStream);
  const savedProfile = decodePDFRawStream(icc).decode();
  assert(savedProfile.length === profile.length && profile.every((byte, i) => byte === savedProfile[i]), 'output ICC profile must be preserved');
  async function* broken() {
    yield page('first', 10);
    yield { name: 'missing font', fontCss: '', svgText: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><text x="5" y="20" font-family="No Such Font">Text</text></svg>' };
  }
  let rejected = false;
  try { await exportMultipage(broken(), opts); } catch { rejected = true; }
  assert(rejected, 'an invalid page must fail the whole export');
  async function* longBook() { for (let i = 0; i < 32; i++) yield page(`page ${i + 1}`, (i % 80) + 1); }
  const large = await exportMultipage(longBook(), opts);
  const largeDoc = await PDFDocument.load(large.bytes, { updateMetadata: false });
  assert(largeDoc.getPageCount() === 32, 'a 32-page vector document must retain every page');
}
