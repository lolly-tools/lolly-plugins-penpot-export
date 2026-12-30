// SPDX-License-Identifier: MPL-2.0
import { loadAsset, loadPanelSettings, saveAsset, savePanelSettings, type PanelSettings } from '../src/ui/settings.ts';

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Settings regression: ${message}`);
}

const defaults: PanelSettings = {
  format: 'pdf', unit: 'px', dpi: '300', bleed: '3', bleedInside: false, crop: true,
  registration: false, colorBars: false, pdfx: false, colorModes: {}, condition: 'fogra39',
  destProfileName: '', destProfileSource: '', c2pa: true, imprint: true, creator: '', copyright: '',
  hdr: false, hdrPeak: '1000', hdrReach: '50', hdrLift: '50', hdrFocus: '50', localFontName: '',
};

export async function runSettingsRegression(): Promise<void> {
  localStorage.removeItem('lolly-penpot-export:settings:v1');
  const fresh = loadPanelSettings(defaults);
  assert(fresh.unit === 'px' && fresh.crop === true, 'missing storage must keep defaults');

  savePanelSettings({
    ...defaults, unit: 'pt', bleed: '0', crop: false, destProfileName: 'printer.icc',
    destProfileSource: 'custom', localFontName: 'Local.ttf', colorModes: { pdf: 'cmyk' },
  });
  const loaded = loadPanelSettings(defaults);
  assert(loaded.unit === 'pt' && loaded.bleed === '0' && loaded.crop === false, 'saved panel settings must round-trip');
  assert(loaded.destProfileSource === 'custom' && loaded.localFontName === 'Local.ttf', 'saved asset names must round-trip');
  assert(loaded.colorModes.pdf === 'cmyk', 'saved colour mode must round-trip');

  localStorage.setItem('lolly-penpot-export:settings:v1', '{not json');
  const recovered = loadPanelSettings(defaults);
  assert(recovered.unit === 'px', 'corrupt storage must fall back to defaults');

  const profile = new Uint8Array([1, 2, 3, 4]);
  await saveAsset('destProfile', profile);
  const restored = await loadAsset('destProfile');
  assert(restored && restored.length === 4 && restored[0] === 1 && restored[3] === 4, 'custom ICC bytes must round-trip');
  await saveAsset('destProfile', null);
  assert(await loadAsset('destProfile') === null, 'cleared ICC bytes must disappear');
}
