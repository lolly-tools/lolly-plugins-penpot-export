// Headless smoke test: feed a synthetic vector IR through every emitter and
// sanity-check the output bytes. Bundled by scripts/smoke.sh (esbuild) and run
// under Node — no DOM needed for these paths (irToSvg with no image prims).
import { checkPrint } from './print-checks.ts';
import { emitPrintPdf } from '../src/ui/pdf-emit.ts';
import { irToSvg } from '../src/ui/svg-emit.ts';
import { emitEps } from '@engine/eps.ts';
import { emitDxf } from '@engine/dxf.ts';
import { emitEmf } from '@engine/emf.ts';
import type { VectorIr } from '@engine/emf.ts';
import { writeFileSync, mkdirSync } from 'node:fs';
import { rejects, throws } from 'node:assert/strict';
import { join } from 'node:path';

const ir: VectorIr = {
  width: 400,
  height: 300,
  prims: [
    {
      type: 'path',
      subpaths: [
        {
          closed: true,
          segments: [
            { op: 'M', x: 40, y: 40 },
            { op: 'L', x: 360, y: 40 },
            { op: 'L', x: 360, y: 260 },
            { op: 'C', x1: 360, y1: 280, x2: 340, y2: 280, x: 320, y: 260 },
            { op: 'L', x: 40, y: 260 },
          ],
        },
      ],
      fill: { r: 12, g: 132, b: 120 },
      stroke: { r: 24, g: 25, b: 27, width: 3 },
      fillRule: 'nonzero',
    },
    {
      type: 'image',
      x: 100, y: 90, w: 200, h: 120,
      pxW: 2, pxH: 2,
      rgb: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]),
    },
  ],
};

const assert = (cond: boolean, what: string): void => {
  if (!cond) throw new Error(`SMOKE FAIL: ${what}`);
  console.log(`ok: ${what}`);
};

await checkPrint();
const outputDir = 'node_modules/.cache/smoke-output';
mkdirSync(outputDir, { recursive: true });

const pdf = await emitPrintPdf(ir, {
  width: 105, height: 74, unit: 'mm', bleed: '3mm',
  marks: { crop: true, registration: true, colorBars: true },
  pdfx: true, title: 'Smoke board',
});
const pdfStr = new TextDecoder('latin1').decode(pdf);
assert(pdfStr.startsWith('%PDF-1.6'), 'PDF header');
assert(pdfStr.includes('%%EOF'), 'PDF EOF');
assert(pdfStr.includes('/TrimBox'), 'PDF TrimBox');
assert(pdfStr.includes('/OutputIntents'), 'PDF OutputIntent');
assert(!pdfStr.includes('GTS_PDFXVersion'), 'sRGB display profile withholds the PDF/X claim');
assert(/startxref\n\d+\n%%EOF/.test(pdfStr), 'xref pointer');
// 105mm trim + 3mm bleed + 30pt mark reach each side → 374.6pt page width
const media = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdfStr)!;
assert(Math.abs(Number(media[1]) - 374.6) < 0.5, `page width in points (got ${media[1]})`);
// xref offset actually points at the xref table
const startxref = Number(/startxref\n(\d+)\n/.exec(pdfStr)![1]);
assert(pdfStr.slice(startxref, startxref + 4) === 'xref', 'xref offset lands on table');
// every object offset in the xref resolves to "N 0 obj"
const xrefBlock = /xref\n0 (\d+)\n([\s\S]+?)trailer/.exec(pdfStr)!;
const entries = xrefBlock[2]!.trim().split('\n').slice(1);
entries.forEach((line, i) => {
  const off = Number(line.slice(0, 10));
  assert(pdfStr.slice(off).startsWith(`${i + 1} 0 obj`), `xref entry ${i + 1} offset`);
});
writeFileSync(join(outputDir, 'smoke.pdf'), pdf);

const irNoImages: VectorIr = { ...ir, prims: ir.prims.filter((p) => p.type === 'path') };
// A string in place of a name passes xref checks but loses the plate in readers.
const spotPdf = (name: string) => emitPrintPdf(irNoImages, {
  color: 'cmyk',
  inkLocks: [
    { hex: '#0c8478', cmyk: [80, 0, 35, 10], spot: { name } },
    { hex: '#cc5577', spot: { name: 'Unused' } },
  ],
});
const plate = await spotPdf('Café #1 / Proof (A)');
const plateText = new TextDecoder('latin1').decode(plate);
assert(plateText.includes('[/Separation /Caf#C3#A9#20#231#20#2F#20Proof#20#28A#29 /DeviceCMYK '), 'spot plate is an escaped PDF name');
assert(!plateText.includes('/Unused'), 'unused spot omitted');
assert(plateText.includes('/C1 [0.8 0 0.35 0.1]'), 'spot process alternate');
writeFileSync(join(outputDir, 'spot.pdf'), plate);
for (const reserved of ['All', 'None', 'Ink\0Name']) {
  await rejects(spotPdf(reserved), /Choose another spot ink name/);
}

const svg = irToSvg(irNoImages, { width: 105, height: 74, unit: 'mm' });
assert(svg.includes('viewBox="0 0 400 300"'), 'SVG viewBox');
assert(svg.includes('width="105mm"'), 'SVG physical width');
assert(svg.includes('<path d="M40 40'), 'SVG path data');
writeFileSync(join(outputDir, 'smoke.svg'), svg);

const eps = emitEps(ir, { width: 105, height: 74, unit: 'mm' });
assert(eps.startsWith('%!PS-Adobe-3.0 EPSF-3.0'), 'EPS header');
writeFileSync(join(outputDir, 'smoke.eps'), eps);

const dxf = emitDxf(ir, {});
assert(dxf.text.includes('ENTITIES'), 'DXF entities');
assert(dxf.droppedImages === 1, 'DXF reports dropped image');
writeFileSync(join(outputDir, 'smoke.dxf'), dxf.text);

const emf = emitEmf(ir, {});
assert(emf[0] === 0x01 && emf[1] === 0x00, 'EMF header record');
writeFileSync(join(outputDir, 'smoke.emf'), Buffer.from(emf));

// A new IR variant must never become a malformed image or disappear silently.
const liveText: VectorIr = { width: 400, height: 300, prims: [{
  type: 'text', x: 10, y: 20, text: 'Keep this text', fontFamily: 'sans-serif',
  fontSize: 16, weight: 400, italic: false, fill: { r: 0, g: 0, b: 0 },
  align: 'left', baseline: 'alphabetic',
}] };
await rejects(() => emitPrintPdf(liveText), /outlined text/);
throws(() => irToSvg(liveText), /outlined text/);
console.log('ok: live text is refused by outline-only emitters');

console.log(`\nAll emitter smoke tests passed. Outputs in ${outputDir}/.`);
