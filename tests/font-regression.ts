// SPDX-License-Identifier: MPL-2.0
// The sibling Lolly checkout supplies the openly licensed SUSE test font.
import { inspectFont } from '@engine/font-inspect.ts';
import { sfntKind, sfntToWoff } from '@engine/font-convert.ts';
import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { convert, installFontCss, prepareVectorFontCss, svgToIr } from '../src/ui/convert.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Font regression: ${message}`);
}

async function mustReject(action: () => Promise<unknown>, message: string): Promise<void> {
  let rejected = false;
  try { await action(); } catch { rejected = true; }
  assert(rejected, message);
}

const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export async function runFontRegression(): Promise<void> {
  const response = await fetch('/test-font/SUSE-Variable.ttf');
  assert(response.ok, 'open SUSE fixture is unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const font = inspectFont(bytes);
  assert(font.family && font.fullName && !font.italic, 'fixture metadata must have family and full name');
  assert(font.weight.min <= 400 && font.weight.max >= 400, 'fixture must support weight 400');
  const fontUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'font/ttf' }));
  const woff = sfntToWoff(bytes);
  const woffUrl = URL.createObjectURL(new Blob([woff as BlobPart], { type: 'font/woff' }));
  const localFont = { family: font.family, fullName: font.fullName, url: fontUrl,
    weightMin: font.weight.min, weightMax: font.weight.max, style: 'normal' };
  const css = `@font-face { font-family: "${font.family}"; font-style: normal; font-weight: 400; src: url("${woffUrl}") format("woff"); }`;
  try {
    const convertedCss = await prepareVectorFontCss(css);
    const convertedUrl = /url\(\s*["']?([^"')]+)/.exec(convertedCss)?.[1];
    assert(convertedUrl && convertedUrl !== woffUrl, 'WOFF1 URL should resolve to decoded sfnt');
    const decoded = new Uint8Array(await (await fetch(convertedUrl)).arrayBuffer());
    assert(sfntKind(decoded) === sfntKind(bytes), 'decoded WOFF1 should preserve the font outline format');

    const localCss = await prepareVectorFontCss(css, localFont);
    assert(localCss.includes(fontUrl), 'local font replaces the matching face');
    assert(await prepareVectorFontCss('', localFont) === '', 'a page without fonts must accept a selected local font');
    const invalidUrl = URL.createObjectURL(new Blob(['not a font'], { type: 'font/ttf' }));
    try {
      await mustReject(() => prepareVectorFontCss(css, { family: font.family, url: invalidUrl }),
        'invalid local font file must be rejected');
    } finally { URL.revokeObjectURL(invalidUrl); }
    installFontCss(localCss);

    const svg = (x: number, y: number, text: string, family = font.family) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120" viewBox="0 0 300 120">` +
      `<text x="${x}" y="${y}" font-family="${escapeXml(family)}" font-size="20" font-weight="400">${escapeXml(text)}</text></svg>`;
    const first = await svgToIr(svg(20, 50, 'Hello world'), 'PDF', localFont, css);
    const shifted = await svgToIr(svg(35, 57, 'Hello world'), 'PDF', localFont, css);
    const firstPath = first.ir.prims.find(p => p.type === 'path');
    const shiftedPath = shifted.ir.prims.find(p => p.type === 'path');
    assert(firstPath?.type === 'path' && shiftedPath?.type === 'path', 'Latin text must produce vector paths');
    assert(firstPath.fill !== null && firstPath.subpaths.length > 0, 'outlined text must have filled contours');
    const a = firstPath.subpaths[0]?.segments[0], b = shiftedPath.subpaths[0]?.segments[0];
    assert(a && b && 'x' in a && 'x' in b && 'y' in a && 'y' in b, 'outlined text must have coordinates');
    assert(Math.abs((b.x - a.x) - 15) < 0.01 && Math.abs((b.y - a.y) - 7) < 0.01,
      'text translation must preserve outline position');

    // WebGL can put the face's full name before its family in the CSS stack.
    const stack = `'${font.fullName}', '${font.family}'`;
    const webgl = await svgToIr(svg(20, 50, 'Hello', stack), 'PDF', localFont, css);
    assert(webgl.ir.prims.some(p => p.type === 'path'), 'full-name font stack must outline');
    await mustReject(() => svgToIr(svg(20, 50, 'Hello', `'Unavailable Font', '${font.family}'`), 'PDF', localFont, css),
      'an unrelated first family must not be silently substituted');
    const wrongWeight = svg(20, 50, 'Hello').replace('font-weight="400"', 'font-weight="900"');
    await mustReject(() => svgToIr(wrongWeight, 'PDF', localFont, css), 'wrong font weight must fail rather than substitute');

    // DejaVu Sans Mono's permissively licensed fixture covers Cyrillic; SUSE does not.
    const cyrillicResponse = await fetch('/test-font/DejaVuSansMono.ttf');
    assert(cyrillicResponse.ok, 'open Cyrillic test font is unavailable');
    const cyrillicBytes = new Uint8Array(await cyrillicResponse.arrayBuffer());
    const cyrillicInfo = inspectFont(cyrillicBytes);
    const cyrillicUrl = URL.createObjectURL(new Blob([cyrillicBytes as BlobPart], { type: 'font/ttf' }));
    try {
      const cyrillicFont = { family: cyrillicInfo.family, fullName: cyrillicInfo.fullName, url: cyrillicUrl,
        weightMin: cyrillicInfo.weight.min, weightMax: cyrillicInfo.weight.max, style: 'normal' };
      const cyrillicCss = `@font-face { font-family: "${cyrillicInfo.family}"; font-style: normal; font-weight: 400; src: url("${cyrillicUrl}"); }`;
      installFontCss(cyrillicCss);
      const cyrillicSvg = svg(20, 50, 'Привет, мир', cyrillicInfo.family);
      const cyrillic = await svgToIr(cyrillicSvg, 'PDF', cyrillicFont, cyrillicCss);
      assert(cyrillic.ir.prims.some(p => p.type === 'path' && p.subpaths.length > 0), 'Cyrillic text must produce vector paths');
      const pdf = await convert(cyrillicSvg, { format: 'pdf', fontCss: cyrillicCss, localFont: cyrillicFont });
      assert(new TextDecoder().decode(pdf.bytes.subarray(0, 5)) === '%PDF-', 'Cyrillic export must produce a PDF');
      const document = await PDFDocument.load(pdf.bytes);
      const pages = document.getPages();
      assert(pages.length === 1, 'Cyrillic PDF must contain one page');
      const contents = pages[0]!.node.Contents();
      const stream = contents instanceof PDFArray ? contents.lookup(0, PDFRawStream) : contents;
      assert(stream instanceof PDFRawStream, 'Cyrillic PDF must have a content stream');
      const drawing = new TextDecoder().decode(decodePDFRawStream(stream).decode());
      assert(/\sm\s/.test(drawing) && /\sf\*?\s/.test(drawing), 'Cyrillic PDF must contain filled vector paths');
    } finally {
      URL.revokeObjectURL(cyrillicUrl);
      installFontCss(localCss);
    }

    const missing = String.fromCodePoint(0x10ffff);
    const mixed = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120">` +
      `<text x="10" y="30" font-family="${escapeXml(font.family)}" font-size="20">Hello</text>` +
      `<text x="10" y="60" font-family="${escapeXml(font.family)}" font-size="20">${missing}</text></svg>`;
    await mustReject(() => svgToIr(mixed, 'PDF', localFont, css), 'one missing glyph must fail the whole conversion');
    assert(mixed.includes('Hello') && mixed.includes(missing), 'failed conversion must not alter source SVG');

    await mustReject(() => prepareVectorFontCss('@font-face { font-family: "Missing"; src: url("/test-font/missing.woff") format("woff"); }'),
      'unavailable font URL must fail');
    const noText = await svgToIr('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect x="1" y="2" width="10" height="12"/></svg>', 'PDF');
    assert(noText.ir.prims.length > 0, 'SVG without text must export');
  } finally {
    URL.revokeObjectURL(fontUrl);
    URL.revokeObjectURL(woffUrl);
    installFontCss('');
  }
}
