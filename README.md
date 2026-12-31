# Lolly plugins for Penpot

Penpot plugins powered by the [Lolly](https://lolly.tools) engine. Everything
runs client-side in the user's browser — there is no server component, so
hosting is static files only.

## Plugin: Lolly Export

Export any selected board or shape to formats Penpot doesn't do natively:

| Format | What you get |
|---|---|
| **Print PDF** | **CMYK by default.** True physical page size (mm/cm/in/pt), bleed, crop/registration marks (full-ink on every plate), colour bars seeded with the frame's own colours, spot `/Separation` plates for locked inks, optional PDF/X-4 metadata with the press condition as output intent. Preflight the file against the printer’s specification before delivery |
| **Screen PDF** | RGB, page = artwork, no marks — for sharing |
| **CMYK TIFF** | Flat `DeviceCMYK` raster (Photometric = Separated, 4 samples/px) at a chosen DPI — the raster counterpart to the CMYK PDF, for placement in InDesign/Quark. Untagged on purpose (a naïve separation shouldn't claim an ICC transform); the press condition is recorded in `ImageDescription` as provenance |
| **SVG** | Penpot's vectors with the `@font-face` CSS inlined as data: URIs — self-contained |
| **EPS / EMF / DXF** | PostScript (RGB or CMYK), Windows metafile (vector paste into Office), CAD outlines |
| **PNG / JPEG / WebP** | Raster at a chosen DPI, with the density written into the file (PNG `pHYs`, JFIF density) |

### Preparing a print PDF

Ask the printer for the trim size, bleed, colour space, output profile and treatment of black type. Preflight a sample before delivery.

- **Printer separates RGB.** Choose RGB. The artwork keeps its sRGB profile. A supplied CMYK press profile identifies the output condition for the RIP.
- **Supply CMYK.** Ink locks take priority. The press profile converts unlocked vector colours, keeping neutral text on the black plate. Without a profile, unlocked colours use device CMYK. Placed images stay tagged sRGB in both modes. Check mixed colour spaces with the printer.
- **Ink locks.** Set all four percentages or a spot name for a board swatch. PDF separations use named plates only when the artwork uses them. EPS and TIFF use process values. Locks are saved locally by colour.
- **Type.** The default is outlines. Select **Keep live text with embedded fonts** for simple text with an available TrueType face that permits subsetting. The exporter pins variable font settings and embeds the glyphs it uses. If a run cannot stay live, simplify the text or choose outlines. Text already converted to paths by Penpot cannot become live again.
- **Bleed.** A solid full-board background extends without scaling the design. For photos or edge detail, draw the bleed and select **Board already includes bleed**. For 210 × 297 mm trim with 3 mm bleed, supply a 216 × 303 mm board and enter 210 × 297 mm as the finished size.
- **PDF/X-4 metadata.** Supply an eligible CMYK output profile. A display profile alone cannot support this claim. Confirm compliance with the printer's preflight preset.

Plus two option groups mirroring the Lolly web shell:

- **Content protection** — C2PA Content Credentials (engine ephemeral
  self-signed signer, fully client-side), the Imprint invisible pixel
  watermark (raster), and creator/rights metadata written to each format's
  native slot (PNG iTXt, JPEG EXIF, SVG `<metadata>`, PDF Info).
- **HDR (Rec.2100 PQ)** — PNG/JPEG only, off by default. The engine's
  lightness-gated boost with the frame's own colours as targets, four author
  dials (White/Reach/Dark lift/Focus), a `cICP` chunk + Rec2100-PQ ICC on PNG
  and the PQ ICC on JPEG. WebP is deliberately excluded (no viable HDR decode
  path). Platforms that re-encode uploads destroy HDR — use where the
  destination supports it.

### How it works

```
Penpot sandbox (src/plugin.ts)                Panel iframe (src/ui/)
──────────────────────────────                ─────────────────────────────
selection / themechange  ──────────────────▶  panel state
                          ◀──────────────────  export request {shapeId}
shape.export({type:'svg'})
penpot.generateFontFaces() ────────────────▶  SVG bytes + @font-face CSS
                                              │
                                              ▼
                                   svgDomToIr()  (lolly web-shell bridge)
                                   — walks the SVG into a flat vector IR
                                   — shapes text with HarfBuzz WASM
                                              │
                                   Separator (src/ui/cmyk.ts) resolves each
                                   RGB → ink via a lock, profile or device CMYK
                                              │
                    ┌──────────────┬──────────┼──────────┬─────────────┐
                    ▼              ▼           ▼          ▼             ▼
             emitPrintPdf()  emitEps/Emf/Dxf() emitCmykTiff()  irToSvg() → canvas
             (src/ui/pdf-emit) (lolly engine)  (src/ui/tiff-emit) raster @ DPI
                                                (engine packTiff)
```

The SVG→IR walk, HarfBuzz text-to-path bridge, and the EPS/EMF/DXF emitters
are the Lolly engine + web-shell modules, imported directly from a sibling
checkout. The RGB→ink `Separator` reuses the web shell's CMYK palette machinery
(`@bridge/export-pdf-vector`) over the engine's `rgbToCmyk` and registered press
conditions (`@engine/color`). The two writers this repo owns are:

- `src/ui/pdf-emit.ts` — a minimal, dependency-free PDF serializer over the
  engine's `computePrintGeometry` (marks) and `pdfx` (XMP + output intent)
  modules, writing DeviceRGB, DeviceCMYK or spot `/Separation` operators from
  the `Separator`.
- `src/ui/tiff-emit.ts` — rasterises the canvas at true DPI, pushes every pixel
  through the same `Separator`, and packs the result with the engine's generic
  `packTiff` (`@engine/tiff`).

## Development

Requires a sibling checkout of the lolly repo (with `npm install` run there):

```
~/Build/lolly                       ← engine + web-shell bridge modules
~/Build/lolly-plugins-penpot-export ← this repo
```

```bash
npm install
npm run build        # dist/ = UI bundle + plugin.js + manifest.json
npm run preview      # serves dist/ at http://localhost:4402 with CORS
npm run typecheck
```

### Trying it in Penpot

1. `npm run preview`
2. In Penpot: Plugins (`Ctrl/Cmd + Alt + P`) → install from
   `http://localhost:4402/manifest.json`
3. Select a board, open the plugin, pick a format, export.

### Standalone demo mode

Opening `http://localhost:4402/` directly (outside Penpot) activates a fake
sandbox with a built-in demo board, so the whole conversion pipeline can be
exercised — and browser-automated — without a Penpot instance.

### Headless emitter smoke test

```bash
npm run smoke
# With Chromium and the sibling Lolly workspace installed
node scripts/print-browser.mjs
```

Checks PDF object offsets and page geometry, SVG physical dimensions and path
output, and the EPS, EMF and DXF emitters. Outline-only writers refuse live text
instead of dropping it or interpreting it as an image. Viewable samples are
written to `node_modules/.cache/smoke-output/`. The checks run before publishing.

## Deploying

`dist/` is fully static. Host it anywhere with CORS enabled and
immutable-cache the `assets/` directory; users install via the public
`…/manifest.json` URL. Free-bandwidth static hosts (Cloudflare Pages, GitHub
Pages) are the intended target — per-user compute cost is zero because every
conversion runs in the user's own tab.

GitHub Pages hosting is wired up in `.github/workflows/deploy-pages.yml`: on
every push to `main` it clones the public lolly repo as the sibling checkout,
builds, and publishes `dist/` via GitHub Actions Pages. Pages serves
`Access-Control-Allow-Origin: *`, and the build uses relative paths
(`vite base: './'`, manifest `"version": 2`) so it works under the
project-pages subpath. Install in Penpot from:

```
https://lolly-tools.github.io/lolly-plugins-penpot-export/manifest.json
```

One-time repo setting: **Settings → Pages → Source: GitHub Actions.**

## Known limitations / open questions (spike findings pending)

- **Penpot SVG fidelity is the ceiling.** Whatever `shape.export({type:'svg'})`
  emits is what we convert. Gradients/blends/masks that the IR walk can't
  express fall back to rasterised patches (by design); test on real boards.
- **Drop shadows convert to vector.** PDF, EPS, EMF and DXF have no blur
  primitive, so a shadow used to vanish from them entirely. It is now redrawn as
  a ramp of concentric bands at computed alphas — the blur of an edge is exactly
  the Gaussian CDF, so this is arithmetic rather than an eyeballed fake. Both
  spellings Penpot and other tools emit are recognised (`feDropShadow`, and the
  `feFlood`/`feOffset`/`feGaussianBlur` chain). A filter that is *not* a drop
  shadow — a blur, a colour matrix, a turbulence — is still left out rather than
  approximated into something the source never had, and the status line says so.
- **Fonts + CORS.** SVG/raster exports inline Penpot's fonts as data: URIs
  (CORS-permitting) so text renders correctly. The IR formats (PDF/EPS/EMF/DXF)
  need the face for each text run. A failed outline stops export so the saved file cannot silently lose the entire text layer.
- **Large boards** ship as one `Uint8Array` over `postMessage`; very large
  boards may need chunking.
## Roadmap

- The `HostV1` bridge shell — running any Lolly community tool inside Penpot and
  writing the result back to the canvas — is now realised in the sibling
  [lolly-plugins-penpot-filters](https://github.com/lolly-tools/lolly-plugins-penpot-filters)
  repo. Extending that pattern to more tools (QR, mesh gradients…) is one static
  bundle and one `manifest.json` per tool.

## License

MPL-2.0, same as the Lolly engine.

## Compatibility checks

Builds use the sibling Lolly checkout. `dist/build-info.json` records the exact
plugin and Lolly commits, engine version, bundled tool versions and whether
source edits were present. Use that record when comparing an installed plugin
with the current engine.

Pull requests and the weekly scheduled workflow build and check compatibility
against Lolly main without publishing. Pushes to plugin main and manual workflow
runs publish only after those checks pass. Dependencies come from `npm ci`.
