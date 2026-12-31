// SPDX-License-Identifier: MPL-2.0
// Run with the sibling Lolly workspace installed. No live Penpot or network fonts.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { createServer } from 'vite';

const lolly = resolve(process.env.LOLLY_DIR ?? '../lolly');
const { chromium } = createRequire(resolve(lolly, 'package.json'))('playwright');
const dir = resolve('node_modules/.cache/smoke-output');
mkdirSync(dir, { recursive: true });
const server = await createServer({ server: { host: '127.0.0.1', port: 5277, open: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.route('**/probe', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }));
  await page.route('**/fonts/*', r => r.fulfill({
    contentType: 'font/ttf', body: readFileSync(resolve(lolly, 'shells/web/public/fonts/Outfit[wght].ttf')),
  }));
  await page.goto(new URL('/probe', server.resolvedUrls.local[0]).href);
  const ui = await browser.newPage({ viewport: { width: 375, height: 900 } });
  await ui.goto(server.resolvedUrls.local[0]);
  await ui.getByLabel('Board already includes bleed').check();
  await ui.locator('select.unit').selectOption('mm');
  const sizes = ui.locator('input[type=number]');
  await sizes.nth(0).fill('414');
  assert.equal(await sizes.nth(1).inputValue(), '291');
  assert.equal(await ui.evaluate(() => document.documentElement.scrollWidth), 375);
  await ui.close();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">' +
    '<rect width="600" height="600" fill="#ed284b"/><rect x="400" y="50" width="100" height="100" fill="#008877"/>' +
    '<text x="45" y="245" font-family="Outfit" font-size="22" fill="#000000">Plate proof 210 mm</text>' +
    '<rect x="50" y="400" width="65" height="50" fill="#000000"/></svg>';
  const convert = (source, liveText, mode) => page.evaluate(async ({ source, liveText, mode }) => {
    const api = await import('/src/ui/convert.ts');
    const fontCss = '@font-face{font-family:Outfit;src:url("/fonts/Outfit.ttf") format("truetype");font-weight:100 900}';
    api.installFontCss(fontCss);
    await document.fonts.load('22px Outfit');
    const { bytes, warnings } = await api.convert(source, {
      format: 'pdf', title: 'Plate proof', width: 210, height: 210, unit: 'mm', fontCss,
      pdf: { liveText, bleed: '3mm', marks: { crop: true }, pdfx: true },
      color: { mode, inkLocks: [
        { hex: '#ed284b', cmyk: [0, 88, 55, 0] },
        { hex: '#008877', cmyk: [80, 0, 35, 10], spot: { name: 'ProofGreen' } },
      ] },
    });
    return { bytes: Array.from(bytes), warnings };
  }, { source, liveText, mode });
  for (const mode of ['rgb', 'cmyk']) {
    for (const live of [false, true]) {
      const { bytes, warnings } = await convert(svg, live, mode);
      const pdf = Uint8Array.from(bytes);
      const doc = await PDFDocument.load(pdf);
      const sheet = doc.getPage(0);
      assert.ok(Math.abs(sheet.getTrimBox().width * 25.4 / 72 - 210) < 0.01);
      assert.ok(Math.abs(sheet.getBleedBox().width * 25.4 / 72 - 216) < 0.01);
      const stream = sheet.node.Contents();
      assert.ok(stream instanceof PDFRawStream);
      const ops = new TextDecoder().decode(decodePDFRawStream(stream).decode());
      const raw = new TextDecoder('latin1').decode(pdf);
      assert.equal(raw.includes('/FontFile2'), live);
      assert.equal(ops.includes(' Tj'), live);
      assert.doesNotMatch(ops, /3 Tr/);
      assert.match(ops, / re f Q/);
      assert.match(warnings.join(), /PDF\/X-4 not claimed/);
      assert.doesNotMatch(raw, /GTS_PDFXVersion/);
      if (mode === 'cmyk') {
        assert.match(raw, /\/Separation \/ProofGreen/);
        assert.match(raw, /\/Separation \/All/);
        assert.match(ops, /\/FillBlack gs 0 0 0 1 k/);
        assert.match(ops, /0 0.88 0.55 0 k/);
      } else assert.match(raw, /\/DefaultRGB \[\/ICCBased/);
      writeFileSync(resolve(dir, mode + (live ? '-live' : '-outline') + '.pdf'), pdf);
    }
  }
  const missing = svg.replace('font-family="Outfit"', 'font-family="MissingProofFont"');
  await assert.rejects(convert(missing, false, 'cmyk'), /font|text/i);
  await assert.rejects(convert(missing, true, 'cmyk'), /font|embed/i);
  await assert.rejects(convert(svg.replace('Plate', '<tspan>Plate<\/tspan>'), true, 'rgb'), /Styled text/);
  console.log('ok: RGB and CMYK, outlined and embedded type, missing fonts, ink plates and painted bleed');
} finally {
  await browser?.close();
  await server.close();
}
