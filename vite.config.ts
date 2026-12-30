import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
// Sibling checkout of github.com/lolly-tools/lolly. The plugin bundles the
// Lolly engine and the web shell's SVG→vector-IR bridge straight from that
// working tree — there is no published package for either yet. CI sets
// LOLLY_DIR; locally it defaults to the sibling directory.
const LOLLY = process.env.LOLLY_DIR ? resolve(process.env.LOLLY_DIR) : resolve(HERE, '../lolly');

export default defineConfig({
  // Relative asset URLs so the same dist/ works at a domain root AND under a
  // GitHub Pages project subpath (/repo-name/).
  base: './',
  resolve: {
    alias: {
      // The web-shell bridge modules import `@lolly/engine` (the full engine
      // index). Use a narrow shim of the text, colour and PDF exports these
      // bridges need instead of bundling the whole engine barrel.
      '@lolly/engine': resolve(HERE, 'src/engine-shim.ts'),
      '@engine/svg-path.ts': resolve(HERE, 'src/svg-path.ts'),
      '@engine': resolve(LOLLY, 'engine/src'),
      '@bridge': resolve(LOLLY, 'shells/web/src/bridge'),
      '@lolly-icc': resolve(LOLLY, 'packages/node-shell/icc'),
      '@lolly-tools/core/schema': resolve(LOLLY, 'packages/core/schema'),
      '@lolly-tools/core': resolve(LOLLY, 'packages/core/src'),
      // The bridge keeps its DOM-free halves in the workspace package
      // @lolly-tools/node-shell (svg-ir, pptx, net, …), whose exports map is
      // "./x" -> "./src/x.ts". It is source in the same checkout, never an
      // installed package, so mirror the map with a folder alias.
      '@lolly-tools/node-shell': resolve(LOLLY, 'packages/node-shell/src'),
      // The bridge modules live inside the lolly tree, so their bare imports
      // would resolve against lolly's node_modules — which CI doesn't install.
      // Pin runtime dependencies to THIS repo's node_modules instead.
      idb: resolve(HERE, 'node_modules/idb'),
      harfbuzzjs: resolve(HERE, 'node_modules/harfbuzzjs'),
      // Dynamic import in font-registry.ts (woff2 → sfnt for uploaded fonts).
      // The package's exports map "./*" → "./dist/*.js", which directory
      // aliasing bypasses — point straight at the built files.
      'woff2-encoder/decompress': resolve(HERE, 'node_modules/woff2-encoder/dist/decompress.js'),
      'woff2-encoder': resolve(HERE, 'node_modules/woff2-encoder/dist/index.js'),
      'ajv/dist/2020.js': resolve(HERE, 'node_modules/ajv/dist/2020.js'),
      ajv: resolve(HERE, 'node_modules/ajv/dist/ajv.js'),
      fflate: resolve(HERE, 'node_modules/fflate/esm/browser.js'),
      'pdf-lib': resolve(HERE, 'node_modules/pdf-lib/es/index.js'),
      // The shared export bridge's DOM capture (export-shared.ts) imports this lazily.
      'dom-to-image-more': resolve(HERE, 'node_modules/dom-to-image-more/dist/dom-to-image-more.min.js'),
      '@cto.af/linebreak': resolve(HERE, 'node_modules/@cto.af/linebreak/lib/index.js'),
      'bidi-shaper': resolve(HERE, 'node_modules/bidi-shaper/dist/index.js'),
    },
  },
  server: {
    cors: true,
    fs: { allow: [HERE, LOLLY] },
  },
  preview: {
    cors: true,
  },
  build: {
    target: 'es2022',
  },
});
