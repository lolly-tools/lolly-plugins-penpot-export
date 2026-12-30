// SPDX-License-Identifier: MPL-2.0
import { svgToIr } from '../src/ui/convert.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';
import { PDFDocument } from 'pdf-lib';
import { runFontRegression } from './font-regression.ts';
import { runInsideBleedRegression } from './inside-bleed-regression.ts';
import { runIccRegression } from './icc-regression.ts';
import { runMultipageRegression } from './multipage-regression.ts';
import { runSettingsRegression } from './settings-regression.ts';
import { runClipRegression } from './clip-regression.ts';
import { runStrokeRegression } from './stroke-regression.ts';
import { runPathBudgetRegression } from './path-budget-regression.ts';

const out = document.querySelector('#result')!;
const root = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="150" viewBox="0 0 100 150">${body}</svg>`;
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function mustReject(svg: string, message: string) {
  try { await svgToIr(svg, 'PDF'); } catch { return; }
  throw new Error(message);
}

async function run() {
  runInsideBleedRegression();
  await runSettingsRegression();
  const { ir: plain } = await svgToIr(root('<rect x="1" y="2" width="10" height="20" fill="black"/>'), 'PDF');
  assert(plain.prims.length === 1 && plain.prims[0]?.type === 'path', 'Plain text-free SVG was not preserved as a path');
  const insidePdf = await emitPrintPdf(plain, { width: 100, height: 150, unit: 'pt', bleed: '3mm', bleedInside: true, marks: { crop: true } });
  const insidePage = (await PDFDocument.load(insidePdf)).getPage(0);
  const media = insidePage.getMediaBox(), trim = insidePage.getTrimBox(), bleed = insidePage.getBleedBox();
  const inset = 3 * 72 / 25.4;
  assert(media.width === 100 && media.height === 150 && bleed.width === 100 && bleed.height === 150, 'inside bleed changed PDF page size');
  assert(Math.abs(trim.x - inset) < 0.01 && Math.abs(trim.y - inset) < 0.01 && Math.abs(trim.width - (100 - 2 * inset)) < 0.01, 'inside bleed PDF trim box is incorrect');

  const checkbox = root(`<defs>
    <rect id="box" x="60" y="123" width="10" height="10" style="fill:none;stroke-width:1;stroke:rgb(0,0,0);stroke-opacity:1"/>
    <clipPath id="inside"><use href="#box"/></clipPath>
  </defs><use href="#box" clip-path="url('#inside')"/>`);
  const { ir, warnings } = await svgToIr(checkbox, 'PDF');
  assert(warnings.length === 0, 'Checkbox produced an unsupported-use warning');
  assert(ir.prims.length === 1 && ir.prims[0]?.type === 'path', 'Checkbox missing from IR');
  const p = ir.prims[0];
  assert(p.type === 'path' && p.fill !== null && p.stroke === null && p.fillRule === 'evenodd', 'Checkbox is not an even-odd filled outline');
  assert(p.subpaths.length === 2, 'Checkbox must have an outer and inner path');
  const bounds = p.subpaths.map((sub) => {
    const xs = sub.segments.map((seg) => seg.x);
    const ys = sub.segments.map((seg) => seg.y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
  const equalBounds = (actual: number[], expected: number[]) => actual.every((v, i) => Math.abs(v - expected[i]!) < 1e-6);
  assert(equalBounds(bounds[0]!, [60, 123, 70, 133]), `Wrong outer checkbox bounds: ${bounds[0]}`);
  assert(equalBounds(bounds[1]!, [60.5, 123.5, 69.5, 132.5]), `Wrong inner checkbox bounds: ${bounds[1]}`);
  await mustReject(root('<use href="#missing"/>'), 'Missing SVG reference did not fail');
  await mustReject(checkbox.replace('<clipPath id="inside">', '<clipPath id="inside" transform="translate(1 0)">'), 'Transformed clip path did not fail');
  await mustReject(checkbox.replace('stroke-opacity:1', 'stroke-opacity:1;stroke-dasharray:2 2'), 'Dashed stroke did not fail');
  await mustReject(root('<use href="https://example.invalid/symbol.svg#shape"/>'), 'External SVG reference did not fail');
  await mustReject(root('<text x="5" y="20" font-family="Lolly Missing Test Font">Text</text>'), 'Missing font did not fail');
  await runFontRegression();
  const profile = await fetch('/test-profile/example.icc');
  assert(profile.ok, 'ICC test profile is unavailable');
  const profileBytes = new Uint8Array(await profile.arrayBuffer());
  await runIccRegression(profileBytes);
  await runMultipageRegression(profileBytes);
  await runClipRegression(profileBytes);
  await runStrokeRegression();
  await runPathBudgetRegression();
}

run().then(() => 'PASS browser regressions', (error) => `FAIL ${error instanceof Error ? error.stack : String(error)}`)
  .then(async (result) => {
    out.textContent = result;
    await fetch('/result', { method: 'POST', body: result });
  });
