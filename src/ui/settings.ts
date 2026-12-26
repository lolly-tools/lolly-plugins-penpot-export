// SPDX-License-Identifier: MPL-2.0
/**
 * Per-machine panel settings. The plugin iframe is torn down when Penpot closes
 * it, so the last export choices have to live in browser storage. Board width
 * and height stay out of this store: they always follow the current selection.
 */
import type { OutputFormat } from './convert.ts';
import type { ColorMode } from './cmyk.ts';
import { UNITS, type Unit } from '@engine/units.ts';

const SETTINGS_KEY = 'lolly-penpot-export:settings:v1';
const DB_NAME = 'lolly-penpot-export';
const ASSET_STORE = 'assets';

const FORMATS: readonly OutputFormat[] = [
  'pdf', 'pdf-screen', 'svg', 'eps', 'emf', 'dxf', 'tiff', 'png', 'jpeg', 'webp',
];

export type DestProfileSource = '' | 'example' | 'custom';

export interface PanelSettings {
  format: OutputFormat;
  unit: Unit;
  dpi: string;
  bleed: string;
  bleedInside: boolean;
  crop: boolean;
  registration: boolean;
  colorBars: boolean;
  pdfx: boolean;
  colorModes: Partial<Record<OutputFormat, ColorMode>>;
  condition: string;
  destProfileName: string;
  destProfileSource: DestProfileSource;
  c2pa: boolean;
  imprint: boolean;
  creator: string;
  copyright: string;
  hdr: boolean;
  hdrPeak: string;
  hdrReach: string;
  hdrLift: string;
  hdrFocus: string;
  localFontName: string;
}

const isFormat = (value: unknown): value is OutputFormat =>
  typeof value === 'string' && (FORMATS as readonly string[]).includes(value);

const isUnit = (value: unknown): value is Unit =>
  typeof value === 'string' && (UNITS as readonly string[]).includes(value);

const isColorMode = (value: unknown): value is ColorMode => value === 'rgb' || value === 'cmyk';

const asString = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

const asBool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

function asColorModes(value: unknown): Partial<Record<OutputFormat, ColorMode>> {
  if (!value || typeof value !== 'object') return {};
  const out: Partial<Record<OutputFormat, ColorMode>> = {};
  for (const [key, mode] of Object.entries(value as Record<string, unknown>)) {
    if (isFormat(key) && isColorMode(mode)) out[key] = mode;
  }
  return out;
}

function asProfileSource(value: unknown): DestProfileSource {
  return value === 'example' || value === 'custom' ? value : '';
}

/** Read the last saved panel settings, ignoring unknown or corrupt fields. */
export function loadPanelSettings(defaults: PanelSettings): PanelSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...defaults, colorModes: { ...defaults.colorModes } };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...defaults, colorModes: { ...defaults.colorModes } };
    const s = parsed as Record<string, unknown>;
    return {
      format: isFormat(s.format) ? s.format : defaults.format,
      unit: isUnit(s.unit) ? s.unit : defaults.unit,
      dpi: asString(s.dpi, defaults.dpi),
      bleed: asString(s.bleed, defaults.bleed),
      bleedInside: asBool(s.bleedInside, defaults.bleedInside),
      crop: asBool(s.crop, defaults.crop),
      registration: asBool(s.registration, defaults.registration),
      colorBars: asBool(s.colorBars, defaults.colorBars),
      pdfx: asBool(s.pdfx, defaults.pdfx),
      colorModes: asColorModes(s.colorModes),
      condition: asString(s.condition, defaults.condition),
      destProfileName: asString(s.destProfileName, defaults.destProfileName),
      destProfileSource: asProfileSource(s.destProfileSource),
      c2pa: asBool(s.c2pa, defaults.c2pa),
      imprint: asBool(s.imprint, defaults.imprint),
      creator: asString(s.creator, defaults.creator),
      copyright: asString(s.copyright, defaults.copyright),
      hdr: asBool(s.hdr, defaults.hdr),
      hdrPeak: asString(s.hdrPeak, defaults.hdrPeak),
      hdrReach: asString(s.hdrReach, defaults.hdrReach),
      hdrLift: asString(s.hdrLift, defaults.hdrLift),
      hdrFocus: asString(s.hdrFocus, defaults.hdrFocus),
      localFontName: asString(s.localFontName, defaults.localFontName),
    };
  } catch {
    return { ...defaults, colorModes: { ...defaults.colorModes } };
  }
}

export function savePanelSettings(settings: PanelSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* private mode / quota — the export still works, the panel just forgets */
  }
}

function openAssetDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(ASSET_STORE)) request.result.createObjectStore(ASSET_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open plugin storage.'));
  });
}

async function withAssetStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openAssetDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(ASSET_STORE, mode);
      const request = run(tx.objectStore(ASSET_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Plugin storage request failed.'));
    });
  } finally {
    db.close();
  }
}

export async function loadAsset(key: 'destProfile' | 'localFont'): Promise<Uint8Array | null> {
  try {
    const value = await withAssetStore('readonly', (store) => store.get(key));
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return null;
  } catch {
    return null;
  }
}

export async function saveAsset(key: 'destProfile' | 'localFont', bytes: Uint8Array | null): Promise<void> {
  try {
    if (!bytes) {
      await withAssetStore('readwrite', (store) => store.delete(key));
      return;
    }
    await withAssetStore('readwrite', (store) => store.put(bytes, key));
  } catch {
    /* private mode / quota — keep the in-memory choice for this session */
  }
}
